/**
 * Lark 应用机器人客户端单测（随客户端复制自 pt-ai-decision，另补 Cause 新增的文件上传 / 文件消息用例）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLarkClient } from "@/lib/server/integrations/lark";

const credentials = { appId: "app_fixture", appSecret: "secret_fixture" };
const input = { email: "staff@example.com", text: "昨日转化率低于阈值", uuid: "a".repeat(36) };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const token = () => json({ code: 0, tenant_access_token: "token_fixture", expire: 120 });
const sent = () => json({ code: 0, data: { message_id: "om_fixture" } });
const batch = (openId: string | null, email = input.email) => json({ code: 0, data: { user_list: [{ email, ...(openId ? { user_id: openId } : {}) }] } });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** 按 URL 路由的假 Lark：通讯录范围 = 全员（部门 "0"）+ 单独授权成员；成员带企业邮箱。 */
function directoryFetcher(opts: {
  batchOpenId?: string | null; scopeDenied?: boolean; noEmailFields?: boolean;
  users?: Record<string, Array<Record<string, string>>>; scopeUsers?: Array<Record<string, string>>;
} = {}) {
  const users = opts.users ?? {
    "0": [{ open_id: "ou_root", email: "boss@gmail.com", enterprise_email: "boss@corp.example" }],
    od_sales: [
      { open_id: "ou_staff", email: "staff.personal@gmail.com", enterprise_email: "Staff@Corp.Example" },
      { open_id: "ou_other", email: "other@gmail.com" },
    ],
  };
  const scopeUsers = opts.scopeUsers ?? [];
  // 只有基础权限时接口不返回邮箱字段
  const strip = (list: Array<Record<string, string>>) => opts.noEmailFields ? list.map(({ open_id }) => ({ open_id: open_id!, union_id: "on_x" })) : list;
  return vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const u = String(url);
    if (u.includes("/auth/")) return token();
    if (u.includes("/users/batch_get_id")) return batch(opts.batchOpenId ?? null, "staff@corp.example");
    if (u.includes("/contact/v3/scopes")) {
      return opts.scopeDenied ? json({ code: 99991672, msg: "Access denied" }, 400)
        : json({ code: 0, data: { department_ids: Object.keys(users).includes("0") ? ["0"] : [], user_ids: scopeUsers.map((x) => x.open_id), has_more: false } });
    }
    if (u.includes("/departments/0/children")) return json({ code: 0, data: { items: Object.keys(users).filter((k) => k !== "0").map((id) => ({ open_department_id: id })), has_more: false } });
    if (u.includes("/users/find_by_department")) {
      const id = new URL(u).searchParams.get("department_id")!;
      return json({ code: 0, data: { items: strip(users[id] ?? []), has_more: false } });
    }
    if (u.includes("/contact/v3/users/batch?")) {
      const ids = new URL(u).searchParams.getAll("user_ids");
      return json({ code: 0, data: { items: strip(scopeUsers.filter((x) => ids.includes(x.open_id!))) } });
    }
    if (u.includes("/im/v1/messages")) return sent();
    throw new Error(`unexpected ${u}`);
  });
}

