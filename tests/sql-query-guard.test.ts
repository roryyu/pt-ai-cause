import { beforeEach, describe, expect, it, vi } from "vitest";

// sql_query 护栏测试：Adjust 同步落地表不在 /ask 查询范围内（任何模式均拒绝）；受限模式仅开放 Google Ads 白名单表。
// 隔离 DB/环境，并 stub tools.ts 引入的重型连接器（仅 createSqlQueryTool 被测，其余只需可导入）。
const envMock = vi.hoisted(() => ({
  DATABASE_URL: "postgresql://localhost:5432/test?schema=cause",
  MODEL_GATEWAY_BASE_URL: "https://gateway.test/v1",
  MODEL_GATEWAY_API_KEY: "test-key",
  MODEL_GATEWAY_DEFAULT_MODEL: "test-model",
  MODEL_GATEWAY_TIMEOUT_MS: 30000,
  ASK_LOCAL_SQL_ENABLED: true,
}));
vi.mock("@/lib/env", () => ({ env: envMock }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/server/connectors/postgres", () => ({
  executeReadOnlyQuery: vi.fn(async () => ({ columns: ["n"], rows: [{ n: 1 }], rowCount: 1, elapsedMs: 1, truncated: false })),
  introspectSchema: vi.fn(async () => []),
}));
vi.mock("@/lib/server/semantic/model-store", () => ({
  listAllSemanticModels: vi.fn(async () => []),
}));
vi.mock("@/lib/server/connectors/datasources", () => ({
  listDataSources: vi.fn(async () => []),
  displayEndpoint: vi.fn(() => ""),
}));
vi.mock("@/lib/server/connectors/api-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/connectors/api-cache")>();
  return { ...actual, cachedRestRequest: vi.fn() };
});
vi.mock("@/lib/server/integrations/api-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/integrations/api-ingest")>();
  return { ...actual, persistApiRowsToDataTable: vi.fn(async () => 0) };
});
// 重型连接器 stub（不被本测试触达，仅保证 tools.ts 可导入）
vi.mock("@/lib/server/connectors/web", () => ({ webSearch: vi.fn(), fetchPage: vi.fn() }));
vi.mock("@/lib/server/connectors/api", () => ({ executeGraphQLQuery: vi.fn() }));
vi.mock("@/lib/server/connectors/mcp", () => ({ runMcpReactAgent: vi.fn() }));
vi.mock("@/lib/server/connectors/csv", () => ({ parseCsvTable: vi.fn(), csvTableToObjects: vi.fn() }));
vi.mock("@/lib/server/connectors/google-ads", () => ({ serializeGoogleAdsResult: vi.fn() }));
vi.mock("@/lib/server/connectors/deadline", () => ({
  withDeadline: vi.fn((p: unknown) => p),
  QueryTimeoutError: class extends Error {},
  API_QUERY_TIMEOUT_MS: 30000,
}));

import { createSqlQueryTool, createInspectSchemaTool, largeTableOperatorViolation, largeTableSqlViolation } from "@/lib/server/agents/tools";
import { createRunContext } from "@/lib/server/agents/events";
import { executeReadOnlyQuery, introspectSchema } from "@/lib/server/connectors/postgres";

const queryMock = vi.mocked(executeReadOnlyQuery);
const introspectMock = vi.mocked(introspectSchema);

function makeCtx() {
  return createRunContext({ questionId: "q", question: "q", sink: () => {} });
}

beforeEach(() => {
  envMock.ASK_LOCAL_SQL_ENABLED = true;
  queryMock.mockClear();
  introspectMock.mockResolvedValue([]);
});

describe("sql_query 本地总开关开启", () => {
  it.each([
    "SELECT campaign_network, SUM(clicks) FROM data.adjust_daily_metrics WHERE campaign_network ILIKE '%xc%' GROUP BY 1",
    "SELECT app, SUM(installs) FROM data.adjust_daily_app_metrics GROUP BY 1",
    'SELECT * FROM "data"."ADJUST_DAILY_APP_METRICS"',
    "SELECT * FROM adjust_daily_future_metrics",
    "SELECT body FROM cause.api_query_cache",
  ])("Adjust 数据不在问答查询范围内：拒绝且不执行 SQL（%s）", async (sql) => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({ sql });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toContain("不在问答查询范围内");
    expect(queryMock).not.toHaveBeenCalled();
    expect(ctx.dataFindings.sql).toHaveLength(0);
  });

  it("inspect_schema 隐藏全部 Adjust 表，其他表照常可见", async () => {
    introspectMock.mockResolvedValue([
      { table: "adjust_daily_app_metrics", columns: [{ name: "installs", dataType: "bigint" }] },
      { table: "adjust_daily_metrics", columns: [{ name: "clicks", dataType: "bigint" }] },
      { table: "channel_daily_metrics", columns: [{ name: "clicks", dataType: "bigint" }] },
    ] as never);
    const ctx = makeCtx();
    const overview = JSON.parse(await createInspectSchemaTool(ctx).invoke({}) as string);
    expect(overview.map((t: { table: string }) => t.table)).toEqual(["channel_daily_metrics"]);
    const denied = JSON.parse(await createInspectSchemaTool(ctx).invoke({ table: "adjust_daily_metrics" }) as string);
    expect(denied.error).toContain("不可查询");
  });

  it("查询本地 BI 表（非 Adjust）不受影响", async () => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({
      sql: "SELECT SUM(clicks) FROM data.channel_daily_metrics",
    });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });
});

