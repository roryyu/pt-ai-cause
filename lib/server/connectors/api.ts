/**
 * API 数据源连接器（design.md 5.1 数据接入层 · api 类型）
 *
 * 能力：
 * 1. testApiSource         — 连通性测试（GraphQL 用 { __typename } 探测，REST 用 GET 探测）
 * 2. executeRestRequest    — REST 请求（仅 GET/POST，path 不允许跨 host）
 * 3. executeGraphQLQuery   — GraphQL 查询（只读防护：拒绝 mutation/subscription）
 * 4. introspectGraphQLSchema — GraphQL Schema 内省（Query 根字段列表）
 *
 * 约束：
 * - endpoint 仅允许 http/https
 * - 超时 15s，响应体截断至 200KB
 * - 凭证（authToken/headers）仅在服务端使用，接口层不回显
 */

import { executeGa4Request } from "./google-analytics";
import { executeGoogleAdsRequest } from "./google-ads";

/** API 数据源配置（存于 data_sources.config） */
export interface ApiSourceConfig {
  /** REST base URL 或 GraphQL endpoint */
  endpoint: string;
  protocol: "rest" | "graphql" | "ga4" | "google_ads";
  customerId?: string;
  loginCustomerId?: string;
  /** Google Ads 同步的全部经理账户（多经理时，含 loginCustomerId） */
  loginCustomerIds?: string[];
  /** Google Ads 直接授权的客户账号（不在经理账户下） */
  directCustomerIds?: string[];
  authType: "none" | "bearer" | "api_key" | "basic" | "adc";
  /** GA4 数字属性 ID；认证由服务端 ADC 提供 */
  propertyId?: string;
  /** bearer/basic 凭证或 api key 值 */
  authToken?: string;
  /** api_key 时的 header 名，默认 X-API-Key */
  apiKeyHeader?: string;
  /** 额外自定义 header */
  headers?: Record<string, string>;
}

const TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 200 * 1024;

/** endpoint 协议校验 */
export function assertHttpUrl(url: string): { ok: boolean; reason?: string } {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, reason: "仅支持 http/https 协议" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "URL 格式非法" };
  }
}

/** 按 authType 组装认证请求头 */
export function buildAuthHeaders(config: ApiSourceConfig): Record<string, string> {
  const headers: Record<string, string> = { ...(config.headers ?? {}) };
  if (config.authType === "bearer" && config.authToken) {
    headers["authorization"] = `Bearer ${config.authToken}`;
  } else if (config.authType === "basic" && config.authToken) {
    headers["authorization"] = `Basic ${config.authToken}`;
  } else if (config.authType === "api_key" && config.authToken) {
    headers[config.apiKeyHeader || "X-API-Key"] = config.authToken;
  }
  return headers;
}

/**
 * 解析 Retry-After 响应头为毫秒数（纯函数）
 * 支持秒数（如 "120"）与 HTTP-date（如 "Wed, 21 Oct 2026 07:28:00 GMT"）两种格式；
 * 无法解析或已过期返回 undefined（官方建议：429 限流时优先遵循该头部）
 */
export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delay = dateMs - Date.now();
    return delay > 0 ? delay : undefined;
  }
  return undefined;
}

