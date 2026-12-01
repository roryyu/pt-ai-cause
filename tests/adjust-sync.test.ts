import { beforeEach, describe, expect, it, vi } from "vitest";

// 隔离 DB 与环境变量依赖（与 operators.test.ts 同模式）
const envMock = vi.hoisted(() => ({
  DATABASE_URL: "postgresql://localhost:5432/test?schema=cause",
  ADJUST_RS_API_BASE_URL: "https://automate.adjust.com/reports-service",
  ADJUST_QUERY_CACHE_ENABLED: false,
  ADJUST_API_TOKEN: undefined as string | undefined,
}));
const prismaMock = vi.hoisted(() => ({ $queryRawUnsafe: vi.fn(), $executeRawUnsafe: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: envMock }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import {
  ADJUST_METRIC_COLUMNS,
  ADJUST_DIMENSION_COLUMNS,
  DEFAULT_UTC_OFFSET,
  buildSyncReportParams,
  buildDayChunks,
  buildDateRangeChunks,
  parseEventIds,
  loadDecisionCampaignNames,
  runAdjustSync,
  AdjustSyncConfigError,
} from "@/lib/server/integrations/adjust-sync";

beforeEach(() => {
  prismaMock.$queryRawUnsafe.mockReset();
  prismaMock.$executeRawUnsafe.mockReset();
});

// ─── 同步门控：与 google-ads-sync 同口径，不受 ADJUST_QUERY_CACHE_ENABLED 限制 ───

describe("runAdjustSync 同步门控（落地开关仅管查询链路）", () => {
  it("开关关闭（默认）不再跳过同步：缺 token 直接报 AdjustSyncConfigError", async () => {
    envMock.ADJUST_QUERY_CACHE_ENABLED = false;
    await expect(runAdjustSync({ days: 3 })).rejects.toThrow(AdjustSyncConfigError);
  });

  it("decision.campaigns 无可用 name（表不存在/为空）：合法跳过，不请求上游", async () => {
    envMock.ADJUST_API_TOKEN = "test-token";
    prismaMock.$queryRawUnsafe.mockResolvedValue([]);
    const result = await runAdjustSync({ days: 1 });
    expect(result).toMatchObject({ ok: true, upserted: 0, chunks: 0, failedDays: [] });
    expect(result.skipped).toContain("decision.campaigns");
    delete envMock.ADJUST_API_TOKEN;
  });
});

// ─── 同步白名单：decision.campaigns.name ↔ campaign_network ─────────────────

describe("loadDecisionCampaignNames / campaign_network__in 过滤", () => {
  it("白名单取 decision.campaigns 去空去重 name；表不存在时降级空数组", async () => {
    prismaMock.$queryRawUnsafe.mockResolvedValue([{ name: "A" }, { name: "B" }]);
    expect(await loadDecisionCampaignNames()).toEqual(["A", "B"]);
    expect(prismaMock.$queryRawUnsafe.mock.calls[0]![0]).toContain("decision.campaigns");
    prismaMock.$queryRawUnsafe.mockRejectedValue(new Error("schema decision does not exist"));
    expect(await loadDecisionCampaignNames()).toEqual([]);
  });

  it("buildSyncReportParams：传入白名单附 campaign_network__in，缺省不附（兼容旧调用）", () => {
    const params = buildSyncReportParams("-1d:-1d", DEFAULT_UTC_OFFSET, ["XC_iOS", "GP APP"]);
    expect(params["campaign_network__in"]).toBe("XC_iOS,GP APP");
    expect(buildSyncReportParams("-1d:-1d", DEFAULT_UTC_OFFSET)["campaign_network__in"]).toBeUndefined();
    expect(buildSyncReportParams("-1d:-1d", DEFAULT_UTC_OFFSET, [])["campaign_network__in"]).toBeUndefined();
  });
});

// ─── parseEventIds：/events 终端响应解析（事件 slug 动态校验） ───────────────

describe("parseEventIds（事件 slug 动态校验）", () => {
  it("按实测结构（事件对象数组）提取事件 id 并去重", () => {
    const body = JSON.stringify([
      { id: "register", name: "Register", tokens: ["abc"] },
      { id: "firstdeposit", name: "FirstDeposit" },
      { id: "register" },
    ]);
    expect(parseEventIds(body)).toEqual(["register", "firstdeposit"]);
  });

  it("忽略无 id / 非字符串 id 的项；非 JSON 回退全文匹配", () => {
    expect(parseEventIds(JSON.stringify([{ name: "no-id" }, { id: 123 }]))).toEqual([]);
    expect(parseEventIds("events: register firstdeposit").sort()).toEqual(["events", "firstdeposit", "register"]);
  });
});

// ─── buildSyncReportParams：同步拉数参数组装（含时区口径） ─────────────────────

describe("buildSyncReportParams（同步请求参数）", () => {
  it("5 维粒度 + 17 指标 + 区间/时区/排序齐备，指标与落库列对齐", () => {
    const params = buildSyncReportParams("-3d:-3d", DEFAULT_UTC_OFFSET);
    expect(params["dimensions"]).toBe("day,network,country_code,os_name,campaign_network");
    expect(params["dimensions"]).toBe(ADJUST_DIMENSION_COLUMNS.join(","));
    // metrics 用上游 slug，当前本地列名与上游一致（含 reinstalls）
    const upstreamMetrics = params["metrics"]!.split(",");
    expect(upstreamMetrics).toHaveLength(ADJUST_METRIC_COLUMNS.length);
    expect(upstreamMetrics).toContain("reinstalls");
    expect(upstreamMetrics).toContain("installs");
    expect(params["date_period"]).toBe("-3d:-3d");
    expect(params["utc_offset"]).toBe("+08:00");
    expect(params["sort"]).toBe("-installs");
  });

  it("指标集含真实花费口径 cost/adjust_cost（修成本盲区）与新增漏斗/下载/DAU/反欺诈指标", () => {
    const metrics = ADJUST_METRIC_COLUMNS as readonly string[];
    for (const m of [
      "cost", "adjust_cost", "network_cost", "base_sessions",
      "organic_installs", "non_organic_installs", "reattributions",
      "daus", "rejected_installs", "reinstalls",
    ]) {
      expect(metrics).toContain(m);
    }
    expect(metrics).toHaveLength(17);
  });

  it("自定义时区原样透传", () => {
    expect(buildSyncReportParams("yesterday", "-05:00")["utc_offset"]).toBe("-05:00");
  });
});

// ─── buildDayChunks：回补窗口按天分块（避免 5 维多日合并超时） ──────────────────

describe("buildDayChunks（按天分块）", () => {
  it("days=3 拆成 3 个单日窗口，旧→新排序", () => {
    expect(buildDayChunks(3)).toEqual(["-3d:-3d", "-2d:-2d", "-1d:-1d"]);
  });

  it("days=1 仅昨日单块；非法/小数向下取整且至少 1 块", () => {
    expect(buildDayChunks(1)).toEqual(["-1d:-1d"]);
    expect(buildDayChunks(0)).toEqual(["-1d:-1d"]);
    expect(buildDayChunks(2.9)).toEqual(["-2d:-2d", "-1d:-1d"]);
  });
});

// ─── buildDateRangeChunks：绝对日期区间按天分块（回补历史中段） ─────────────

describe("buildDateRangeChunks（绝对区间按天分块）", () => {
  it("[from,to] 含端点拆成单日窗口，旧→新排序", () => {
    expect(buildDateRangeChunks("2026-05-01", "2026-05-03")).toEqual([
      "2026-05-01:2026-05-01",
      "2026-05-02:2026-05-02",
      "2026-05-03:2026-05-03",
    ]);
  });

  it("单日区间 from==to 只 1 块；跨月正确进位", () => {
    expect(buildDateRangeChunks("2026-05-30", "2026-05-30")).toEqual(["2026-05-30:2026-05-30"]);
    expect(buildDateRangeChunks("2026-04-29", "2026-05-02")).toEqual([
      "2026-04-29:2026-04-29",
      "2026-04-30:2026-04-30",
      "2026-05-01:2026-05-01",
      "2026-05-02:2026-05-02",
    ]);
  });

  it("5/1~5/30 恰好 30 块（本次回补区间）；chunk 可直接喂给 buildSyncReportParams", () => {
    const chunks = buildDateRangeChunks("2026-05-01", "2026-05-30");
    expect(chunks).toHaveLength(30);
    expect(buildSyncReportParams(chunks[0] ?? "", DEFAULT_UTC_OFFSET)["date_period"]).toBe("2026-05-01:2026-05-01");
  });

  it("非法格式 / from 晚于 to 抛错", () => {
    expect(() => buildDateRangeChunks("2026/05/01", "2026-05-03")).toThrow(/YYYY-MM-DD/);
    expect(() => buildDateRangeChunks("2026-05-10", "2026-05-01")).toThrow(/晚于/);
  });
});