describe("sql_query 受限模式（ASK_LOCAL_SQL_ENABLED=false，仅白名单表豁免）", () => {
  beforeEach(() => {
    envMock.ASK_LOCAL_SQL_ENABLED = false;
    introspectMock.mockResolvedValue([
      { table: "google_ads_daily_metrics", columns: [{ name: "clicks", dataType: "bigint" }] },
      { table: "adjust_daily_metrics", columns: [{ name: "clicks", dataType: "bigint" }] },
      { table: "channel_daily_metrics", columns: [{ name: "clicks", dataType: "bigint" }] },
    ] as never);
  });

  it("白名单表 google_ads_daily_metrics 放行，正常执行本地 SQL", async () => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({
      sql: "SELECT stat_date, SUM(clicks) AS clicks FROM data.google_ads_daily_metrics GROUP BY 1 ORDER BY 1",
    });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(ctx.dataFindings.sql).toHaveLength(1);
  });

  it("adjust_daily_metrics 不再属于白名单：拒绝且不执行 SQL", async () => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({
      sql: "SELECT stat_date, SUM(installs) AS installs FROM data.adjust_daily_metrics GROUP BY 1 ORDER BY 1",
    });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toContain("不在问答查询范围内");
    expect(queryMock).not.toHaveBeenCalled();
    expect(ctx.dataFindings.sql).toHaveLength(0);
  });

  it("非白名单本地表被拒绝，不执行 SQL", async () => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({
      sql: "SELECT SUM(clicks) FROM data.channel_daily_metrics",
    });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toContain("仅开放");
    expect(parsed.error).toContain("google_ads_daily_metrics");
    expect(queryMock).not.toHaveBeenCalled();
    expect(ctx.dataFindings.sql).toHaveLength(0);
  });

  it("引用白名单表但跨 schema（cause.*）被拒绝", async () => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({
      sql: "SELECT g.clicks FROM data.google_ads_daily_metrics g JOIN cause.users u ON true",
    });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toContain("跨 schema");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("白名单表 JOIN 其他 data 表被拒绝（逐一拦截非白名单表）", async () => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({
      sql: "SELECT g.stat_date FROM data.google_ads_daily_metrics g JOIN data.channel_daily_metrics c ON g.stat_date = c.stat_date",
    });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toContain("channel_daily_metrics");
    expect(parsed.error).toContain("不可查询");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("inspect_schema 受限模式仅暴露白名单表，其他表不可见", async () => {
    const ctx = makeCtx();
    const overview = JSON.parse(await createInspectSchemaTool(ctx).invoke({}) as string);
    expect(overview.map((t: { table: string }) => t.table)).toEqual(["google_ads_daily_metrics"]);
    const denied = JSON.parse(await createInspectSchemaTool(ctx).invoke({ table: "channel_daily_metrics" }) as string);
    expect(denied.error).toContain("不可查询");
    const allowed = JSON.parse(await createInspectSchemaTool(ctx).invoke({ table: "google_ads_daily_metrics" }) as string);
    expect(allowed.table).toBe("google_ads_daily_metrics");
  });
});
describe("Google Ads 明细表（受限模式白名单）", () => {
  const DETAIL_TABLES = [
    "google_ads_daily_event_metrics",
    "google_ads_daily_keyword_metrics",
    "google_ads_daily_asset_metrics",
    "google_ads_daily_campaign_tcpa_metrics",
  ];

  beforeEach(() => {
    envMock.ASK_LOCAL_SQL_ENABLED = false;
    introspectMock.mockResolvedValue(
      [...DETAIL_TABLES, "google_ads_daily_metrics", "google_ads_daily_searchkey_metrics", "adjust_daily_metrics", "channel_daily_metrics"]
        .map((table) => ({ table, columns: [{ name: "cost", dataType: "numeric" }] })) as never,
    );
  });

  it.each(DETAIL_TABLES)("%s 放行（总开关关闭时仍可查询）", async (table) => {
    const out = JSON.parse(await createSqlQueryTool(makeCtx()).invoke({ sql: `SELECT SUM(cost) FROM data.${table}` }) as string);
    expect(out.error).toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it("tCPA 表 JOIN 日报表放行（两张均为白名单表）", async () => {
    const out = JSON.parse(await createSqlQueryTool(makeCtx()).invoke({
      sql: "SELECT t.campaign_name, SUM(t.cost)/NULLIF(SUM(t.conversions),0) AS cpa FROM data.google_ads_daily_campaign_tcpa_metrics t JOIN data.google_ads_daily_metrics d USING (stat_date, customer_id, campaign_id) GROUP BY 1",
    }) as string);
    expect(out.error).toBeUndefined();
  });

  it("inspect_schema 可见全部 6 张 Google Ads 表，不含 Adjust/其他表", async () => {
    const overview = JSON.parse(await createInspectSchemaTool(makeCtx()).invoke({}) as string);
    expect(overview.map((t: { table: string }) => t.table).sort()).toEqual(
      [...DETAIL_TABLES, "google_ads_daily_metrics", "google_ads_daily_searchkey_metrics"].sort(),
    );
  });

  it("搜索词大表：缺日期/聚合/LIMIT 一律拒绝且不执行", async () => {
    for (const sql of [
      "SELECT search_term, SUM(clicks) FROM data.google_ads_daily_searchkey_metrics GROUP BY 1 LIMIT 10",
      "SELECT search_term, clicks FROM data.google_ads_daily_searchkey_metrics WHERE stat_date = '2026-12-01' LIMIT 10",
      "SELECT search_term, SUM(clicks) FROM data.google_ads_daily_searchkey_metrics WHERE stat_date >= '2026-12-01' GROUP BY 1",
      "SELECT search_term, SUM(clicks) FROM data.google_ads_daily_searchkey_metrics WHERE stat_date >= '2026-12-01' GROUP BY 1 LIMIT 5000",
    ]) {
      const out = JSON.parse(await createSqlQueryTool(makeCtx()).invoke({ sql }) as string);
      expect(out.error, sql).toContain("百万行级大表");
    }
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("搜索词大表：限定日期 + 聚合 + LIMIT 放行", async () => {
    const out = JSON.parse(await createSqlQueryTool(makeCtx()).invoke({
      sql: "SELECT search_term, SUM(clicks) AS clicks FROM data.google_ads_daily_searchkey_metrics WHERE stat_date BETWEEN '2026-12-01' AND '2026-12-07' GROUP BY 1 ORDER BY 2 DESC LIMIT 50",
    }) as string);
    expect(out.error).toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });
});

describe("largeTableOperatorViolation（搜索词大表算子须传 from/to）", () => {
  const SEARCHKEY_MODEL = {
    id: "semantic_model_google_ads_searchkey", name: "Google Ads 搜索词日指标", schema: "data",
    table: "google_ads_daily_searchkey_metrics", timeColumn: "stat_date", description: "",
    metrics: [{ id: "searchkey_clicks", name: "点击量", column: "clicks", agg: "sum" as const, description: "" }],
    dimensions: [{ id: "search_term", name: "搜索词", column: "search_term", description: "" }],
  };
  const KEYWORD_MODEL = { ...SEARCHKEY_MODEL, id: "m_kw", table: "google_ads_daily_keyword_metrics", metrics: [{ ...SEARCHKEY_MODEL.metrics[0]!, id: "kw_clicks" }] };
  const models = [SEARCHKEY_MODEL, KEYWORD_MODEL];

  it("大表缺 from 或 to 时拒绝（aggregate / filter）", () => {
    expect(largeTableOperatorViolation("aggregate", { metric: "searchkey_clicks", groupBy: "search_term", from: "2026-12-01" }, models)).toContain("from 与 to");
    expect(largeTableOperatorViolation("filter", { model: SEARCHKEY_MODEL.id }, models)).toContain("from 与 to");
  });

  it("大表传齐日期、或非大表模型、或指标无法解析时放行", () => {
    expect(largeTableOperatorViolation("timeseries", { metric: "searchkey_clicks", from: "2026-12-01", to: "2026-12-07" }, models)).toBeNull();
    expect(largeTableOperatorViolation("aggregate", { metric: "kw_clicks", groupBy: "search_term" }, models)).toBeNull();
    expect(largeTableOperatorViolation("aggregate", { metric: "unknown" }, models)).toBeNull();
  });

  it("largeTableSqlViolation 不涉及大表时返回 null", () => {
    expect(largeTableSqlViolation("SELECT * FROM data.google_ads_daily_keyword_metrics")).toBeNull();
  });
});

describe("查询结果注册为表格的行数上限 tableRowLimit", () => {
  const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i }));

  it("缺省 60 行：超过 60 行的结果不注册为表格", async () => {
    const ctx = makeCtx();
    expect(ctx.tableRowLimit).toBe(60);
    queryMock.mockResolvedValueOnce({ columns: ["n"], rows: rowsOf(61), rowCount: 61, elapsedMs: 1, truncated: false });
    await createSqlQueryTool(ctx).invoke({ sql: "SELECT n FROM data.channel_daily_metrics" });
    expect(ctx.dataFindings.tables).toHaveLength(0);
  });

  it("MCP 放宽到 300 行：200 行结果注册为表格并保留全部行", async () => {
    const ctx = createRunContext({ questionId: "q", question: "q", sink: () => {}, tableRowLimit: 300 });
    queryMock.mockResolvedValueOnce({ columns: ["n"], rows: rowsOf(200), rowCount: 200, elapsedMs: 1, truncated: false });
    await createSqlQueryTool(ctx).invoke({ sql: "SELECT n FROM data.channel_daily_metrics" });
    expect(ctx.dataFindings.tables).toHaveLength(1);
    expect(ctx.dataFindings.tables[0]!.rows).toHaveLength(200);
  });
});
