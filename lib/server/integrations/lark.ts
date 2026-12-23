import { z } from "zod";
import { ApiError } from "@/lib/server/api-error";

/**
 * Lark 应用机器人客户端（国际版域名）。
 *
 * 复制自 pt-ai-decision（lib/server/integrations/lark.ts）：Decision 用它发告警，Cause 用它发数据分析日报，
 * 两边各自持有一份、各自配置应用凭据，职责互不耦合。Cause 在原有能力上新增文件上传与文件消息（PDF 日报）。
 *
 * 收件人可以是群会话 ID（oc_ 开头）：以 receive_id_type=chat_id 直接发到群里，不查通讯录，只需机器人已在群内。
 * 其余收件人按邮箱配置，发送前统一解析为 open_id，再以 receive_id_type=open_id 私聊：
 * 1. 账号邮箱 / 成员联系邮箱：POST /contact/v3/users/batch_get_id（emails）直接换 open_id；
 * 2. 企业邮箱（Lark Mail enterprise_email）：batch_get_id 不支持，未命中时读取应用的通讯录数据范围（/contact/v3/scopes）：
 *    授权部门及其子部门走 users/find_by_department，单独授权的成员走 users/batch，按 enterprise_email 与 email 匹配同一条成员记录。
 *    需要：通讯录基础权限（contact:contact.base:readonly 即可列成员）+ 邮箱字段权限（企业邮箱 contact:user.employee:readonly /
 *    联系邮箱 contact:user.email:readonly），且收件人在通讯录数据范围内。只有基础权限时成员记录不含邮箱字段，报 LARK_CONTACT_FIELD_MISSING；
 *    缺权限时给出明确的不可重试错误，不回退为按邮箱直接发送（避免发到同名的其他账号）。
 * 解析结果与通讯录映射在进程内缓存 30 分钟；open_id 与应用绑定，换应用后缓存随客户端重建失效。
 * 无内层重试：重试次数与退避由调用方（日报投递）统一管理，重试时复用同一 uuid 由 Lark 去重。
 * 文件消息需要额外开通 im:resource（上传图片或文件资源）权限。
 */

const BASE_URL = "https://open.larksuite.com/open-apis";
const TIMEOUT_MS = 10_000;
/** 邮箱 → open_id 与通讯录映射的缓存时长。 */
const DIRECTORY_TTL_MS = 30 * 60_000;
/** 通讯录遍历上限（部门数），防止异常租户无限翻页。 */
const MAX_DEPARTMENTS = 2_000;
const PAGE_SIZE = 50;
/** 应用缺少通讯录接口权限 / 目标部门不在通讯录数据范围内的业务码。 */
const CODE_SCOPE_DENIED = 99991672;
const CODE_NO_DEPT_AUTHORITY = 40004;
const DENIED_CODES = [CODE_SCOPE_DENIED, CODE_NO_DEPT_AUTHORITY];

const responseSchema = z.object({ code: z.number().int() }).passthrough();
const tokenSchema = z.object({ tenant_access_token: z.string().min(1), expire: z.number().finite().positive() });
const messageSchema = z.object({ data: z.object({ message_id: z.string().min(1) }) });
const fileSchema = z.object({ data: z.object({ file_key: z.string().min(1) }) });
/** Lark 文件上传上限 30MB。 */
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const imageSchema = z.object({ data: z.object({ image_key: z.string().min(1) }) });
/** Lark 图片上传上限 10MB。 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const batchIdSchema = z.object({
  data: z.object({
    user_list: z.array(z.object({ email: z.string().optional(), user_id: z.string().optional().nullable() })).default([]),
  }).default({ user_list: [] }),
});
const pageSchema = <T extends z.ZodTypeAny>(item: T) => z.object({
  data: z.object({
    items: z.array(item).optional().nullable(),
    has_more: z.boolean().optional(),
    page_token: z.string().optional().nullable(),
  }).default({}),
});
const scopesSchema = z.object({
  data: z.object({
    department_ids: z.array(z.string()).optional().nullable(),
    user_ids: z.array(z.string()).optional().nullable(),
    has_more: z.boolean().optional(),
    page_token: z.string().optional().nullable(),
  }).default({}),
});
const contactUserSchema = z.object({
  open_id: z.string().optional(),
  email: z.string().optional().nullable(),
  enterprise_email: z.string().optional().nullable(),
}).passthrough();
const userBatchSchema = z.object({ data: z.object({ items: z.array(contactUserSchema).optional().nullable() }).default({}) });
const departmentPageSchema = pageSchema(z.object({ open_department_id: z.string().optional() }).passthrough());
const userPageSchema = pageSchema(contactUserSchema);

/** 缺权限时 Lark 在 error.permission_violations 里给出所需权限名（结构化字段，可安全记录）。 */
const violationsSchema = z.object({
  error: z.object({ permission_violations: z.array(z.object({ subject: z.string() }).passthrough()) }).passthrough(),
}).passthrough();

