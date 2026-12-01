import { beforeEach, describe, expect, it, vi } from "vitest";

// sql_query 护栏测试：Adjust 已切本地落地表（白名单），本地查询放行；受限模式仅开放白名单表。
// 隔离 DB/环境，并 stub tools.ts 引入的重型连接器（仅 createSqlQueryTool 被测，其余只需可导入）。
const envMock = vi.hoisted(() => ({
  DATABASE_URL: "postgresql://localhost:5432/test?schema=cause",
  MODEL_GATEWAY_BASE_URL: "https://gateway.test/v1",
  MODEL_GATEWAY_API_KEY: "test-key",
  MODEL_GATEWAY_DEFAULT_MODEL: "test-model",
  MODEL_GATEWAY_TIMEOUT_MS: 30000,
  ADJUST_QUERY_CACHE_ENABLED: false,
  ASK_LOCAL_SQL_ENABLED: true,
}));
vi.mock("@/lib/env", () => ({ env: envMock }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/server/connectors/postgres", () => ({
  executeReadOnlyQuery: vi.fn(async () => ({ columns: ["n"], rows: [{ n: 1 }], rowCount: 1, elapsedMs: 1, truncated: false })),
  introspectSchema: vi.fn(async () => []),
}));
vi.mock("@/lib/server/semantic/model-store", () => ({
  listAllSemanticModels: vi.fn(async () => [ADJUST_MODEL]),
}));
vi.mock("@/lib/server/connectors/datasources", () => ({
  listDataSources: vi.fn(async () => [ADJUST_SOURCE]),
  displayEndpoint: vi.fn(() => "rs.adjust.com"),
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

import { createSqlQueryTool, createInspectSchemaTool } from "@/lib/server/agents/tools";
import { createRunContext } from "@/lib/server/agents/events";
import { executeReadOnlyQuery, introspectSchema } from "@/lib/server/connectors/postgres";
import type { SemanticModelDef } from "@/lib/server/semantic/semantic-query";

const queryMock = vi.mocked(executeReadOnlyQuery);
const introspectMock = vi.mocked(introspectSchema);

const ADJUST_MODEL: SemanticModelDef = {
  id: "semantic_model_adjust_daily",
  name: "Adjust 投放日指标",
  schema: "data",
  table: "adjust_daily_metrics",
  timeColumn: "stat_date",
  description: "",
  dataSourceId: "data_source_adjust",
  metrics: [
    { id: "clicks", name: "点击量", column: "clicks", agg: "sum", description: "" },
    { id: "installs", name: "安装量", column: "installs", agg: "sum", description: "" },
  ],
  dimensions: [
    { id: "campaign_network", name: "投放计划", column: "campaign_network", description: "" },
    { id: "stat_date", name: "日期", column: "stat_date", apiSlug: "day", description: "" },
  ],
};

const ADJUST_SOURCE = {
  id: "data_source_adjust",
  name: "Adjust 报告服务",
  type: "api",
  apiConfig: { endpoint: "https://rs.adjust.com/reports-service", protocol: "rest", authType: "bearer", authToken: "token" },
  builtin: false,
  status: "active",
} as never;

function makeCtx() {
  return createRunContext({ questionId: "q", question: "q", sink: () => {} });
}

beforeEach(() => {
  envMock.ADJUST_QUERY_CACHE_ENABLED = false;
  envMock.ASK_LOCAL_SQL_ENABLED = true;
  queryMock.mockClear();
  introspectMock.mockResolvedValue([]);
});

describe("sql_query 本地放行（Adjust 已切本地落地表）", () => {
  it("adjust_daily_metrics 本地查询放行，不再受 ADJUST_QUERY_CACHE_ENABLED 门控", async () => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({
      sql: "SELECT campaign_network, SUM(clicks) FROM data.adjust_daily_metrics WHERE campaign_network ILIKE '%xc%' GROUP BY 1",
    });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(ctx.dataFindings.sql).toHaveLength(1);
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

  it("白名单表 adjust_daily_metrics 同样放行（与落地开关无关）", async () => {
    const ctx = makeCtx();
    const out = await createSqlQueryTool(ctx).invoke({
      sql: "SELECT stat_date, SUM(installs) AS installs FROM data.adjust_daily_metrics GROUP BY 1 ORDER BY 1",
    });
    const parsed = JSON.parse(out as string);
    expect(parsed.error).toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(ctx.dataFindings.sql).toHaveLength(1);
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
    expect(overview.map((t: { table: string }) => t.table)).toEqual(["google_ads_daily_metrics", "adjust_daily_metrics"]);
    const denied = JSON.parse(await createInspectSchemaTool(ctx).invoke({ table: "channel_daily_metrics" }) as string);
    expect(denied.error).toContain("不可查询");
    const allowed = JSON.parse(await createInspectSchemaTool(ctx).invoke({ table: "google_ads_daily_metrics" }) as string);
    expect(allowed.table).toBe("google_ads_daily_metrics");
  });
});