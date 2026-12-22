import { z } from "zod";

/**
 * 服务端环境变量 Schema
 * 设计约束（design.md 1.3 / 12.3）：所有外部输入必须经过 Zod 校验，环境变量亦不例外。
 * 类型从 Schema 推断，新增变量须同步维护 .env.example。
 */
export const serverEnvSchema = z.object({
  // ---------- 应用 ----------
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  APP_URL: z.string().url().default("http://localhost:3100"),
  // 会话签名密钥，至少 32 字符
  AUTH_SECRET: z.string().min(32, "AUTH_SECRET 至少 32 字符"),

  // ---------- PT AI Access 统一认证（OIDC BFF，见 doc/鉴权接入PT-AI-Access设计.md） ----------
  // 默认值对应本地 pt-access 模拟器；接真实 Access 环境时必须显式覆盖
  /** identity 容器（Keycloak）realm 地址，用于 discovery/JWKS/授权端点 */
  OIDC_ISSUER: z.string().url().default("http://localhost:8094/realms/pt-ai"),
  OIDC_INTERNAL_ISSUER: z.string().url().optional(),
  OIDC_CLIENT_ID: z.string().default("pt-ai-cause"),
  OIDC_CLIENT_SECRET: z.string().default("pt-ai-cause-oidc-local-only"),
  /** access-app 容器内部接口基址（/internal/session-activated、/internal/principal） */
  ACCESS_INTERNAL_BASE_URL: z.string().url().default("http://localhost:4300"),
  ACCESS_INTERNAL_SECRET: z.string().default("pt-ai-access-internal-local-only"),
  /** cause 在 Access entryCatalog 中的入口 ID */
  ACCESS_ENTRY_ID: z.string().default("cause"),
  /** principal 请求期缓存秒数（fail-closed） */
  ACCESS_PRINCIPAL_CACHE_SECONDS: z.coerce.number().int().min(0).max(60).default(60),
  SESSION_POLICY_V1_MODE: z.enum(["legacy", "shadow", "enforce"]).default("legacy"),
  SESSION_IDLE_SECONDS: z.coerce.number().int().min(60).max(86400).default(36000),
  SESSION_MAX_SECONDS: z.coerce.number().int().min(60).max(86400).default(86400),
  SESSION_REMEMBER_IDLE_SECONDS: z.coerce.number().int().min(60).max(7776000).default(2592000),
  SESSION_REMEMBER_MAX_SECONDS: z.coerce.number().int().min(60).max(7776000).default(7776000),
  IDENTITY_SESSION_CLIENT_ID: z.string().optional(),
  IDENTITY_SESSION_CLIENT_SECRET: z.string().optional(),

  // ---------- 统一模型网关（所有 AI 调用的唯一入口，design.md 12.1） ----------
  MODEL_GATEWAY_BASE_URL: z.string().url(),
  MODEL_GATEWAY_API_KEY: z.string().min(1, "必须配置模型网关密钥"),
  MODEL_GATEWAY_DEFAULT_MODEL: z.string().min(1, "必须配置默认模型").default("openai/gpt-5.6-sol"),
  MODEL_GATEWAY_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),

  // ---------- PostgreSQL + pgvector 主存储（design.md 6.1） ----------
  DATABASE_URL: z.string().min(1, "必须配置 DATABASE_URL"),

  // ---------- Redis（design.md 6.3） ----------
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),

  // ---------- 消息队列（研究任务队列，预留） ----------
  MQ_URL: z.string().optional(),

  // ---------- MCP Gateway（OAuth2.1，design.md 5.1.3） ----------
  MCP_GATEWAY_URL: z.string().url().optional(),
  MCP_GATEWAY_CLIENT_ID: z.string().optional(),
  MCP_GATEWAY_CLIENT_SECRET: z.string().optional(),

  // ---------- Web 抓取 Firecrawl（design.md 5.1.4） ----------
  FIRECRAWL_API_KEY: z.string().optional(),
  FIRECRAWL_BASE_URL: z.string().url().default("https://api.firecrawl.dev"),

  // ---------- 对象存储（design.md 6.3） ----------
  OBJECT_STORAGE_ENDPOINT: z.string().url().optional(),
  OBJECT_STORAGE_ACCESS_KEY: z.string().optional(),
  OBJECT_STORAGE_SECRET_KEY: z.string().optional(),
  OBJECT_STORAGE_BUCKET: z.string().default("insight"),

  // ---------- Adjust 报告服务 API（见 doc/Adjust官网API与MCP对接指南-20260902.md） ----------
  /** API 识别码：Adjust 控制面板 → 账户设置 → 个人档案，Bearer Token 认证 */
  ADJUST_API_TOKEN: z.string().optional(),
  ADJUST_RS_API_BASE_URL: z.string().url().default("https://automate.adjust.com/reports-service"),
  /** 报告时区（如 +08:00）：同步落库与算子 API 直查统一口径，避免跨日错位 */
  ADJUST_RS_UTC_OFFSET: z.string().regex(/^[+-]\d{2}:\d{2}$/, "格式如 +08:00").optional(),
  /** Adjust 查询缓存与数据落地开关（查询缓存读写 / 查询后分解落库 / 定时同步共用）：默认关闭，Adjust 直查不读不写缓存、不落库、不同步 */
  ADJUST_QUERY_CACHE_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /** /ask 本地 SQL 通路开关：默认 false（断开）——不装配 sql_query/inspect_schema 工具，算子本地 SQL 路径拒绝执行，仅经 API 数据源取数；本地同步数据恢复后如需本地分析再置 true */
  ASK_LOCAL_SQL_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /** Agent API（/api/v1/agent/*，供 DSH 插件等外部 Agent 运行时只读取数）服务令牌：未配置时该组接口整体停用（503）；生成 openssl rand -hex 32 */
  CAUSE_AGENT_API_KEY: z.string().min(32, "CAUSE_AGENT_API_KEY 至少 32 字符（openssl rand -hex 32 生成）").optional(),

  // ---------- Lark 每日数据报告（应用机器人；与 Decision 告警各自配置，凭据仅服务端读取） ----------
  /** 定时发送开关：默认关闭，scripts/send-daily-reports.ts 直接跳过（--dry-run / --to / 管理页「立即发送」不受影响）；收件人在管理页「报告订阅」维护 */
  LARK_REPORT_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  LARK_APP_ID: z.string().trim().optional(),
  LARK_APP_SECRET: z.string().trim().optional(),
});

