/**
 * /ask 问答链路不查询 Adjust 数据的回归测试
 *
 * 覆盖 supervisor 下属 Agent 可触达 Adjust 的全部通路：
 * 1. query_api_source：Adjust 官方域名源默认链路与直查模式均不装配（拒绝且不发上游）；
 * 2. run_operator：算子目录与执行范围剔除 Adjust 语义模型（指标/模型不可寻址）；
 * 3. excludeAdjustModels：按落地表名或血缘数据源剔除（纯函数）。
 * sql_query / inspect_schema 的拦截见 sql-query-guard.test.ts。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SemanticModelDef } from "@/lib/server/semantic/semantic-query";

vi.mock("@/lib/env", () => ({ env: {
  DATABASE_URL: "postgresql://localhost/test?schema=cause",
  ASK_LOCAL_SQL_ENABLED: true,
  ADJUST_QUERY_CACHE_ENABLED: false,
} }));
vi.mock("@/lib/db", () => ({ prisma: {
  apiQueryCache: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
  dataSource: { findUnique: vi.fn(), findMany: vi.fn() },
} }));
vi.mock("@/lib/server/connectors/postgres", () => ({
  executeReadOnlyQuery: vi.fn(async () => ({ columns: [], rows: [], rowCount: 0, elapsedMs: 1, truncated: false })),
  introspectSchema: vi.fn(async () => []),
}));
vi.mock("@/lib/server/semantic/model-store", async () => {
  const { DEMO_SEMANTIC_MODELS } = await vi.importActual<typeof import("@/lib/server/semantic/semantic-query")>("@/lib/server/semantic/semantic-query");
  return { listAllSemanticModels: vi.fn(async () => [...DEMO_SEMANTIC_MODELS, ADJUST_MODEL]) };
});
vi.mock("@/lib/server/connectors/datasources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/connectors/datasources")>();
  return { ...actual, listDataSources: vi.fn(async () => [adjustSource]) };
});

import {
  createApiSourceTool, createRunOperatorTool, excludeAdjustModels, externalSourcesSummary,
  runtimeRunOperatorToolDescription,
} from "@/lib/server/agents/tools";
import { createRunContext } from "@/lib/server/agents/events";
import { executeReadOnlyQuery } from "@/lib/server/connectors/postgres";
import type { ApiSourceConfig } from "@/lib/server/connectors/api";

const adjustConfig: ApiSourceConfig = {
  endpoint: "https://automate.adjust.com/reports-service",
  protocol: "rest",
  authType: "bearer",
  authToken: "test-token",
};
const adjustSource = { id: "adjust-test", name: "Adjust 报告服务", type: "api" as const, builtin: false, status: "active", apiConfig: adjustConfig };
const otherRestSource = { id: "other-test", name: "其他 REST", type: "api" as const, builtin: false, apiConfig: { ...adjustConfig, endpoint: "https://api.example.com/v1" } };

/** 与同步脚本挂载的 Adjust 语义模型同构（落地表 + 血缘数据源） */
const ADJUST_MODEL: SemanticModelDef = {
  id: "semantic_model_adjust_daily",
  name: "Adjust 投放日指标",
  schema: "data",
  table: "adjust_daily_metrics",
  timeColumn: "stat_date",
  description: "",
  dataSourceId: "adjust-test",
  metrics: [{ id: "installs", name: "安装量", column: "installs", agg: "sum", description: "" }],
  dimensions: [
    { id: "network", name: "渠道", column: "network", description: "" },
    { id: "stat_date", name: "日期", column: "stat_date", description: "" },
  ],
};

function makeCtx() {
  return createRunContext({ questionId: "q", question: "查 Adjust 安装量", sink: () => undefined });
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("禁止未模拟的网络请求")));
  vi.mocked(executeReadOnlyQuery).mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("query_api_source 不装配 Adjust 源", () => {
  it.each([false, true])("direct=%s：Adjust 源 sourceId 查找不到即拒绝，不触发上游", async (direct) => {
    const query = createApiSourceTool(makeCtx(), [adjustSource], { direct });
    const parsed = JSON.parse(String(await query.invoke({
      sourceId: adjustSource.id, method: "GET", path: "csv_report",
      params: { dimensions: "day", metrics: "installs", date_period: "-7d:-1d" },
    })));
    expect(parsed.error).toContain("不存在");
    expect(parsed.outcome).toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("非 Adjust REST 源不受影响，GET + params 正常放行", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("campaign_network,clicks\nCompetitor_A,10\n", { status: 200, headers: { "content-type": "text/csv" } }));
    const query = createApiSourceTool(makeCtx(), [otherRestSource]);
    const parsed = JSON.parse(String(await query.invoke({ sourceId: otherRestSource.id, method: "GET", path: "csv_report" })));
    expect(parsed.status).toBe(200);
    expect(parsed.rows).toEqual([{ campaign_network: "Competitor_A", clicks: 10 }]);
  });

  it("源清单不再输出 Adjust 专属标注与指引", () => {
    const summary = externalSourcesSummary([otherRestSource]);
    expect(summary).not.toMatch(/adjust/i);
  });
});

describe("run_operator 剔除 Adjust 语义模型", () => {
  it("工具描述（算子目录）不含 Adjust 模型与指标", async () => {
    const description = await runtimeRunOperatorToolDescription();
    expect(description).not.toContain("Adjust 投放日指标");
    expect(description).not.toContain("adjust_daily_metrics");
  });

  it("Adjust 指标与模型不可寻址：算子报错且不执行 SQL", async () => {
    const tool = createRunOperatorTool(makeCtx());
    const byMetric = JSON.parse(String(await tool.invoke({ operatorId: "aggregate", input: { metric: "installs", groupBy: "network" } })));
    expect(byMetric.error).toBeTruthy();
    const byModel = JSON.parse(String(await tool.invoke({ operatorId: "filter", input: { model: ADJUST_MODEL.id } })));
    expect(byModel.error).toBeTruthy();
    expect(executeReadOnlyQuery).not.toHaveBeenCalled();
  });
});

describe("excludeAdjustModels 纯函数", () => {
  const other: SemanticModelDef = { ...ADJUST_MODEL, id: "m_other", name: "其他", table: "other_daily", dataSourceId: null };

  it("按落地表名剔除（无血缘数据源时同样生效）", () => {
    const appModel = { ...ADJUST_MODEL, id: "m_app", table: "adjust_daily_app_metrics", dataSourceId: null };
    expect(excludeAdjustModels([{ ...ADJUST_MODEL, dataSourceId: null }, appModel, other], [])).toEqual([other]);
  });

  it("按血缘关联的 Adjust 数据源剔除（表名不同也剔除）", () => {
    const linked = { ...ADJUST_MODEL, id: "m_linked", table: "adjust_custom" };
    expect(excludeAdjustModels([linked, other], [adjustSource])).toEqual([other]);
    expect(excludeAdjustModels([{ ...linked, dataSourceId: otherRestSource.id }], [adjustSource, otherRestSource])).toHaveLength(1);
  });
});
