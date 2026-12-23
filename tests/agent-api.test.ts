import { beforeEach, describe, expect, it, vi } from "vitest";

// Agent API（/api/v1/agent/* 背后的 service 与鉴权）测试：
// 护栏与老 /ask 链路同口径（Adjust 排除 / 大表日期+聚合+LIMIT / 受限白名单）；鉴权 fail-closed。
const envMock = vi.hoisted(() => ({
  DATABASE_URL: "postgresql://localhost:5432/test?schema=cause",
  MODEL_GATEWAY_BASE_URL: "https://gateway.test/v1",
  MODEL_GATEWAY_API_KEY: "test-key",
  MODEL_GATEWAY_DEFAULT_MODEL: "test-model",
  MODEL_GATEWAY_TIMEOUT_MS: 30000,
  ASK_LOCAL_SQL_ENABLED: true,
  CAUSE_AGENT_API_KEY: "k".repeat(64),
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

import { GET as getManifest } from "@/app/api/v1/agent/manifest/route";
import { POST as postPrepare } from "@/app/api/v1/agent/prepare/route";
import { POST as postTool } from "@/app/api/v1/agent/tools/[name]/route";
import { ApiError } from "@/lib/server/api-error";
import { requireAgentApiKey } from "@/lib/server/agent-api/auth";
import {
  agentSqlQuery, agentInspectSchema, agentRunOperator, agentContext,
  largeTableOperatorViolation,
} from "@/lib/server/agent-api/service";
import { executeReadOnlyQuery, introspectSchema } from "@/lib/server/connectors/postgres";
import type { SemanticModelDef } from "@/lib/server/semantic/semantic-query";

const queryMock = vi.mocked(executeReadOnlyQuery);
const introspectMock = vi.mocked(introspectSchema);

function requestWith(auth?: string): Request {
  return new Request("http://localhost/api/v1/agent/query", {
    headers: auth === undefined ? {} : { authorization: auth },
  });
}

beforeEach(() => {
  envMock.ASK_LOCAL_SQL_ENABLED = true;
  envMock.CAUSE_AGENT_API_KEY = "k".repeat(64);
  queryMock.mockClear();
  introspectMock.mockResolvedValue([]);
});

describe("requireAgentApiKey", () => {
  it("正确 Bearer 令牌放行", () => {
    expect(() => requireAgentApiKey(requestWith(`Bearer ${"k".repeat(64)}`))).not.toThrow();
  });

  it("缺失 / 错误 / 长度不符一律 401", () => {
    for (const auth of [undefined, "Basic abc", `Bearer ${"x".repeat(64)}`, `Bearer ${"k".repeat(63)}`]) {
      try {
        requireAgentApiKey(requestWith(auth));
        expect.unreachable("应当拒绝");
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(401);
      }
    }
  });

  it("未配置 CAUSE_AGENT_API_KEY 时整组停用（503，fail-closed）", () => {
    envMock.CAUSE_AGENT_API_KEY = undefined as unknown as string;
    try {
      requireAgentApiKey(requestWith(`Bearer ${"k".repeat(64)}`));
      expect.unreachable("应当拒绝");
    } catch (error) {
      expect((error as ApiError).status).toBe(503);
      expect((error as ApiError).code).toBe("AGENT_API_DISABLED");
    }
  });
});

describe("agentSqlQuery 护栏（与老链路同口径）", () => {
  it("Adjust 落地表拒绝且不执行 SQL", async () => {
    const result = await agentSqlQuery("SELECT SUM(clicks) FROM data.adjust_daily_metrics");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("excluded_table");
      expect(result.error).toContain("不在问答查询范围内");
    }
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("大表缺少日期过滤 / 聚合 / LIMIT 拒绝", async () => {
    const noDate = await agentSqlQuery("SELECT search_term, SUM(clicks) FROM google_ads_daily_searchkey_metrics GROUP BY 1 LIMIT 10");
    expect(noDate.ok).toBe(false);
    if (!noDate.ok) expect(noDate.reason).toBe("large_table");
    const noLimit = await agentSqlQuery("SELECT search_term, SUM(clicks) FROM google_ads_daily_searchkey_metrics WHERE stat_date >= '2026-12-15' GROUP BY 1");
    expect(noLimit.ok).toBe(false);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("合规大表 SQL 放行并返回结构化结果", async () => {
    const result = await agentSqlQuery(
      "SELECT search_term, SUM(clicks) AS clicks, SUM(conversions) AS conv FROM google_ads_daily_searchkey_metrics WHERE stat_date BETWEEN '2026-12-15' AND '2026-12-21' AND campaign_id = 24456763176 GROUP BY 1 ORDER BY conv DESC LIMIT 50",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.columns).toEqual(["n"]);
      expect(result.rowCount).toBe(1);
    }
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it("受限模式仅白名单表放行", async () => {
    envMock.ASK_LOCAL_SQL_ENABLED = false;
    introspectMock.mockResolvedValue([
      { table: "google_ads_daily_metrics", columns: [] },
      { table: "channel_daily_metrics", columns: [] },
    ] as never);
    const denied = await agentSqlQuery("SELECT SUM(spend) FROM channel_daily_metrics");
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.reason).toBe("restricted_mode");
    const allowed = await agentSqlQuery("SELECT SUM(cost) FROM google_ads_daily_metrics WHERE stat_date >= '2026-12-15'");
    expect(allowed.ok).toBe(true);
  });
});

describe("agentInspectSchema", () => {
  it("概览隐藏 Adjust 表；受限模式仅白名单可见", async () => {
    introspectMock.mockResolvedValue([
      { table: "adjust_daily_metrics", columns: [{ name: "clicks", dataType: "bigint" }] },
      { table: "google_ads_daily_searchkey_metrics", columns: [{ name: "search_term", dataType: "text" }] },
      { table: "channel_daily_metrics", columns: [{ name: "spend", dataType: "numeric" }] },
    ] as never);
    const all = await agentInspectSchema();
    expect(all.ok).toBe(true);
    if (all.ok && "overview" in all) {
      expect(all.overview.map((t) => t.table)).toEqual(["google_ads_daily_searchkey_metrics", "channel_daily_metrics"]);
    }
    envMock.ASK_LOCAL_SQL_ENABLED = false;
    const restricted = await agentInspectSchema();
    expect(restricted.ok).toBe(true);
    if (restricted.ok && "overview" in restricted) {
      expect(restricted.overview.map((t) => t.table)).toEqual(["google_ads_daily_searchkey_metrics"]);
    }
  });

  it("不可查询的表返回错误与可见清单", async () => {
    introspectMock.mockResolvedValue([{ table: "google_ads_daily_metrics", columns: [] }] as never);
    const result = await agentInspectSchema("adjust_daily_metrics");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("不可查询");
      expect(result.available).toEqual(["google_ads_daily_metrics"]);
    }
  });
});

describe("agentRunOperator", () => {
  it("大表算子护栏：aggregate 未传 from/to 拒绝（纯函数口径）", () => {
    const models = [{
      id: "google_ads_searchkey", schema: "data", table: "google_ads_daily_searchkey_metrics", name: "搜索词",
      timeColumn: "stat_date", dimensions: [],
      metrics: [{ id: "clicks", name: "点击", column: "clicks", agg: "sum", description: "" }],
    }] as unknown as SemanticModelDef[];
    expect(largeTableOperatorViolation("aggregate", { metric: "clicks" }, models)).toContain("from 与 to");
    expect(largeTableOperatorViolation("aggregate", { metric: "clicks", from: "2026-12-15", to: "2026-12-21" }, models)).toBeNull();
  });

  it("不存在的算子返回 operator_error（不抛异常）", async () => {
    const result = await agentRunOperator("not_an_operator", {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("operator_error");
      expect(result.error).toContain("算子不存在");
    }
  });
});

describe("google_ads 范围（HTTP Agent API）", () => {
  const other = [{ table: "google_ads_daily_metrics", columns: [] }, { table: "channel_daily_metrics", columns: [] }] as never;

  it("总开关打开时仍只放行七张表，配置表与引号写法均拒绝", async () => {
    introspectMock.mockResolvedValue(other);
    for (const sql of [
      "SELECT SUM(spend) FROM channel_daily_metrics",
      "SELECT 1 FROM google_ads_daily_metrics, channel_daily_metrics",
      'SELECT 1 FROM google_ads_daily_metrics, "cause"."data_sources"',
      "SELECT 1 FROM google_ads_daily_metrics, cause/**/.data_sources",
      "SELECT 1 FROM google_ads_daily_metrics, pg_stat_activity",
      "SELECT 'google_ads_daily_metrics'",
    ]) {
      const result = await agentSqlQuery(sql, "google_ads");
      expect(result.ok, sql).toBe(false);
      if (!result.ok) expect(result.reason).toBe("restricted_mode");
    }
    expect(queryMock).not.toHaveBeenCalled();
    const allowed = await agentSqlQuery(
      "SELECT SUM(cost) FROM data.google_ads_daily_metrics WHERE campaign_name <> 'channel_daily_metrics'", "google_ads",
    );
    expect(allowed.ok).toBe(true);
  });

  it("表结构与算子不暴露其他业务表", async () => {
    introspectMock.mockResolvedValue(other);
    const schema = await agentInspectSchema(undefined, "google_ads");
    if (schema.ok && "overview" in schema) expect(schema.overview.map((t) => t.table)).toEqual(["google_ads_daily_metrics"]);
    else expect.unreachable("应返回概览");
    const operator = await agentRunOperator("aggregate", { metric: "gmv", groupBy: "region" }, "google_ads");
    expect(operator.ok).toBe(false);
  });

  it("上下文不含演示表与 API 数据源说明", async () => {
    const { tablesHint, operatorDescription, syncedTables } = await agentContext();
    expect(syncedTables).toHaveLength(7);
    expect(`${tablesHint}${operatorDescription}`).not.toMatch(/daily_metrics（经营|orders|gmv|channel_|query_api_source|ASK_LOCAL_SQL/);
  });
});

describe("agentContext", () => {
  it("返回数据字典 / 算子目录 / 通路开关 / 业务时间", async () => {
    const context = await agentContext();
    expect(typeof context.tablesHint).toBe("string");
    expect(context.operatorDescription).toContain("aggregate");
    expect(context.sqlEnabled).toBe(true);
    expect(context.syncedTables).toContain("google_ads_daily_metrics");
    expect(context.syncedTables).not.toContain("adjust_daily_metrics");
    expect(context.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(context.currentTime).toContain("(UTC+8)");
  });
});
describe("DSH 通用插件接口（manifest / prepare / tools）", () => {
  const post = (body: unknown, token = "k".repeat(64)) => new Request("http://localhost/api/v1/agent", {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const runTool = async (name: string, args: unknown) => {
    const response = await postTool(post(args), { params: Promise.resolve({ name }) });
    return { status: response.status, body: await response.json() };
  };

  it("三个接口都要求服务令牌", async () => {
    const responses = await Promise.all([
      getManifest(requestWith()), postPrepare(post({}, "bad")),
      postTool(post({ sql: "SELECT 1" }, "bad"), { params: Promise.resolve({ name: "cause_sql_query" }) }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([401, 401, 401]);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("清单满足插件的约定：名称前缀、只读、描述长度、参数 schema", async () => {
    const { data } = await (await getManifest(requestWith(`Bearer ${"k".repeat(64)}`))).json();
    expect(data).toMatchObject({ protocol: 1, skill: { name: "cause-ask" }, command: { name: "ask" } });
    expect(data.skill.description.length).toBeLessThanOrEqual(500);
    expect(data.tools.map((t: { name: string }) => t.name)).toEqual([
      "cause_data_catalog", "cause_inspect_schema", "cause_sql_query", "cause_run_operator",
    ]);
    for (const t of data.tools) {
      expect(t).toMatchObject({ readOnly: true, inputSchema: { type: "object" } });
      expect(t.description).not.toBe("");
    }
    expect(data.tools[2].inputSchema.required).toEqual(["sql"]);
    expect(data.tools[3].inputSchema.properties.operatorId.enum).toEqual(["aggregate", "timeseries", "anomaly", "filter"]);
  });

  it("任务规则含用户原话、数据字典与展示要求；语义触发时以对话原话为准", async () => {
    const instructions = async (body: object) => (await (await postPrepare(post(body))).json()).data.instructions as string;
    const text = await instructions({ question: "最近七天转化" });
    const context = await agentContext();
    for (const part of ["用户问题（原话）：最近七天转化", "只有下面 7 张", context.tablesHint, context.businessDate, "generate_chart", "show_table"]) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/cause_(show_table|generate_chart)/);
    expect(await instructions({})).toContain("以触发本次分析的用户消息原话为准");
  });

  it("取数工具返回文本与结果表；60 行以上与空结果不展示表", async () => {
    const sql = "SELECT SUM(cost) AS n FROM data.google_ads_daily_metrics";
    const { body } = await runTool("cause_sql_query", { sql, title: "花费" });
    expect(body.data.text).toContain("| n |");
    expect(body.data.output).toEqual({ kind: "table", origin: "query", title: "花费", columns: ["n"], rows: [{ n: 1 }], note: "1ms" });
    for (const count of [0, 61]) {
      const rows = Array.from({ length: count }, (_, n) => ({ n }));
      queryMock.mockResolvedValueOnce({ columns: ["n"], rows, rowCount: count, elapsedMs: 1, truncated: false } as never);
      const result = await runTool("cause_sql_query", { sql });
      expect(result.body.data.text).toContain(`${count} 行`);
      expect(result.body.data.output).toBeUndefined();
    }
  });

  it("护栏同样生效：范围外的表被拒绝并说明原因，不执行 SQL", async () => {
    const { status, body } = await runTool("cause_sql_query", { sql: "SELECT 1 FROM data.adjust_daily_metrics" });
    expect(status).toBe(200);
    expect(body.data.text).toContain("查询被拒绝或失败");
    expect(body.data.output).toBeUndefined();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("参数错误 400 并指出字段，未知工具 404", async () => {
    const invalid = await runTool("cause_sql_query", {});
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.message).toContain("sql");
    expect((await runTool("cause_run_operator", { operatorId: "drop", input: {} })).status).toBe(400);
    expect((await runTool("nope", {})).status).toBe(404);
  });
});
