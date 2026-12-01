import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 算子测试：隔离 DB 与环境变量依赖（与 semantic-models.test.ts 同模式）
const envMock = vi.hoisted(() => ({
  DATABASE_URL: "postgresql://localhost:5432/test?schema=cause",
  MODEL_GATEWAY_BASE_URL: "https://gateway.test/v1",
  MODEL_GATEWAY_API_KEY: "test-key",
  MODEL_GATEWAY_DEFAULT_MODEL: "test-model",
  MODEL_GATEWAY_TIMEOUT_MS: 30000,
  ADJUST_QUERY_CACHE_ENABLED: true,
  ASK_LOCAL_SQL_ENABLED: true,
}));
vi.mock("@/lib/env", () => ({ env: envMock }));
vi.mock("@/lib/server/connectors/postgres", () => ({
  executeReadOnlyQuery: vi.fn(),
}));
// 算子层运行时语义模型：隔离 DB，固定返回内置演示模型（runtimeSemanticModels 走 model-store）
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/server/semantic/model-store", async () => {
  const { DEMO_SEMANTIC_MODELS } = await import("@/lib/server/semantic/semantic-query");
  return { listAllSemanticModels: vi.fn(async () => DEMO_SEMANTIC_MODELS) };
});
// 统一取数分流层：API 源经 listDataSources 定位、cachedRestRequest 直查（逐案 mock）
vi.mock("@/lib/server/connectors/datasources", () => ({
  listDataSources: vi.fn(async () => []),
}));
vi.mock("@/lib/server/connectors/api-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/connectors/api-cache")>();
  return { ...actual, cachedRestRequest: vi.fn() };
});
// 分解落库：保留纯函数真实实现，仅 mock 写库入口（逐案断言触发/不触发）
vi.mock("@/lib/server/integrations/api-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/integrations/api-ingest")>();
  return { ...actual, persistApiRowsToDataTable: vi.fn(async () => 0) };
});

import {
  operatorMetricCatalog, operatorDimensionsForModel, aggExprOf, resolveMetricEntry,
  buildAggregateSql, buildTimeSeriesSql, buildAnomalySql,
  buildFilterSql, buildTransformSql, buildJoinSql,
  aggregateRowsInMemory, EXPANDED_MAX_BODY_BYTES,
  type OperatorDimensionEntry,
} from "@/lib/server/operators/data-operators";
import { runOperator, listOperators } from "@/lib/server/operators/registry";
import { executeReadOnlyQuery } from "@/lib/server/connectors/postgres";
import { listDataSources } from "@/lib/server/connectors/datasources";
import { cachedRestRequest } from "@/lib/server/connectors/api-cache";
import { persistApiRowsToDataTable } from "@/lib/server/integrations/api-ingest";
import { listAllSemanticModels } from "@/lib/server/semantic/model-store";
import { DEMO_SEMANTIC_MODELS, type SemanticModelDef } from "@/lib/server/semantic/semantic-query";

const queryMock = vi.mocked(executeReadOnlyQuery);
const listDataSourcesMock = vi.mocked(listDataSources);
const cachedRestRequestMock = vi.mocked(cachedRestRequest);
const listAllModelsMock = vi.mocked(listAllSemanticModels);
const persistMock = vi.mocked(persistApiRowsToDataTable);

beforeEach(() => {
  queryMock.mockReset();
});

// ─── 指标/维度目录（语义层驱动） ─────────────────────────────────────────────

describe("算子指标目录（语义层驱动）", () => {
  it("覆盖五个内置语义模型的核心指标", () => {
    const ids = operatorMetricCatalog().map((m) => m.id);
    for (const expected of ["gmv", "spend", "impressions", "fd_users", "rd_amount", "total_spend", "order_amount", "avg_price"]) {
      expect(ids).toContain(expected);
    }
  });

  it("跨模型同名指标不再遮蔽：各自以表名限定生成全局唯一 key，平等可独立寻址", () => {
    const catalog = operatorMetricCatalog();
    const downloads = catalog.filter((m) => m.id === "downloads");
    // 内置 channel_daily_metrics 与 channel_campaigns 均有 downloads，两者都保留、互不遮蔽
    expect(downloads).toHaveLength(2);
    expect(downloads.map((m) => m.key).sort()).toEqual([
      "channel_campaigns.downloads",
      "channel_daily_metrics.downloads",
    ]);
    // key 全局唯一
    const allKeys = catalog.map((m) => m.key);
    expect(new Set(allKeys).size).toBe(allKeys.length);
    // 裸 id 全局唯一时 key 即等于 id（spend 仅在 channel_daily_metrics）
    expect(catalog.find((m) => m.id === "spend")?.key).toBe("spend");
  });

  it("resolveMetricEntry：限定 id 精确命中、唯一裸 id 命中、同名裸 id 报多源歧义", () => {
    // 唯一裸 id 直接命中
    expect(resolveMetricEntry("spend", DEMO_SEMANTIC_MODELS).entry?.table).toBe("data.channel_daily_metrics");
    // 表名限定 id 精确命中对应来源（两个 downloads 各自可寻址）
    expect(resolveMetricEntry("channel_daily_metrics.downloads", DEMO_SEMANTIC_MODELS).entry?.modelId)
      .toBe("semantic_model_channel_daily");
    expect(resolveMetricEntry("channel_campaigns.downloads", DEMO_SEMANTIC_MODELS).entry?.modelId)
      .toBe("semantic_model_channel_campaigns");
    // 同名裸 id 命中多源 → 明确歧义错误，列出各限定 id（不静默偏向任一源）
    const ambiguous = resolveMetricEntry("downloads", DEMO_SEMANTIC_MODELS);
    expect(ambiguous.entry).toBeUndefined();
    expect(ambiguous.error).toContain("存在于多个数据源");
    expect(ambiguous.error).toContain("channel_daily_metrics.downloads");
    expect(ambiguous.error).toContain("channel_campaigns.downloads");
    // 完全无命中
    expect(resolveMetricEntry("nope", DEMO_SEMANTIC_MODELS).error).toBe("未知指标: nope");
  });

  it("需配合过滤的指标（refund_rate）被排除", () => {
    const ids = operatorMetricCatalog().map((m) => m.id);
    expect(ids).not.toContain("refund_rate");
  });

  it("无日期时间列的模型指标标记 supportsTime=false", () => {
    const catalog = operatorMetricCatalog();
    expect(catalog.find((m) => m.id === "spend")?.supportsTime).toBe(true);
    expect(catalog.find((m) => m.id === "avg_price")?.supportsTime).toBe(false);
  });

  it("维度目录排除时间列", () => {
    const dims = operatorDimensionsForModel("semantic_model_channel_daily").map((d) => d.id);
    expect(dims).toEqual(["ad_channel", "platform", "region"]);
    expect(dims).not.toContain("stat_date");
  });

  it("聚合表达式按聚合方式生成", () => {
    expect(aggExprOf("sum", "spend")).toBe('SUM("spend")');
    expect(aggExprOf("avg", "conversion_rate")).toBe('AVG("conversion_rate")');
    expect(aggExprOf("count", "id")).toBe("COUNT(*)");
  });
});