async function fetchWithLimits(
  url: string,
  init: RequestInit,
  maxBodyBytes: number = MAX_BODY_BYTES,
  timeoutMs: number = TIMEOUT_MS,
): Promise<{ status: number; contentType: string; body: string; truncated: boolean; retryAfterMs?: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal });
    // 本函数刻意返回所有响应（含 4xx/5xx），由调用方按 status 决策：
    // testApiSource 用 status<400/<500 判定可达并生成诊断，fetchWithRetry 用 429/503 触发指数退避。
    // 故此处不抛错，仅先取状态供限流退避判定，再读取响应体。
    const isRetryStatus = response.status === 429 || response.status === 503;
    const raw = await response.text();
    const truncated = raw.length > maxBodyBytes;
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      body: truncated ? raw.slice(0, maxBodyBytes) : raw,
      truncated,
      // 仅限流/服务不可用时读取，供上层指数退避（Adjust 速率限制 50 req/s，超限返回 429）
      ...(isRetryStatus ? { retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")) } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ─── 连接测试 ─────────────────────────────────────────────────────────────────

export interface ApiTestResult {
  ok: boolean;
  kind: "rest" | "graphql" | "ga4" | "google_ads";
  latencyMs: number;
  statusCode?: number;
  error?: string;
  /** endpoint 可达但存在异常语义时的诊断提示（如 401 认证被拒、400 缺必填参数） */
  hint?: string;
}

/** REST 探测状态码 → 诊断提示（endpoint 可达但认证/参数异常时帮助定位，缺 token 时上游实际返 401 而非 400） */
function restTestHint(status: number): string | undefined {
  if (status === 401 || status === 403) {
    return `endpoint 可达但认证被拒（HTTP ${status}）：请检查认证方式与 API Token 是否已配置且有效`;
  }
  if (status === 400) {
    return "endpoint 可达但探测请求被拒（HTTP 400）：endpoint 指向具体接口时通常为缺少必填参数（如 date_period），请在请求台带参验证";
  }
  if (status === 404) {
    return "根路径探测 404（未能验证认证有效性）：请在下方请求台用真实路径与参数验证";
  }
  return undefined;
}

/** 连通性测试：GraphQL 发 __typename 探测；REST 发 GET（status < 500 即视为可达） */
export async function testApiSource(config: ApiSourceConfig): Promise<ApiTestResult> {
  if (config.protocol === "google_ads") {
    try {
      const result = await executeGoogleAdsRequest(config, { method: "POST", path: config.customerId ? "campaigns" : "accounts", body: { limit: 1 } });
      const body = result.body as { error?: string; warning?: string; help?: Array<{ label: string; url: string }> };
      return { ok: result.status === 200 && !body.warning, kind: "google_ads", latencyMs: result.elapsedMs, statusCode: result.status,
        error: body.error ?? body.warning,
        hint: body.help?.map((h) => `${h.label}：${h.url}`).join("\n") ?? (config.customerId ? "campaign 列表读取成功；具体指标请按日期查询。" : "账户发现成功；请先选择账户，再验证 campaign 和指标权限。") };
    } catch {
      return { ok: false, kind: "google_ads", latencyMs: 0, error: "Google Ads 配置无效，请核对客户/经理 ID 与服务端 ADC" };
    }
  }
  if (config.protocol === "ga4") {
    const start = Date.now();
    try {
      const result = await executeGa4Request(config, {
        method: "POST", path: "runReport",
        body: { dateRanges: [{ startDate: "yesterday", endDate: "yesterday" }], metrics: [{ name: "activeUsers" }], limit: 1 },
      });
      return {
        ok: result.status === 200, kind: "ga4", latencyMs: Date.now() - start, statusCode: result.status,
        ...(result.status !== 200 ? { error: (result.body as { error: string }).error } : {}),
      };
    } catch {
      return { ok: false, kind: "ga4", latencyMs: Date.now() - start, error: "GA4 配置无效，请核对数字 Property ID" };
    }
  }
  const check = assertHttpUrl(config.endpoint);
  const start = Date.now();
  if (!check.ok) {
    return { ok: false, kind: config.protocol, latencyMs: 0, error: check.reason };
  }
  try {
    if (config.protocol === "graphql") {
      const result = await fetchWithLimits(config.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...buildAuthHeaders(config) },
        body: JSON.stringify({ query: "{ __typename }" }),
      });
      const ok = result.status < 400;
      return {
        ok,
        kind: "graphql",
        latencyMs: Date.now() - start,
        statusCode: result.status,
        error: ok
          ? undefined
          : result.status === 401 || result.status === 403
            ? `GraphQL endpoint 返回 HTTP ${result.status}（认证被拒，请检查 API Token 是否已配置且有效）`
            : `GraphQL endpoint 返回 HTTP ${result.status}`,
      };
    }
    const result = await fetchWithLimits(config.endpoint, {
      method: "GET",
      headers: buildAuthHeaders(config),
    });
    const ok = result.status < 500;
    return {
      ok,
      kind: "rest",
      latencyMs: Date.now() - start,
      statusCode: result.status,
      error: ok ? undefined : `endpoint 返回 HTTP ${result.status}`,
      hint: restTestHint(result.status),
    };
  } catch (error) {
    return {
      ok: false,
      kind: config.protocol,
      latencyMs: Date.now() - start,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ─── REST 请求 ────────────────────────────────────────────────────────────────

export interface RestRequestInput {
  method: "GET" | "POST";
  /** 相对路径（拼接到 endpoint），如 /v1/users */
  path?: string;
  /** query 参数 */
  params?: Record<string, string>;
  /** POST 请求体（JSON） */
  body?: unknown;
}

export interface ApiCallResult {
  status: number;
  contentType: string;
  /** 响应体（JSON 可解析时为对象，否则为文本） */
  body: unknown;
  elapsedMs: number;
  truncated: boolean;
  /** 429/503 时上游 Retry-After 头部解析结果（毫秒），供退避重试 */
  retryAfterMs?: number;
  /** 完整操作已超时等情况不再消耗重试预算。 */
  retryable?: boolean;
}

/**
 * 将 path 安全拼接到 endpoint（不允许换 host/协议）
 *
 * 拼接语义：保留 endpoint 的 base path——path 去除前导斜杠后追加到
 * endpoint 路径末尾（无尾斜杠自动补）。如 endpoint 为
 * `https://host/reports-service`、path 为 `/csv_report` 或 `csv_report`，
 * 均拼为 `https://host/reports-service/csv_report`（而非丢失 base path）。
 * endpoint 为纯域名时行为与标准相对路径解析一致。
 */
export function resolveRequestUrl(endpoint: string, path?: string, params?: Record<string, string>): string {
  const base = new URL(endpoint);
  let url = base;
  if (path && path.length > 0) {
    const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
    url = new URL(basePath + path.replace(/^\/+/, ""), base.origin);
  }
  if (url.origin !== base.origin) {
    throw new Error("path 不允许指向其他主机");
  }
  for (const [key, value] of Object.entries(params ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

/** 响应体解析：JSON（按 content-type 或形态启发）可解析时返回对象，否则保留原文（如 CSV） */
export function parseBody(raw: string, contentType: string): unknown {
  if (/json/i.test(contentType) || /^[\[{]/.test(raw.trim())) {
    try {
      return JSON.parse(raw);
    } catch {
      /* 保留原文 */
    }
  }
  return raw;
}

/** 执行 REST 请求（仅 GET/POST）；maxBodyBytes 可放宽响应体截断限制（缺省 200KB，
 * 供算子落库扩维取数等大明细场景使用，见 data-operators 的 EXPANDED_MAX_BODY_BYTES）；
 * timeoutMs 可放宽单请求超时（缺省 15s；Adjust 报告单日 5 维实测 ~12-24s，需更长预算） */
export async function executeRestRequest(
  config: ApiSourceConfig,
  input: RestRequestInput,
  opts?: { maxBodyBytes?: number; signal?: AbortSignal; timeoutMs?: number },
): Promise<ApiCallResult> {
  opts?.signal?.throwIfAborted();
  if (config.protocol === "google_ads") return executeGoogleAdsRequest(config, input, opts?.signal);
  if (config.protocol === "ga4") return executeGa4Request(config, input, opts?.maxBodyBytes, opts?.signal);
  const check = assertHttpUrl(config.endpoint);
  if (!check.ok) throw new Error(check.reason);
  if (input.method !== "GET" && input.method !== "POST") {
    throw new Error("仅允许 GET / POST 请求");
  }
  const url = resolveRequestUrl(config.endpoint, input.path, input.params);
  const start = Date.now();
  const result = await fetchWithLimits(url, {
    method: input.method,
    headers: {
      accept: "application/json, text/plain, */*",
      ...(input.method === "POST" ? { "content-type": "application/json" } : {}),
      ...buildAuthHeaders(config),
    },
    body: input.method === "POST" && input.body !== undefined ? JSON.stringify(input.body) : undefined,
    signal: opts?.signal,
  }, opts?.maxBodyBytes, opts?.timeoutMs);
  return {
    status: result.status,
    contentType: result.contentType,
    body: parseBody(result.body, result.contentType),
    elapsedMs: Date.now() - start,
    truncated: result.truncated,
    retryAfterMs: result.retryAfterMs,
  };
}

// ─── GraphQL ─────────────────────────────────────────────────────────────────

/**
 * 只读防护：解析文档首个操作关键字，拒绝 mutation/subscription。
 * 允许匿名查询（{ ... }）、query 操作与 fragment 前置定义。
 */
export function assertReadOnlyGraphQL(query: string): { ok: boolean; reason?: string } {
  // 去除注释与字符串，避免误判（如字段描述里出现 mutation 字样）
  const stripped = query
    .replace(/#[^\n]*/g, " ")
    .replace(/"([^"\\]|\\.)*"/g, '""');
  const match = stripped.match(/\b(query|mutation|subscription)\b/);
  const firstBrace = stripped.indexOf("{");
  if (match && (firstBrace === -1 || match.index! < firstBrace)) {
    if (match[1] === "mutation" || match[1] === "subscription") {
      return { ok: false, reason: `仅允许只读查询，禁止 ${match[1]} 操作` };
    }
  }
  return { ok: true };
}

export interface GraphQLResult {
  data: unknown;
  errors?: unknown[];
  elapsedMs: number;
  truncated: boolean;
}

/** 执行 GraphQL 查询（只读） */
export async function executeGraphQLQuery(
  config: ApiSourceConfig,
  input: { query: string; variables?: Record<string, unknown> },
): Promise<GraphQLResult> {
  if (config.protocol === "google_ads") throw new Error("Google Ads 不支持 GraphQL，请使用只读操作模板");
  if (config.protocol === "ga4") throw new Error("GA4 不支持 GraphQL，请使用 runReport");
  const urlCheck = assertHttpUrl(config.endpoint);
  if (!urlCheck.ok) throw new Error(urlCheck.reason);
  const readonlyCheck = assertReadOnlyGraphQL(input.query);
  if (!readonlyCheck.ok) throw new Error(readonlyCheck.reason);

  const start = Date.now();
  const result = await fetchWithLimits(config.endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", ...buildAuthHeaders(config) },
    body: JSON.stringify({ query: input.query, variables: input.variables ?? {} }),
  });
  const parsed = parseBody(result.body, result.contentType);
  if (result.status >= 400) {
    throw new Error(`GraphQL endpoint 返回 HTTP ${result.status}`);
  }
  const payload = (parsed ?? {}) as { data?: unknown; errors?: unknown[] };
  return {
    data: payload.data ?? null,
    errors: payload.errors,
    elapsedMs: Date.now() - start,
    truncated: result.truncated,
  };
}

// ─── GraphQL Schema 内省 ──────────────────────────────────────────────────────

export interface GraphQLFieldMeta {
  name: string;
  description: string;
  args: Array<{ name: string; type: string }>;
  returnType: string;
}

/** 按指定 ofType 嵌套深度生成内省查询（部分网关如 GraphCDN 限制查询深度，需逐级降级） */
function buildIntrospectionQuery(ofTypeDepth: number): string {
  let typeRef = "kind name";
  for (let i = 0; i < ofTypeDepth; i++) {
    typeRef = `kind name ofType { ${typeRef} }`;
  }
  return `query IntrospectQueryRoot {
  __schema {
    queryType {
      fields {
        name
        description
        args { name type { ${typeRef} } }
        type { ${typeRef} }
      }
    }
  }
}`;
}

interface IntrospectionTypeRef {
  kind: string;
  name: string | null;
  ofType?: IntrospectionTypeRef | null;
}

/** 将 introspection TypeRef 渲染为可读类型名（如 [User!]!） */
function renderTypeRef(ref: IntrospectionTypeRef | null | undefined): string {
  if (!ref) return "Unknown";
  if (ref.kind === "NON_NULL") return `${renderTypeRef(ref.ofType)}!`;
  if (ref.kind === "LIST") return `[${renderTypeRef(ref.ofType)}]`;
  return ref.name ?? "Unknown";
}

/** 内省 GraphQL Schema，返回 Query 根字段列表（截断至前 80 个；深度受限时逐级降级重试） */
export async function introspectGraphQLSchema(config: ApiSourceConfig): Promise<GraphQLFieldMeta[]> {
  let lastError: unknown;
  for (const depth of [3, 2, 1]) {
    let result: GraphQLResult;
    try {
      result = await executeGraphQLQuery(config, { query: buildIntrospectionQuery(depth) });
    } catch (error) {
      lastError = error;
      continue;
    }
    const data = result.data as {
      __schema?: {
        queryType?: {
          fields?: Array<{
            name: string;
            description: string | null;
            args: Array<{ name: string; type: IntrospectionTypeRef }>;
            type: IntrospectionTypeRef;
          }>;
        };
      };
    } | null;
    const fields = data?.__schema?.queryType?.fields ?? [];
    if (fields.length === 0) {
      lastError = new Error(
        result.errors?.length
          ? `Schema 内省失败：${JSON.stringify(result.errors).slice(0, 300)}`
          : "Schema 内省未返回任何 Query 字段",
      );
      continue;
    }
    return fields.slice(0, 80).map((f) => ({
      name: f.name,
      description: (f.description ?? "").slice(0, 200),
      args: f.args.map((a) => ({ name: a.name, type: renderTypeRef(a.type) })),
      returnType: renderTypeRef(f.type),
    }));
  }
  throw lastError instanceof Error ? lastError : new Error("Schema 内省失败");
}