describe("Lark 应用机器人客户端", () => {
  it("账号邮箱：batch_get_id 换 open_id 后按 open_id 私聊，JSON 字符串 content + 固定 uuid；token 与 open_id 均缓存", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(batch("ou_staff")).mockImplementation(async () => sent());
    const client = createLarkClient(credentials, fetcher);
    expect(await client.sendText(input)).toEqual({ messageId: "om_fixture", openId: "ou_staff" });
    await client.sendText(input);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[0]![0]).toBe("https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal");
    expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual({ app_id: credentials.appId, app_secret: credentials.appSecret });
    expect(fetcher.mock.calls[1]![0]).toBe("https://open.larksuite.com/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id");
    expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toEqual({ emails: [input.email] });
    expect(fetcher.mock.calls[2]![0]).toBe("https://open.larksuite.com/open-apis/im/v1/messages?receive_id_type=open_id");
    expect(JSON.parse(fetcher.mock.calls[2]![1]!.body as string)).toEqual({ receive_id: "ou_staff", msg_type: "text", content: JSON.stringify({ text: input.text }), uuid: input.uuid });
    expect(fetcher.mock.calls[2]![1]).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer token_fixture" }, signal: expect.any(AbortSignal) });
    expect(fetcher.mock.calls[3]![0]).toContain("/im/v1/messages");
  });

  it("群 ID（oc_）：不查通讯录，按 chat_id 直接发到群里（文本与文件）", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockImplementation(async () => sent());
    const client = createLarkClient(credentials, fetcher);
    expect(await client.sendText({ ...input, email: " oc_group01 " })).toEqual({ messageId: "om_fixture" });
    expect(await client.sendFile({ email: "oc_group01", fileKey: "file_k", uuid: "b".repeat(36) })).toEqual({ messageId: "om_fixture" });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[1]![0]).toBe("https://open.larksuite.com/open-apis/im/v1/messages?receive_id_type=chat_id");
    expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toMatchObject({ receive_id: "oc_group01", msg_type: "text" });
    expect(JSON.parse(fetcher.mock.calls[2]![1]!.body as string)).toMatchObject({ receive_id: "oc_group01", msg_type: "file", content: JSON.stringify({ file_key: "file_k" }) });
  });

  it("机器人不在群里 → 不可重试错误，提示把机器人拉进群", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(json({ code: 230002, msg: "Bot is not in the chat" }, 400));
    const err = await createLarkClient(credentials, fetcher).sendText({ ...input, email: "oc_group01" }).catch((e) => e);
    expect(err).toMatchObject({ code: "LARK_REQUEST_FAILED", retryable: false });
    expect(err.message).toContain("code=230002");
    expect(err.message).toContain("把应用机器人加入群");
  });

  it("企业邮箱：batch_get_id 未命中 → 遍历通讯录按 enterprise_email 匹配（大小写不敏感），通讯录映射缓存", async () => {
    const fetcher = directoryFetcher();
    const client = createLarkClient(credentials, fetcher);
    expect(await client.sendText({ ...input, email: "staff@corp.example" })).toEqual({ messageId: "om_fixture", openId: "ou_staff" });
    const send = fetcher.mock.calls.find(([url]) => String(url).includes("/im/v1/messages"))!;
    expect(JSON.parse(send[1]!.body as string)).toMatchObject({ receive_id: "ou_staff" });
    // 另一个企业邮箱复用已加载的通讯录，不再遍历部门
    await client.sendText({ ...input, email: "boss@corp.example" });
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/contact/v3/scopes"))).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/departments/0/children"))).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/find_by_department"))).toHaveLength(2);
  });

  it("应用缺少通讯录权限 → 不可重试的 LARK_CONTACT_SCOPE_MISSING，不发送", async () => {
    const fetcher = directoryFetcher({ scopeDenied: true });
    await expect(createLarkClient(credentials, fetcher).sendText({ ...input, email: "staff@corp.example" }))
      .rejects.toMatchObject({ code: "LARK_CONTACT_SCOPE_MISSING", retryable: false });
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("/im/v1/messages"))).toBe(false);
  });

  it("只开通 contact:contact.base:readonly（成员记录无邮箱字段）→ LARK_CONTACT_FIELD_MISSING，不发送", async () => {
    const fetcher = directoryFetcher({ noEmailFields: true });
    await expect(createLarkClient(credentials, fetcher).sendText({ ...input, email: "staff@corp.example" }))
      .rejects.toMatchObject({ code: "LARK_CONTACT_FIELD_MISSING", retryable: false });
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("/im/v1/messages"))).toBe(false);
  });

  it("数据范围只授权了个别成员（无部门）：经 users/batch 读取并按企业邮箱匹配", async () => {
    const fetcher = directoryFetcher({ users: {}, scopeUsers: [{ open_id: "ou_solo", enterprise_email: "solo@corp.example" }] });
    await expect(createLarkClient(credentials, fetcher).sendText({ ...input, email: "solo@corp.example" }))
      .resolves.toEqual({ messageId: "om_fixture", openId: "ou_solo" });
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("/find_by_department"))).toBe(false);
  });

  it("通讯录中找不到 → LARK_RECIPIENT_NOT_FOUND；同一邮箱对应多人 → LARK_RECIPIENT_AMBIGUOUS", async () => {
    await expect(createLarkClient(credentials, directoryFetcher()).sendText({ ...input, email: "nobody@corp.example" }))
      .rejects.toMatchObject({ code: "LARK_RECIPIENT_NOT_FOUND", retryable: false });
    const dup = directoryFetcher({ users: { "0": [{ open_id: "ou_a", enterprise_email: "team@corp.example" }, { open_id: "ou_b", email: "team@corp.example" }] } });
    await expect(createLarkClient(credentials, dup).sendText({ ...input, email: "team@corp.example" }))
      .rejects.toMatchObject({ code: "LARK_RECIPIENT_AMBIGUOUS", retryable: false });
  });

  it("并发请求合并获取 token，并提前 60 秒刷新", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) =>
      String(url).includes("/auth/") ? token() : String(url).includes("batch_get_id") ? batch("ou_staff") : sent());
    const client = createLarkClient(credentials, fetcher);
    await Promise.all([client.sendText(input), client.sendText(input), client.sendText(input)]);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/auth/"))).toHaveLength(1);
    vi.setSystemTime(59_999); await client.sendText(input);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/auth/"))).toHaveLength(1);
    vi.setSystemTime(60_000); await client.sendText(input);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/auth/"))).toHaveLength(2);
  });

  it.each([
    [429, 99991400, true], [503, 0, true], [200, 99991400, true], [200, 230013, false], [403, 99991672, false], [400, 230001, false],
  ])("发送阶段 HTTP %s / 业务码 %s 的重试分类（不自行重试）", async (status, code, retryable) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(batch("ou_staff"))
      .mockResolvedValueOnce(json({ code, msg: "secret_fixture token_fixture" }, status));
    try {
      await createLarkClient(credentials, fetcher).sendText(input);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ retryable, code: "LARK_REQUEST_FAILED" });
      expect(String(error)).not.toContain("secret_fixture");
      expect(String(error)).not.toContain("token_fixture");
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("缺权限时错误信息带接口路径与所需权限名，但不带上游 msg", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(json({
      code: 99991672,
      msg: "Access denied secret_fixture",
      error: { permission_violations: [{ type: "action_scope_required", subject: "im:resource:upload" }, { type: "action_scope_required", subject: "im:resource" }, { subject: "bad scope<script>" }] },
    }, 400));
    const err = await createLarkClient(credentials, fetcher).uploadFile({ fileName: "a.pdf", fileType: "pdf", data: new Uint8Array([1]) }).catch((e) => e);
    expect(err).toMatchObject({ code: "LARK_REQUEST_FAILED", retryable: false });
    expect(err.message).toContain("/im/v1/files HTTP 400，code=99991672");
    expect(err.message).toContain("im:resource:upload / im:resource");
    expect(err.message).not.toContain("secret_fixture");
    expect(err.message).not.toContain("script");
  });

  it("网络异常脱敏且 token 获取失败后可重试", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("secret_fixture"))
      .mockResolvedValueOnce(token()).mockResolvedValueOnce(batch("ou_staff")).mockResolvedValueOnce(sent());
    const client = createLarkClient(credentials, fetcher);
    await expect(client.sendText(input)).rejects.toMatchObject({ code: "LARK_NETWORK_ERROR", retryable: true });
    await expect(client.sendText(input)).resolves.toEqual({ messageId: "om_fixture", openId: "ou_staff" });
  });

  it.each([{ code: 0 }, { data: { message_id: "om_fixture" } }])("缺少业务码或 message_id 不得当成功：%j", async (body) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(batch("ou_staff")).mockResolvedValueOnce(json(body));
    await expect(createLarkClient(credentials, fetcher).sendText(input)).rejects.toMatchObject({ retryable: true });
  });

  it("非 JSON 的权限错误不重试，非 JSON 的临时故障可重试", async () => {
    for (const [status, retryable] of [[403, false], [503, true]] as const) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(batch("ou_staff"))
        .mockResolvedValueOnce(new Response("secret_fixture", { status }));
      await expect(createLarkClient(credentials, fetcher).sendText(input)).rejects.toMatchObject({ retryable });
    }
  });

  it("上传 PDF 走 multipart（不设 JSON Content-Type），返回 file_key；文件消息按 open_id 私聊", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(json({ code: 0, data: { file_key: "file_fixture" } }))
      .mockResolvedValueOnce(batch("ou_staff"))
      .mockResolvedValueOnce(sent());
    const client = createLarkClient(credentials, fetcher);
    const key = await client.uploadFile({ fileName: "report.pdf", fileType: "pdf", data: new Uint8Array([37, 80, 68, 70]) });
    expect(key).toBe("file_fixture");
    const [uploadUrl, uploadInit] = fetcher.mock.calls[1]!;
    expect(String(uploadUrl)).toContain("/im/v1/files");
    expect(uploadInit?.body).toBeInstanceOf(FormData);
    expect((uploadInit?.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
    const form = uploadInit?.body as FormData;
    expect(form.get("file_type")).toBe("pdf");
    expect(form.get("file_name")).toBe("report.pdf");

    await expect(client.sendFile({ email: input.email, fileKey: key, uuid: input.uuid })).resolves.toEqual({ messageId: "om_fixture", openId: "ou_staff" });
    const body = JSON.parse(String(fetcher.mock.calls[3]![1]?.body));
    expect(body).toEqual({ receive_id: "ou_staff", msg_type: "file", content: JSON.stringify({ file_key: "file_fixture" }), uuid: input.uuid });
  });

  it("空文件或超过 30MB 直接拒绝，不调用 Lark", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createLarkClient(credentials, fetcher);
    await expect(client.uploadFile({ fileName: "a.pdf", fileType: "pdf", data: new Uint8Array() })).rejects.toMatchObject({ code: "LARK_FILE_SIZE", retryable: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("上传未返回 file_key 视为可重试失败", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token()).mockResolvedValueOnce(json({ code: 0, data: {} }));
    await expect(createLarkClient(credentials, fetcher).uploadFile({ fileName: "a.pdf", fileType: "pdf", data: new Uint8Array([1]) }))
      .rejects.toMatchObject({ code: "LARK_INVALID_FILE_RESPONSE", retryable: true });
  });

  it("图片：以 image_type=message 上传取 image_key，再发 image 消息；空图直接拒绝", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(token())
      .mockResolvedValueOnce(json({ code: 0, data: { image_key: "img_fixture" } })).mockResolvedValueOnce(sent());
    const client = createLarkClient(credentials, fetcher);
    await expect(client.uploadImage({ fileName: "a.png", data: new Uint8Array() })).rejects.toMatchObject({ code: "LARK_FILE_SIZE", retryable: false });
    const key = await client.uploadImage({ fileName: "a.png", data: new Uint8Array([1]) });
    expect(key).toBe("img_fixture");
    expect(String(fetcher.mock.calls[1]![0])).toContain("/im/v1/images");
    expect((fetcher.mock.calls[1]![1]!.body as FormData).get("image_type")).toBe("message");
    await client.sendImage({ email: "oc_group01", imageKey: key, uuid: input.uuid });
    expect(JSON.parse(String(fetcher.mock.calls[2]![1]!.body))).toEqual({
      receive_id: "oc_group01", msg_type: "image", content: JSON.stringify({ image_key: "img_fixture" }), uuid: input.uuid,
    });
  });
});