// ─── SQL 构建：子句顺序与指标定位 ─────────────────────────────────────────────

/** 断言各子句在 SQL 中的出现顺序（固定模板顺序防线） */
function assertClauseOrder(sql: string, clauses: string[]) {
  let last = -1;
  for (const clause of clauses) {
    const idx = sql.indexOf(clause);
    expect(idx, `子句 ${clause} 应存在`).toBeGreaterThan(-1);
    expect(idx, `子句 ${clause} 顺序应在前者之后`).toBeGreaterThan(last);
    last = idx;
  }
}

const spendEntry = () => {
  const entry = operatorMetricCatalog().find((m) => m.id === "spend");
  if (!entry) throw new Error("spend 指标缺失");
  return entry;
};

/**
 * 自定义物理映射的语义模型（schema/table/column/timeColumn 均与内置不同），
 * 用于验证 transform/join 的物理表名与列名由语义层解析、而非硬编码内置名。
 */
const CUSTOM_CHANNEL_DAILY: SemanticModelDef = {
  id: "semantic_model_channel_daily",
  name: "投放渠道日指标",
  schema: "analytics",
  table: "channel_facts",
  timeColumn: "event_date",
  description: "",
  metrics: [
    { id: "spend", name: "花费", column: "ad_spend", agg: "sum", description: "" },
    { id: "impressions", name: "展示", column: "imps", agg: "sum", description: "" },
    { id: "clicks", name: "点击", column: "clk", agg: "sum", description: "" },
    { id: "downloads", name: "下载", column: "dl", agg: "sum", description: "" },
    { id: "registrations", name: "注册", column: "regs", agg: "sum", description: "" },
    { id: "fd_users", name: "FD用户", column: "fd_u", agg: "sum", description: "" },
    { id: "rd_users", name: "RD用户", column: "rd_u", agg: "sum", description: "" },
    { id: "fd_amount", name: "FD金额", column: "fd_amt", agg: "sum", description: "" },
    { id: "rd_amount", name: "RD金额", column: "rd_amt", agg: "sum", description: "" },
  ],
  dimensions: [
    { id: "ad_channel", name: "渠道", column: "channel_name", description: "" },
    { id: "platform", name: "承接端", column: "plat", description: "" },
  ],
};

const CUSTOM_CHANNEL_CAMPAIGN: SemanticModelDef = {
  id: "semantic_model_channel_campaigns",
  name: "投放计划",
  schema: "analytics",
  table: "campaign_facts",
  timeColumn: "start_date",
  description: "",
  metrics: [
    { id: "total_spend", name: "累计花费", column: "cum_spend", agg: "sum", description: "" },
    { id: "downloads", name: "累计下载", column: "dl", agg: "sum", description: "" },
    { id: "fd_users", name: "累计FD", column: "fd_u", agg: "sum", description: "" },
    { id: "rd_users", name: "累计RD", column: "rd_u", agg: "sum", description: "" },
  ],
  dimensions: [
    { id: "ad_channel", name: "渠道", column: "channel_name", description: "" },
    { id: "platform", name: "承接端", column: "plat", description: "" },
  ],
};