/** 服务端环境变量类型（从 Schema 推断） */
export type ServerEnv = z.infer<typeof serverEnvSchema>;

/**
 * 校验并返回服务端环境变量
 * 校验失败立即抛错（fail fast），避免带病启动
 */
export function parseServerEnv(source: Record<string, string | undefined>): ServerEnv {
  const parsed = serverEnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`环境变量校验失败：\n${issues}\n请检查 .env 配置（参考 .env.example）`);
  }
  if (parsed.data.APP_ENV !== "development") {
    for (const key of ["APP_URL", "OIDC_ISSUER", "OIDC_CLIENT_SECRET", "ACCESS_INTERNAL_BASE_URL", "ACCESS_INTERNAL_SECRET", "MODEL_GATEWAY_DEFAULT_MODEL"] as const) {
      if (!source[key] || String(parsed.data[key]).includes("local-only")) throw new Error(`Production requires explicit ${key}`);
    }
    for (const key of ["APP_URL", "OIDC_ISSUER"] as const) {
      const url = new URL(parsed.data[key]);
      if (url.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error(`Production requires HTTPS ${key}`);
    }
  }
  if (parsed.data.LARK_REPORT_ENABLED && (!parsed.data.LARK_APP_ID || !parsed.data.LARK_APP_SECRET)) {
    throw new Error("启用 Lark 每日报告必须配置 LARK_APP_ID 和 LARK_APP_SECRET");
  }
  if (parsed.data.SESSION_POLICY_V1_MODE === "enforce" && (!parsed.data.IDENTITY_SESSION_CLIENT_ID || !parsed.data.IDENTITY_SESSION_CLIENT_SECRET)) throw new Error("Enforced sessions require restricted Identity status credentials");
  return parsed.data;
}

/** 服务端环境变量（仅可在服务端代码中导入） */
export const env = parseServerEnv(process.env);