/** 从响应中取出缺失的权限名；只接受形如 im:resource:upload 的标识，其余一律丢弃。 */
function missingScopes(json: unknown): string[] {
  const parsed = violationsSchema.safeParse(json);
  if (!parsed.success) return [];
  return [...new Set(parsed.data.error.permission_violations.map((v) => v.subject).filter((s) => /^[a-z][\w.:-]{1,80}$/i.test(s)))];
}

/**
 * 只保留允许记录的字段，绝不传播上游 msg、请求头或原始异常。
 * 附带接口路径（去掉查询串）与缺失权限名，便于定位是哪一步、缺哪个权限。
 */
function larkError(status: number, code?: number, requestId?: string | null, path?: string, scopes: string[] = []): ApiError {
  const retryable = status === 429 || status >= 500 || code === 99991400 || code === 99991401;
  const safeId = requestId && /^[\w-]{1,128}$/.test(requestId) ? `，request_id=${requestId}` : "";
  const where = path ? `${path.split("?")[0]} ` : "";
  const scopeHint = code === CODE_SCOPE_DENIED
    ? `；应用缺少权限${scopes.length ? `（任选其一：${scopes.join(" / ")}）` : ""}，请在 Lark 开发者后台开通并发布新版本`
    : code !== undefined && CHAT_HINTS[code] ? `；${CHAT_HINTS[code]}` : "";
  return new ApiError(retryable ? 503 : 400, "LARK_REQUEST_FAILED",
    `Lark 请求失败：${where}HTTP ${status}，code=${code ?? "unknown"}${safeId}${scopeHint}`, retryable);
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** 群会话 ID（chat_id）：oc_ 开头 */
export const isChatId = (value: string) => /^oc_[A-Za-z0-9]+$/.test(value.trim());

/** 发群消息常见失败的处理提示 */
const CHAT_HINTS: Record<number, string> = {
  230002: "机器人不在该群：请在群设置里把应用机器人加入群后重试",
  230006: "应用未启用机器人能力：请在 Lark 开发者后台开启机器人并发布新版本",
};

/** 通讯录映射：邮箱（企业邮箱/联系邮箱）→ open_id；同一邮箱对应多个成员时记为歧义。 */
type Directory = { byEmail: Map<string, string>; ambiguous: Set<string>; loadedAt: number };

export function createLarkClient(config: { appId: string; appSecret: string }, fetcher: typeof fetch = fetch) {
  let cached: { token: string; refreshAt: number } | undefined;
  let pending: Promise<string> | undefined;
  const resolved = new Map<string, { openId: string; at: number }>();
  let directory: Directory | undefined;
  let directoryPending: Promise<Directory> | undefined;

  /** tolerate：这些业务码不抛错，原样返回给调用方判断（用于识别缺权限）。 */
  async function request(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    token?: string,
    tolerate: number[] = [],
  ): Promise<Record<string, unknown> & { code: number }> {
    let response: Response;
    let json: unknown;
    try {
      response = await fetcher(`${BASE_URL}${path}`, {
        method,
        redirect: "error",
        // FormData（文件上传）由 fetch 自动带 multipart 边界，不能手动设置 Content-Type
        headers: {
          ...(body instanceof FormData ? {} : { "Content-Type": "application/json" }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(method === "POST" ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      try { json = await response.json(); }
      catch {
        if (!response.ok) throw larkError(response.status, undefined, response.headers.get("x-tt-logid"), path);
        throw new ApiError(503, "LARK_INVALID_RESPONSE", "Lark 返回非 JSON 响应，发送结果可能未知", true);
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, "LARK_NETWORK_ERROR", "Lark 网络异常或超时，发送结果可能未知", true);
    }
    const parsed = responseSchema.safeParse(json);
    if (parsed.success && tolerate.includes(parsed.data.code)) return parsed.data;
    if (!response.ok || (parsed.success && parsed.data.code !== 0)) {
      throw larkError(response.status, parsed.success ? parsed.data.code : undefined, response.headers.get("x-tt-logid"), path, missingScopes(json));
    }
    if (!parsed.success) throw new ApiError(503, "LARK_INVALID_RESPONSE", "Lark 响应缺少业务状态码，发送结果可能未知", true);
    return parsed.data;
  }

  async function token(): Promise<string> {
    if (cached && Date.now() < cached.refreshAt) return cached.token;
    if (!pending) {
      pending = (async () => {
        const requestedAt = Date.now();
        const result = tokenSchema.safeParse(await request("POST", "/auth/v3/tenant_access_token/internal", {
          app_id: config.appId, app_secret: config.appSecret,
        }));
        if (!result.success) throw new ApiError(503, "LARK_INVALID_TOKEN_RESPONSE", "Lark 令牌响应不完整", true);
        cached = { token: result.data.tenant_access_token, refreshAt: requestedAt + Math.max(0, result.data.expire - 60) * 1000 };
        return cached.token;
      })().finally(() => { pending = undefined; });
    }
    return pending;
  }

  const scopeMissing = () => new ApiError(400, "LARK_CONTACT_SCOPE_MISSING",
    "该邮箱不是成员的 Lark 账号邮箱；按企业邮箱查找需要应用开通通讯录权限（如 contact:contact.base:readonly），"
    + "并把收件人所在部门或成员加入应用的通讯录数据范围，发布新版本后重试", false);
  const fieldMissing = () => new ApiError(400, "LARK_CONTACT_FIELD_MISSING",
    "该邮箱不是成员的 Lark 账号邮箱；应用能读取通讯录成员，但成员记录不含邮箱字段：请为应用开通企业邮箱字段权限（contact:user.employee:readonly）"
    + "或联系邮箱字段权限（contact:user.email:readonly），发布新版本后重试", false);

  /** 分页读取（page_token），缺权限返回 null。 */
  async function readPages<T>(pathOf: (pageToken: string) => string, schema: z.ZodType<{ data: { items?: T[] | null; has_more?: boolean; page_token?: string | null } }>): Promise<T[] | null> {
    const items: T[] = [];
    let pageToken = "";
    for (let page = 0; page < 200; page += 1) {
      const raw = await request("GET", pathOf(pageToken), undefined, await token(), DENIED_CODES);
      if (DENIED_CODES.includes(raw.code)) return null;
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new ApiError(503, "LARK_INVALID_RESPONSE", "Lark 通讯录响应结构异常", true);
      items.push(...(parsed.data.data.items ?? []));
      if (!parsed.data.data.has_more || !parsed.data.data.page_token) break;
      pageToken = parsed.data.data.page_token;
    }
    return items;
  }

  /** 读取应用通讯录数据范围：授权部门 id + 单独授权的成员 open_id；缺权限返回 null。 */
  async function readScopes(): Promise<{ departments: string[]; users: string[] } | null> {
    const departments: string[] = [];
    const users: string[] = [];
    let pageToken = "";
    for (let page = 0; page < 200; page += 1) {
      const raw = await request("GET",
        `/contact/v3/scopes?user_id_type=open_id&department_id_type=open_department_id&page_size=100${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`,
        undefined, await token(), DENIED_CODES);
      if (DENIED_CODES.includes(raw.code)) return null;
      const parsed = scopesSchema.safeParse(raw);
      if (!parsed.success) throw new ApiError(503, "LARK_INVALID_RESPONSE", "Lark 通讯录范围响应结构异常", true);
      departments.push(...(parsed.data.data.department_ids ?? []));
      users.push(...(parsed.data.data.user_ids ?? []));
      if (!parsed.data.data.has_more || !parsed.data.data.page_token) break;
      pageToken = parsed.data.data.page_token;
    }
    return { departments, users };
  }

  /** 遍历应用通讯录数据范围内的成员，按 enterprise_email / email 建映射。 */
  async function loadDirectory(): Promise<Directory> {
    if (directory && Date.now() - directory.loadedAt < DIRECTORY_TTL_MS) return directory;
    if (!directoryPending) {
      directoryPending = (async () => {
        const scopes = await readScopes();
        if (scopes === null) throw scopeMissing();
        const q = (pageToken: string) => `page_size=${PAGE_SIZE}${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`;
        const members: Array<z.infer<typeof contactUserSchema>> = [];

        // 授权部门（全员可见时为 "0"）及其全部子部门的直属成员
        const deptIds = new Set<string>();
        for (const root of scopes.departments) {
          if (deptIds.size >= MAX_DEPARTMENTS) break;
          deptIds.add(root);
          const children = await readPages(
            (t) => `/contact/v3/departments/${encodeURIComponent(root)}/children?department_id_type=open_department_id&fetch_child=true&${q(t)}`,
            departmentPageSchema,
          );
          for (const d of children ?? []) if (d.open_department_id && deptIds.size < MAX_DEPARTMENTS) deptIds.add(d.open_department_id);
        }
        for (const id of deptIds) {
          const users = await readPages(
            (t) => `/contact/v3/users/find_by_department?department_id_type=open_department_id&department_id=${encodeURIComponent(id)}&user_id_type=open_id&${q(t)}`,
            userPageSchema,
          );
          members.push(...(users ?? []));
        }

        // 单独授权的成员：users/batch 每次最多 50 个
        for (let i = 0; i < scopes.users.length; i += 50) {
          const ids = scopes.users.slice(i, i + 50).map((id) => `user_ids=${encodeURIComponent(id)}`).join("&");
          const raw = await request("GET", `/contact/v3/users/batch?user_id_type=open_id&${ids}`, undefined, await token(), DENIED_CODES);
          if (DENIED_CODES.includes(raw.code)) continue;
          const parsed = userBatchSchema.safeParse(raw);
          if (!parsed.success) throw new ApiError(503, "LARK_INVALID_RESPONSE", "Lark 成员批量查询响应结构异常", true);
          members.push(...(parsed.data.data.items ?? []));
        }

        if (!members.length) throw scopeMissing();
        // 字段权限不足时接口不返回邮箱键，区分于「有字段但未填写」
        if (!members.some((u) => "email" in u || "enterprise_email" in u)) throw fieldMissing();

        const byEmail = new Map<string, string>();
        const ambiguous = new Set<string>();
        for (const user of members) {
          if (!user.open_id) continue;
          for (const raw of [user.enterprise_email, user.email]) {
            if (!raw) continue;
            const key = normalizeEmail(raw);
            const existing = byEmail.get(key);
            if (existing && existing !== user.open_id) ambiguous.add(key);
            else byEmail.set(key, user.open_id);
          }
        }
        directory = { byEmail, ambiguous, loadedAt: Date.now() };
        return directory;
      })().finally(() => { directoryPending = undefined; });
    }
    return directoryPending;
  }

  /** 邮箱 → open_id：先按账号/联系邮箱精确换取，未命中再查通讯录里的企业邮箱。 */
  async function resolveOpenId(email: string): Promise<string> {
    const key = normalizeEmail(email);
    const hit = resolved.get(key);
    if (hit && Date.now() - hit.at < DIRECTORY_TTL_MS) return hit.openId;

    const batch = batchIdSchema.safeParse(await request("POST", "/contact/v3/users/batch_get_id?user_id_type=open_id", { emails: [key] }, await token()));
    if (!batch.success) throw new ApiError(503, "LARK_INVALID_RESPONSE", "Lark 用户 ID 查询响应结构异常", true);
    let openId = batch.data.data.user_list.find((u) => u.email && normalizeEmail(u.email) === key)?.user_id ?? null;

    if (!openId) {
      const dir = await loadDirectory();
      if (dir.ambiguous.has(key)) {
        throw new ApiError(400, "LARK_RECIPIENT_AMBIGUOUS", "该邮箱在 Lark 通讯录中对应多个成员，请改用能唯一识别成员的邮箱", false);
      }
      openId = dir.byEmail.get(key) ?? null;
    }
    if (!openId) {
      throw new ApiError(400, "LARK_RECIPIENT_NOT_FOUND",
        "未在 Lark 找到该邮箱对应的成员：请确认它是成员的 Lark 账号邮箱或企业邮箱，且成员在应用的通讯录数据范围与机器人可用范围内", false);
    }
    resolved.set(key, { openId, at: Date.now() });
    return openId;
  }

  /** 以 open_id 私聊发送任意类型消息，返回 message_id。 */
  async function sendMessage(to: { type: "open_id" | "chat_id"; id: string }, msgType: "text" | "file" | "image", content: unknown, uuid: string): Promise<string> {
    const result = messageSchema.safeParse(await request("POST", `/im/v1/messages?receive_id_type=${to.type}`, {
      receive_id: to.id,
      msg_type: msgType,
      content: JSON.stringify(content),
      uuid,
    }, await token()));
    if (!result.success) throw new ApiError(503, "LARK_INVALID_MESSAGE_RESPONSE", "Lark 未返回 message_id，发送结果可能未知", true);
    return result.data.data.message_id;
  }

  /** 收件人 → 消息接收方：群 ID 直接用 chat_id，邮箱解析为 open_id */
  async function target(recipient: string): Promise<{ type: "open_id" | "chat_id"; id: string }> {
    return isChatId(recipient) ? { type: "chat_id", id: recipient.trim() } : { type: "open_id", id: await resolveOpenId(recipient) };
  }

  return {
    resolveOpenId,
    /** 上传文件（POST /im/v1/files），返回 file_key；同一文件可发给多个收件人。 */
    async uploadFile(input: { fileName: string; fileType: "pdf" | "stream"; data: Uint8Array }): Promise<string> {
      if (input.data.byteLength === 0 || input.data.byteLength > MAX_FILE_BYTES) {
        throw new ApiError(400, "LARK_FILE_SIZE", "Lark 文件须大于 0 且不超过 30MB", false);
      }
      const form = new FormData();
      form.append("file_type", input.fileType);
      form.append("file_name", input.fileName);
      form.append("file", new Blob([new Uint8Array(input.data)]), input.fileName);
      const result = fileSchema.safeParse(await request("POST", "/im/v1/files", form, await token()));
      if (!result.success) throw new ApiError(503, "LARK_INVALID_FILE_RESPONSE", "Lark 未返回 file_key", true);
      return result.data.data.file_key;
    },
    /** 上传消息图片（POST /im/v1/images），返回 image_key；同一图片可发给多个收件人。权限同文件上传（im:resource）。 */
    async uploadImage(input: { fileName: string; data: Uint8Array }): Promise<string> {
      if (input.data.byteLength === 0 || input.data.byteLength > MAX_IMAGE_BYTES) {
        throw new ApiError(400, "LARK_FILE_SIZE", "Lark 图片须大于 0 且不超过 10MB", false);
      }
      const form = new FormData();
      form.append("image_type", "message");
      form.append("image", new Blob([new Uint8Array(input.data)]), input.fileName);
      const result = imageSchema.safeParse(await request("POST", "/im/v1/images", form, await token()));
      if (!result.success) throw new ApiError(503, "LARK_INVALID_FILE_RESPONSE", "Lark 未返回 image_key", true);
      return result.data.data.image_key;
    },
    /** 发送已上传的图片：email 为邮箱时私聊对应成员，为群 ID（oc_）时发到群里。 */
    async sendImage(input: { email: string; imageKey: string; uuid: string }): Promise<{ messageId: string; openId?: string }> {
      const to = await target(input.email);
      return { messageId: await sendMessage(to, "image", { image_key: input.imageKey }, input.uuid), ...(to.type === "open_id" ? { openId: to.id } : {}) };
    },
    /** 发送已上传的文件：email 为邮箱时私聊对应成员，为群 ID（oc_）时发到群里。 */
    async sendFile(input: { email: string; fileKey: string; uuid: string }): Promise<{ messageId: string; openId?: string }> {
      const to = await target(input.email);
      return { messageId: await sendMessage(to, "file", { file_key: input.fileKey }, input.uuid), ...(to.type === "open_id" ? { openId: to.id } : {}) };
    },
    /** 发送文本：email 为邮箱时私聊对应成员，为群 ID（oc_）时发到群里。 */
    async sendText(input: { email: string; text: string; uuid: string }): Promise<{ messageId: string; openId?: string }> {
      const to = await target(input.email);
      return { messageId: await sendMessage(to, "text", { text: input.text }, input.uuid), ...(to.type === "open_id" ? { openId: to.id } : {}) };
    },
  };
}