describe("算子 SQL 构建", () => {
  it("aggregate：子句顺序固定且指标定位到所属模型表", () => {
    const entry = spendEntry();
    const dim = operatorDimensionsForModel(entry.modelId)[0];
    if (!dim) throw new Error("维度缺失");
    const sql = buildAggregateSql(entry, dim, { metric: "spend", groupBy: dim.id, from: "2026-01-01", to: "2026-08-31" });
    assertClauseOrder(sql, ["SELECT", "FROM data.channel_daily_metrics", "WHERE", "GROUP BY", "ORDER BY", "LIMIT"]);
    expect(sql).toContain('SUM("spend")');
    expect(sql).toContain(`"stat_date" >= '2026-01-01'`);
    expect(sql).toContain(`"stat_date" <= '2026-08-31'`);
  });

  it("aggregate：维度值过滤做单引号转义", () => {
    const entry = spendEntry();
    const dim: OperatorDimensionEntry = { id: "ad_channel", name: "投放渠道", column: "ad_channel", description: "" };
    const sql = buildAggregateSql(entry, dim, { metric: "spend", groupBy: "ad_channel", dimensionValue: "O'Brien" });
    expect(sql).toContain(`"ad_channel" = 'O''Brien'`);
  });

  it("timeseries：按月聚合并计算同比环比（月粒度 LAG(12)）", () => {
    const sql = buildTimeSeriesSql(spendEntry(), { metric: "spend", granularity: "month" });
    expect(sql).toContain("date_trunc('month', \"stat_date\")");
    expect(sql).toContain("LAG(value, 1)");
    expect(sql).toContain("LAG(value, 12)");
    assertClauseOrder(sql, ["WITH series AS", "FROM data.channel_daily_metrics", "SELECT to_char"]);
  });

  it("timeseries：周粒度同比滞后为 52", () => {
    const sql = buildTimeSeriesSql(spendEntry(), { metric: "spend", granularity: "week" });
    expect(sql).toContain("LAG(value, 52)");
  });

  it("anomaly：滚动窗口 Z-Score 与自定义阈值", () => {
    const sql = buildAnomalySql(spendEntry(), { metric: "spend", threshold: 3 });
    expect(sql).toContain("ROWS BETWEEN 28 PRECEDING AND CURRENT ROW");
    expect(sql).toContain("> 3 THEN");
    expect(sql).toContain("NULLS LAST");
  });

  it("filter：按模型全维度分组并注入维度值过滤", () => {
    const model = DEMO_SEMANTIC_MODELS.find((m) => m.id === "semantic_model_channel_daily");
    if (!model) throw new Error("模型缺失");
    const dims = operatorDimensionsForModel(model.id);
    const metricExprs = [{ id: "spend", expr: 'SUM("spend")' }];
    const sql = buildFilterSql(model, dims, metricExprs, { ad_channel: "Meta" }, { from: "2026-06-01" });
    assertClauseOrder(sql, ["SELECT", "FROM data.channel_daily_metrics", "WHERE", "GROUP BY", "ORDER BY", "LIMIT"]);
    expect(sql).toContain(`"ad_channel" = 'Meta'`);
    expect(sql).toContain('GROUP BY "ad_channel", "platform", "region"');
  });

  it("transform：输出归因派生指标（CPI/CPM/CTR/FD 率/RD 率/ROI）", () => {
    const sql = buildTransformSql({});
    expect(sql).toContain("AS cpi");
    expect(sql).toContain("AS cpm");
    expect(sql).toContain("AS ctr_pct");
    expect(sql).toContain("AS fd_rate_pct");
    expect(sql).toContain("AS rd_rate_pct");
    expect(sql).toContain("AS roi");
    expect(sql).toContain("SUM(fd_amount) + SUM(rd_amount)");
    assertClauseOrder(sql, ["SELECT", "FROM data.channel_daily_metrics", "GROUP BY", "ORDER BY"]);
  });

  it("join：日汇总与投放计划按渠道×承接端关联", () => {
    const sql = buildJoinSql({ from: "2026-01-01" });
    expect(sql).toContain("FROM data.channel_daily_metrics");
    expect(sql).toContain("FROM data.channel_campaigns");
    expect(sql).toContain("JOIN c ON c.ad_channel = d.ad_channel AND c.platform = d.platform");
    expect(sql).toContain(`"stat_date" >= '2026-01-01'`);
  });

  it("transform：物理表名/列名由语义模型解析（自定义映射 → SQL 跟随，非硬编码）", () => {
    const sql = buildTransformSql({ from: "2026-01-01" }, [CUSTOM_CHANNEL_DAILY]);
    expect(sql).toContain("FROM analytics.channel_facts");          // schema.table 随模型
    expect(sql).toContain("date_trunc('month', event_date)");        // 时间列随模型
    expect(sql).toContain("SUM(ad_spend)");                          // spend → ad_spend
    expect(sql).toContain("SUM(fd_amt) + SUM(rd_amt)");              // fd_amount/rd_amount → fd_amt/rd_amt
    expect(sql).toContain(`"event_date" >= '2026-01-01'`);
    expect(sql).not.toContain("data.channel_daily_metrics");         // 不再硬编码内置物理名
  });

  it("join：两侧物理表名/列名由语义模型解析（自定义映射 → SQL 跟随，非硬编码）", () => {
    const sql = buildJoinSql({}, [CUSTOM_CHANNEL_DAILY, CUSTOM_CHANNEL_CAMPAIGN]);
    expect(sql).toContain("FROM analytics.channel_facts");
    expect(sql).toContain("FROM analytics.campaign_facts");
    expect(sql).toContain("SELECT channel_name AS ad_channel, plat AS platform"); // 维度列解析 + 稳定别名
    expect(sql).toContain("SUM(cum_spend)");                          // total_spend → cum_spend
    // 外层 JOIN 仍按稳定别名 ad_channel/platform 关联（与物理列名解耦）
    expect(sql).toContain("JOIN c ON c.ad_channel = d.ad_channel AND c.platform = d.platform");
    expect(sql).not.toContain("data.channel_campaigns");
  });
});

// ─── registry runOperator：校验失败路径（不触达 DB） ─────────────────────────

describe("runOperator 参数校验与执行", () => {
  it("未知算子返回错误且不执行", async () => {
    const result = await runOperator("nope", {});
    expect(result.ok).toBe(false);
    expect(result.error).toContain("算子不存在");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("指标不在目录内被运行时拦截（Schema 已放宽为字符串以支持自定义模型）", async () => {
    const result = await runOperator("aggregate", { metric: "gmv_v2", groupBy: "region" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("未知指标: gmv_v2");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("同名指标用裸 id 调用算子时报多源歧义（不静默偏向任一源）", async () => {
    const result = await runOperator("aggregate", { metric: "downloads", groupBy: "ad_channel" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("存在于多个数据源");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("groupBy 不属于指标所属模型时返回明确错误", async () => {
    const result = await runOperator("aggregate", { metric: "spend", groupBy: "category" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("无维度 category");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("无日期时间列的指标不允许时序分析", async () => {
    const result = await runOperator("timeseries", { metric: "avg_price" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("无日期时间列，不支持时序分析");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("合法输入透传执行并包装结果", async () => {
    queryMock.mockResolvedValue({
      columns: ["ad_channel", "spend"],
      rows: [{ ad_channel: "Meta", spend: 123.45 }],
      rowCount: 1,
      elapsedMs: 5,
      truncated: false,
    } as never);
    const result = await runOperator("aggregate", { metric: "spend", groupBy: "ad_channel" });
    expect(result.ok).toBe(true);
    expect(result.rowCount).toBe(1);
    expect(result.sql).toContain("FROM data.channel_daily_metrics");
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it("注册表包含六个数据算子（全 SQL 引擎，API 源经统一取数分流层自动路由）与六个研究算子", () => {
    const operators = listOperators();
    expect(operators.filter((o) => o.category === "data")).toHaveLength(6);
    expect(operators.filter((o) => o.category === "research")).toHaveLength(6);
    for (const op of operators.filter((o) => o.category === "data")) {
      expect(op.engine).toBe("sql");
    }
  });
});

// ─── 统一取数分流层：API 源自动本地缓存+API 直查，PG 源本地 SQL（20260904 架构重构） ──

/** 通用 partner API 源语义模型（非 Adjust 域名、非白名单表；含 dataSourceId + apiSlug 标注，
 * 验证通用 API 分流层：slug 映射/扩维落库/缓存/回退；Adjust 已切本地落地表，见文末专属 describe） */
const PARTNER_MODEL: SemanticModelDef = {
  id: "semantic_model_partner_daily",
  name: "Partner 投放日指标",
  schema: "data",
  table: "partner_daily_metrics",
  timeColumn: "stat_date",
  description: "",
  dataSourceId: "data_source_partner",
  metrics: [
    { id: "installs", name: "安装量", column: "installs", agg: "sum", description: "" },
    { id: "register_cnt", name: "注册数", column: "register_cnt", agg: "sum", apiSlug: "register_events", description: "" },
    { id: "first_deposit_cnt", name: "首存数", column: "first_deposit_cnt", agg: "sum", apiSlug: "firstdeposit_events", description: "" },
  ],
  dimensions: [
    { id: "network", name: "投放渠道", column: "network", description: "" },
    { id: "country_code", name: "国家码", column: "country_code", description: "" },
    { id: "stat_date", name: "日期", column: "stat_date", apiSlug: "day", description: "" },
  ],
};

const PARTNER_SOURCE = {
  id: "data_source_partner",
  name: "Partner 报告服务",
  type: "api",
  apiConfig: { endpoint: "https://api.partner.example.com/reports", protocol: "rest", authType: "bearer", authToken: "token" },
  builtin: false,
  status: "active",
} as never;

describe("统一取数分流层（API 源自动本地缓存+API 直查，PG 源本地 SQL）", () => {
  beforeEach(() => {
    envMock.ADJUST_QUERY_CACHE_ENABLED = true;
    listAllModelsMock.mockResolvedValue([...DEMO_SEMANTIC_MODELS, PARTNER_MODEL] as never);
    listDataSourcesMock.mockResolvedValue([PARTNER_SOURCE]);
    cachedRestRequestMock.mockReset();
    persistMock.mockClear();
  });

  it("aggregate：API 源指标自动扩维取全维度明细（放宽响应限制）并内存聚合，列名映射回本地 id，不触达本地 SQL", async () => {
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "application/json",
      body: { rows: [{ network: "web", register_events: 42 }, { network: "gadmobe-apk", register_events: 7 }], totals: { register_events: 49 } },
      elapsedMs: 500, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("aggregate", {
      metric: "register_cnt", groupBy: "network", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    const [config, request, options] = cachedRestRequestMock.mock.calls[0]!;
    expect(config.endpoint).toBe("https://api.partner.example.com/reports");
    expect(request.path).toBe("report");                              // JSON 终端（额外获得 totals 校验）
    expect(request.params?.["metrics"]).toBe("register_events");   // 本地 register_cnt → 上游 slug
    // 扩维请求模型全维度（含时间维度 day）：响应满足分解落库粒度条件
    expect(request.params?.["dimensions"]).toBe("network,country_code,day");
    expect(request.params?.["date_period"]).toBe("2026-09-03:2026-09-03");
    expect(options.sourceId).toBe("data_source_partner");
    expect(options.maxBodyBytes).toBe(EXPANDED_MAX_BODY_BYTES);      // 扩维路径放宽 200KB 默认限制
    expect(queryMock).not.toHaveBeenCalled();                       // 未走本地 SQL
    expect(result.columns).toEqual(["network", "register_cnt"]);    // 列名映射回本地 id
    expect(result.rows[0]).toEqual({ network: "web", register_cnt: 42 }); // 内存按 groupBy 聚合，输出形态不变
    // JSON 终端 totals 写入 notes（口径校验用）
    expect(result.notes.join(" ")).toContain("API totals 区间总量");
    expect(result.notes.join(" ")).toContain("内存聚合");
    // 扩维后 miss 真实响应覆盖全维度 → 触发分解落库（仅响应实际返回的指标列）
    expect(persistMock).toHaveBeenCalledTimes(1);
    expect(persistMock.mock.calls[0]![0].id).toBe("semantic_model_partner_daily");
  });

  it("filter：API 源模型经 cachedRestRequest 取全维度明细（含时间维度），slug 自动映射回本地 id（CSV 响应兼容）", async () => {
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "text/csv",
      body: "network,country_code,day,installs,register_events,firstdeposit_events\nweb,us,2026-09-03,100,42,7\n",
      elapsedMs: 400, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("filter", {
      model: "semantic_model_partner_daily", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    const [, request, options] = cachedRestRequestMock.mock.calls[0]!;
    expect(request.path).toBe("report");
    // 请求附带时间维度（day）：按日明细，且满足分解落库的全维度粒度条件
    expect(request.params?.["dimensions"]).toBe("network,country_code,day");
    expect(request.params?.["metrics"]).toBe("installs,register_events,firstdeposit_events");
    expect(options.maxBodyBytes).toBe(EXPANDED_MAX_BODY_BYTES);   // 大区间明细放宽 200KB 默认截断
    expect(queryMock).not.toHaveBeenCalled();
    expect(result.columns).toEqual(["network", "country_code", "stat_date", "installs", "register_cnt", "first_deposit_cnt"]);
    expect(result.rows[0]).toEqual({ network: "web", country_code: "us", stat_date: "2026-09-03", installs: 100, register_cnt: 42, first_deposit_cnt: 7 });
  });

  it("filter：miss 真实响应触发分解落库（传入语义模型与上游 slug 行），行数写入 notes", async () => {
    persistMock.mockResolvedValue(1);
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "text/csv",
      body: "network,country_code,day,installs,register_events,firstdeposit_events\nweb,us,2026-09-03,100,42,7\n",
      elapsedMs: 400, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("filter", {
      model: "semantic_model_partner_daily", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    expect(persistMock).toHaveBeenCalledTimes(1);
    expect(persistMock.mock.calls[0]![0].id).toBe("semantic_model_partner_daily");
    // 落库收到的是上游 slug 原始行（映射由 ingest 模块内部完成）
    expect(persistMock.mock.calls[0]![1][0]).toMatchObject({ day: "2026-09-03", network: "web", register_events: 42 });
    expect(result.notes.join(" ")).toContain("已分解落库 1 行至 data.partner_daily_metrics");
  });

  it("filter：命中查询缓存（fresh）不触发分解落库（数据首次 miss 时已落过）", async () => {
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "text/csv",
      body: "network,country_code,day,installs,register_events,firstdeposit_events\nweb,us,2026-09-03,100,42,7\n",
      elapsedMs: 5, truncated: false, fromCache: true, cacheState: "fresh",
    } as never);
    const result = await runOperator("filter", {
      model: "semantic_model_partner_daily", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("filter：截断响应不落库（数据不完整）", async () => {
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "text/csv",
      body: "network,country_code,day,installs,register_events,firstdeposit_events\nweb,us,2026-09-03,100,42,7\n",
      elapsedMs: 400, truncated: true, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("filter", {
      model: "semantic_model_partner_daily", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    expect(persistMock).not.toHaveBeenCalled();
  });

  // ─── timeseries/anomaly 统一分流（API 源指标不触达本地落库表） ─────────────

  const DAILY_JSON_ROWS = [
    { day: "2026-09-01", installs: 100 },
    { day: "2026-09-02", installs: 150 },
    { day: "2026-09-03", installs: 120 },
  ];

  it("timeseries：API 源指标经 API 取日序列并内存计算环比/同比，不触达本地 SQL、不落库", async () => {
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "application/json",
      body: { rows: DAILY_JSON_ROWS },
      elapsedMs: 300, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("timeseries", {
      metric: "installs", granularity: "day", from: "2026-09-01", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    const [, request] = cachedRestRequestMock.mock.calls[0]!;
    expect(request.path).toBe("report");
    expect(request.params?.["dimensions"]).toBe("day");        // 时间维度自动用上游 slug
    expect(request.params?.["metrics"]).toBe("installs");
    expect(request.params?.["date_period"]).toBe("2026-09-01:2026-09-03");
    expect(queryMock).not.toHaveBeenCalled();                  // 未走本地 partner_daily_metrics
    expect(persistMock).not.toHaveBeenCalled();                // 单维度日序列不触发分解落库
    expect(result.columns).toEqual(["period", "value", "mom_pct", "yoy_pct"]);
    expect(result.rows[0]).toEqual({ period: "2026-09-01", value: 100, mom_pct: null, yoy_pct: null });
    expect(result.rows[1]).toEqual({ period: "2026-09-02", value: 150, mom_pct: 50, yoy_pct: null });
    expect(result.rows[2]).toEqual({ period: "2026-09-03", value: 120, mom_pct: -20, yoy_pct: null });
    expect(result.notes.join(" ")).toContain("API直查取日序列");
  });

  it("anomaly：API 源指标经 API 取日序列并内存 Z-Score 检测，突变日判为异常，不触达本地 SQL", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      day: `2026-09-${String(i + 1).padStart(2, "0")}`, installs: 100,
    }));
    rows[29] = { day: "2026-09-30", installs: 500 };
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "application/json", body: { rows },
      elapsedMs: 300, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("anomaly", {
      metric: "installs", from: "2026-09-01", to: "2026-09-30",
    });
    expect(result.ok).toBe(true);
    expect(queryMock).not.toHaveBeenCalled();
    expect(result.columns).toEqual(["date", "value", "baseline", "z_score", "flag"]);
    expect(result.rows[0]).toMatchObject({ date: "2026-09-30", value: 500, flag: "异常" });
    expect(result.notes.join(" ")).toContain("检出 1 个异常日");
  });

  // ─── aggregate 扩维落库与自动回退 ────────────────────────────────────

  const EXPANDED_CSV =
    "network,country_code,day,register_events\nweb,us,2026-09-03,30\nweb,jp,2026-09-03,12\ngadmobe-apk,us,2026-09-03,7\n";

  it("aggregate：扩维 miss 真实响应分解落库，内存聚合多行明细为分组值，行数写入 notes", async () => {
    persistMock.mockResolvedValue(730);
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "text/csv", body: EXPANDED_CSV,
      elapsedMs: 600, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("aggregate", {
      metric: "register_cnt", groupBy: "network", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    expect(cachedRestRequestMock).toHaveBeenCalledTimes(1);          // 扩维成功不回退
    // 按日×国家明细内存累加：web=30+12、gadmobe-apk=7，按值降序
    expect(result.rows).toEqual([
      { network: "web", register_cnt: 42 },
      { network: "gadmobe-apk", register_cnt: 7 },
    ]);
    expect(persistMock).toHaveBeenCalledTimes(1);
    expect(result.notes.join(" ")).toContain("已分解落库 730 行至 data.partner_daily_metrics");
  });

  it("aggregate：扩维响应截断（超过放宽后的上限）→ 自动回退单维度请求，不落库、输出同旧行为", async () => {
    cachedRestRequestMock.mockImplementation(async (_config, request) => {
      if (request.params?.["dimensions"] === "network,country_code,day") {
        return { status: 200, contentType: "text/csv", body: EXPANDED_CSV, elapsedMs: 800, truncated: true, fromCache: false, cacheState: "miss" } as never;
      }
      return {
        status: 200, contentType: "application/json",
        body: { rows: [{ network: "web", register_events: 42 }, { network: "gadmobe-apk", register_events: 7 }] },
        elapsedMs: 100, truncated: false, fromCache: false, cacheState: "miss",
      } as never;
    });
    const result = await runOperator("aggregate", {
      metric: "register_cnt", groupBy: "network", from: "2026-06-01", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    expect(cachedRestRequestMock).toHaveBeenCalledTimes(2);
    const [, fallbackReq, fallbackOpts] = cachedRestRequestMock.mock.calls[1]!;
    expect(fallbackReq.params?.["dimensions"]).toBe("network");      // 回退单维度
    expect(fallbackReq.params?.["sort"]).toBe("-register_events");   // 回退路径保留上游排序
    expect(fallbackOpts.maxBodyBytes).toBeUndefined();               // 回退路径维持 200KB 默认限制
    expect(result.rows[0]).toEqual({ network: "web", register_cnt: 42 });
    expect(persistMock).not.toHaveBeenCalled();                      // 截断/单维度均不落库
  });

  it("aggregate：上游拒绝扩维维度组合（非 2xx）→ 自动回退单维度请求", async () => {
    cachedRestRequestMock.mockImplementation(async (_config, request) => {
      if (request.params?.["dimensions"] === "network,country_code,day") {
        return { status: 400, contentType: "application/json", body: { message: "invalid dimension combination" }, elapsedMs: 50, truncated: false, fromCache: false, cacheState: "miss" } as never;
      }
      return {
        status: 200, contentType: "application/json",
        body: { rows: [{ network: "web", register_events: 42 }] },
        elapsedMs: 100, truncated: false, fromCache: false, cacheState: "miss",
      } as never;
    });
    const result = await runOperator("aggregate", {
      metric: "register_cnt", groupBy: "network", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    expect(cachedRestRequestMock).toHaveBeenCalledTimes(2);
    expect(result.rows).toEqual([{ network: "web", register_cnt: 42 }]);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("aggregate：扩维 204（区间无数据）直接返回空聚合，不再回退重复请求", async () => {
    cachedRestRequestMock.mockResolvedValue({
      status: 204, contentType: "", body: "", elapsedMs: 80, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("aggregate", {
      metric: "register_cnt", groupBy: "network", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    expect(cachedRestRequestMock).toHaveBeenCalledTimes(1);
    expect(result.rows).toEqual([]);
    expect(result.notes.join(" ")).toContain("区间无数据（204）");
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("aggregate：dimensionValue 过滤在扩维内存聚合中生效（仅保留该维度值）", async () => {
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "text/csv", body: EXPANDED_CSV,
      elapsedMs: 600, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("aggregate", {
      metric: "register_cnt", groupBy: "network", dimensionValue: "gadmobe-apk", from: "2026-09-03", to: "2026-09-03",
    });
    expect(result.ok).toBe(true);
    expect(result.rows).toEqual([{ network: "gadmobe-apk", register_cnt: 7 }]);
  });

  it("aggregateRowsInMemory：按维度累加、值降序、保留两位小数（纯函数）", () => {
    const rows = aggregateRowsInMemory(
      [
        { network: "web", day: "2026-09-02", register_events: 10.5 },
        { network: "web", day: "2026-09-03", register_events: 31.62 },
        { network: "app", day: "2026-09-03", register_events: 7 },
        { day: "2026-09-03", register_events: 99 },                 // 维度值缺失 → 归入 null 组
      ],
      { dimSlug: "network", metricSlug: "register_events", dimId: "network", metricId: "register_cnt" },
    );
    expect(rows).toEqual([
      { network: null, register_cnt: 99 },
      { network: "web", register_cnt: 42.12 },
      { network: "app", register_cnt: 7 },
    ]);
  });

  it("命中查询缓存（fresh）时 notes 标注未请求上游", async () => {
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "text/csv", body: "network,installs\nweb,100\n",
      elapsedMs: 5, truncated: false, fromCache: true, cacheState: "fresh",
    } as never);
    const result = await runOperator("aggregate", { metric: "installs", groupBy: "network" });
    expect(result.ok).toBe(true);
    expect(result.notes.join(" ")).toContain("命中查询缓存（fresh）");
  });

  it("PG 源指标仍走本地 SQL，不触达 cachedRestRequest（分流互不干扰）", async () => {
    queryMock.mockResolvedValue({
      columns: ["ad_channel", "spend"], rows: [{ ad_channel: "Meta", spend: 123.45 }],
      rowCount: 1, elapsedMs: 5, truncated: false,
    } as never);
    const result = await runOperator("aggregate", { metric: "spend", groupBy: "ad_channel" });
    expect(result.ok).toBe(true);
    expect(result.sql).toContain("FROM data.channel_daily_metrics");
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(cachedRestRequestMock).not.toHaveBeenCalled();
  });
});

// ─── 本地 SQL 通路开关（ASK_LOCAL_SQL_ENABLED，默认断开仅 API 取数） ─────────────

describe("本地 SQL 通路开关（ASK_LOCAL_SQL_ENABLED）", () => {
  beforeEach(() => {
    envMock.ADJUST_QUERY_CACHE_ENABLED = true;
    listAllModelsMock.mockResolvedValue([...DEMO_SEMANTIC_MODELS, PARTNER_MODEL] as never);
    listDataSourcesMock.mockResolvedValue([PARTNER_SOURCE]);
    cachedRestRequestMock.mockReset();
    queryMock.mockReset();
  });

  it("开关关闭：PG 源指标算子拒绝本地 SQL，返回停用提示且不执行查询", async () => {
    envMock.ASK_LOCAL_SQL_ENABLED = false;
    const result = await runOperator("aggregate", { metric: "spend", groupBy: "ad_channel" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("本地 SQL 查询已停用");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("开关关闭：API 源指标仍正常直查（断开仅限本地 SQL，不影响 API）", async () => {
    envMock.ASK_LOCAL_SQL_ENABLED = false;
    cachedRestRequestMock.mockResolvedValue({
      status: 200, contentType: "application/json",
      body: { rows: [{ network: "web", installs: 100 }], totals: { installs: 100 } },
      elapsedMs: 5, truncated: false, fromCache: false, cacheState: "miss",
    } as never);
    const result = await runOperator("aggregate", { metric: "installs", groupBy: "network", from: "2026-09-03", to: "2026-09-03" });
    expect(result.ok).toBe(true);
    expect(queryMock).not.toHaveBeenCalled();
    expect(cachedRestRequestMock).toHaveBeenCalledTimes(1);
  });

  it("开关开启：PG 源指标恢复本地 SQL", async () => {
    envMock.ASK_LOCAL_SQL_ENABLED = true;
    queryMock.mockResolvedValue({
      columns: ["ad_channel", "spend"], rows: [{ ad_channel: "Meta", spend: 1 }],
      rowCount: 1, elapsedMs: 5, truncated: false,
    } as never);
    const result = await runOperator("aggregate", { metric: "spend", groupBy: "ad_channel" });
    expect(result.ok).toBe(true);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });
});

// ─── Google Ads 本地落地表：分流层不再解析为 API 直查 + 白名单豁免总开关 ───────────

const GADS_MODEL: SemanticModelDef = {
  id: "semantic_model_google_ads_daily",
  name: "Google Ads 投放日指标",
  schema: "data",
  table: "google_ads_daily_metrics",
  timeColumn: "stat_date",
  description: "",
  dataSourceId: "data_source_gads",
  metrics: [{ id: "clicks", name: "点击量", column: "clicks", agg: "sum", description: "" }],
  dimensions: [
    { id: "campaign_name", name: "Campaign 名称", column: "campaign_name", description: "" },
    { id: "stat_date", name: "日期", column: "stat_date", description: "" },
  ],
};

const GADS_SOURCE = {
  id: "data_source_gads",
  name: "Google Ads",
  type: "api",
  apiConfig: { endpoint: "https://googleads.googleapis.com", protocol: "google_ads", authType: "adc" },
  builtin: false,
  status: "active",
} as never;

describe("Google Ads 本地落地表分流（白名单豁免 ASK_LOCAL_SQL_ENABLED）", () => {
  beforeEach(() => {
    envMock.ASK_LOCAL_SQL_ENABLED = false;
    // 贴近生产：与内置模型共存（clicks 与内置渠道模型同名 → 目录生成表名限定 key）
    listAllModelsMock.mockResolvedValue([...DEMO_SEMANTIC_MODELS, GADS_MODEL] as never);
    listDataSourcesMock.mockResolvedValue([GADS_SOURCE]);
    cachedRestRequestMock.mockReset();
    queryMock.mockReset();
  });
  afterEach(() => {
    envMock.ASK_LOCAL_SQL_ENABLED = true;
    listAllModelsMock.mockResolvedValue(DEMO_SEMANTIC_MODELS as never);
    listDataSourcesMock.mockResolvedValue([]);
  });

  it("aggregate：google_ads 源不再解析为 API 直查，总开关关闭仍走本地 SQL", async () => {
    // 同名共存时目录 key 为表名限定 id，且可被精确寻址
    expect(operatorMetricCatalog([...DEMO_SEMANTIC_MODELS, GADS_MODEL]).find((m) => m.modelId === GADS_MODEL.id)?.key)
      .toBe("google_ads_daily_metrics.clicks");
    queryMock.mockResolvedValue({
      columns: ["campaign_name", "clicks"], rows: [{ campaign_name: "A", clicks: 3 }],
      rowCount: 1, elapsedMs: 5, truncated: false,
    } as never);
    const result = await runOperator("aggregate", { metric: "google_ads_daily_metrics.clicks", groupBy: "campaign_name" });
    expect(result.ok).toBe(true);
    expect(result.sql).toContain("FROM data.google_ads_daily_metrics");
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(cachedRestRequestMock).not.toHaveBeenCalled();
  });

  it("timeseries / filter 同样豁免，不触达 API", async () => {
    queryMock.mockResolvedValue({ columns: [], rows: [], rowCount: 0, elapsedMs: 5, truncated: false } as never);
    const ts = await runOperator("timeseries", { metric: "google_ads_daily_metrics.clicks" });
    expect(ts.ok).toBe(true);
    const fl = await runOperator("filter", { model: "semantic_model_google_ads_daily", from: "2026-11-20", to: "2026-11-26" });
    expect(fl.ok).toBe(true);
    expect(fl.sql).toContain("FROM data.google_ads_daily_metrics");
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(cachedRestRequestMock).not.toHaveBeenCalled();
  });

  it("非白名单本地模型在总开关关闭时仍被拦截（其他链路不受影响）", async () => {
    listAllModelsMock.mockResolvedValue(DEMO_SEMANTIC_MODELS as never);
    listDataSourcesMock.mockResolvedValue([]);
    const result = await runOperator("aggregate", { metric: "spend", groupBy: "ad_channel" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("本地 SQL 查询已停用");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("transform 不传目标表名，总开关关闭时仍被拦截（白名单豁免仅限四个取数算子）", async () => {
    listAllModelsMock.mockResolvedValue([...DEMO_SEMANTIC_MODELS, GADS_MODEL] as never);
    const result = await runOperator("transform", {});
    expect(result.ok).toBe(false);
    expect(result.error).toContain("本地 SQL 查询已停用");
    expect(queryMock).not.toHaveBeenCalled();
  });
});

// ─── Adjust 本地落地表：分流层不再解析为 API 直查 + 白名单豁免总开关（参考 Google Ads 改法） ───

/** 与 scripts/sync-adjust-data.ts 挂载的 Adjust 语义模型同构（dataSourceId 关联 Adjust 官方域名源） */
const ADJUST_LOCAL_MODEL: SemanticModelDef = {
  id: "semantic_model_adjust_daily",
  name: "Adjust 投放日指标",
  schema: "data",
  table: "adjust_daily_metrics",
  timeColumn: "stat_date",
  description: "",
  dataSourceId: "data_source_adjust",
  metrics: [
    { id: "installs", name: "安装量", column: "installs", agg: "sum", description: "" },
    { id: "register_cnt", name: "注册数", column: "register_cnt", agg: "sum", apiSlug: "register_events", description: "" },
  ],
  dimensions: [
    { id: "network", name: "投放渠道", column: "network", description: "" },
    { id: "campaign_network", name: "投放计划", column: "campaign_network", description: "" },
    { id: "stat_date", name: "日期", column: "stat_date", apiSlug: "day", description: "" },
  ],
};

const ADJUST_LOCAL_SOURCE = {
  id: "data_source_adjust",
  name: "Adjust 报告服务",
  type: "api",
  apiConfig: { endpoint: "https://rs.adjust.com/reports-service", protocol: "rest", authType: "bearer", authToken: "token" },
  builtin: false,
  status: "active",
} as never;

describe("Adjust 本地落地表分流（白名单豁免 ASK_LOCAL_SQL_ENABLED，API 直查路径已切断）", () => {
  beforeEach(() => {
    envMock.ASK_LOCAL_SQL_ENABLED = false;
    envMock.ADJUST_QUERY_CACHE_ENABLED = false;
    listAllModelsMock.mockResolvedValue([...DEMO_SEMANTIC_MODELS, ADJUST_LOCAL_MODEL] as never);
    listDataSourcesMock.mockResolvedValue([ADJUST_LOCAL_SOURCE]);
    cachedRestRequestMock.mockReset();
    queryMock.mockReset();
    persistMock.mockClear();
  });
  afterEach(() => {
    envMock.ASK_LOCAL_SQL_ENABLED = true;
    envMock.ADJUST_QUERY_CACHE_ENABLED = true;
    listAllModelsMock.mockResolvedValue(DEMO_SEMANTIC_MODELS as never);
    listDataSourcesMock.mockResolvedValue([]);
  });

  it("aggregate：Adjust 源不再解析为 API 直查，总开关关闭仍走本地 SQL（拼 options → 拼 SQL）", async () => {
    queryMock.mockResolvedValue({
      columns: ["network", "installs"], rows: [{ network: "web", installs: 100 }],
      rowCount: 1, elapsedMs: 5, truncated: false,
    } as never);
    const result = await runOperator("aggregate", { metric: "installs", groupBy: "network", from: "2026-09-03", to: "2026-09-03" });
    expect(result.ok).toBe(true);
    expect(result.sql).toContain("FROM data.adjust_daily_metrics");
    expect(result.sql).toContain(`"stat_date" >= '2026-09-03'`);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(cachedRestRequestMock).not.toHaveBeenCalled();
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("timeseries / filter / anomaly 同样豁免，不触达 API", async () => {
    queryMock.mockResolvedValue({ columns: [], rows: [], rowCount: 0, elapsedMs: 5, truncated: false } as never);
    const ts = await runOperator("timeseries", { metric: "installs", granularity: "day" });
    expect(ts.ok).toBe(true);
    const fl = await runOperator("filter", { model: "semantic_model_adjust_daily", from: "2026-09-01", to: "2026-09-03" });
    expect(fl.ok).toBe(true);
    expect(fl.sql).toContain("FROM data.adjust_daily_metrics");
    const an = await runOperator("anomaly", { metric: "installs" });
    expect(an.ok).toBe(true);
    expect(queryMock).toHaveBeenCalledTimes(3);
    expect(cachedRestRequestMock).not.toHaveBeenCalled();
  });

  it("与 ADJUST_QUERY_CACHE_ENABLED 无关：落地开关开启时也一律本地，不直连 API", async () => {
    envMock.ADJUST_QUERY_CACHE_ENABLED = true;
    queryMock.mockResolvedValue({
      columns: ["network", "installs"], rows: [{ network: "web", installs: 100 }],
      rowCount: 1, elapsedMs: 5, truncated: false,
    } as never);
    const result = await runOperator("aggregate", { metric: "installs", groupBy: "network" });
    expect(result.ok).toBe(true);
    expect(result.sql).toContain("FROM data.adjust_daily_metrics");
    expect(cachedRestRequestMock).not.toHaveBeenCalled();
  });
});
