/**
 * Adjust 源 API 直查路径切断回归测试（参考 Google Ads 改法）
 *
 * 背景：Adjust 数据已由定时同步落地 data.adjust_daily_metrics，取数一律本地算子/SQL
 *（拼 options → 拼 SQL → 本地查询）。为从源头断开 RS API 直查路径：
 * 1. createApiSourceTool 装配层过滤 Adjust 域名源（sourceId 查找不到即拒绝，不发上游请求）；
 * 2. externalSourcesSummary 对 Adjust 源标注本地落地表并注入 ADJUST_LOCAL_GUIDE；
 * 3. normalizeAdjustReportParams 纯函数保留在连接器层（Agent 侧已不再调用，供同步/MCP 直连链路复用）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({ env: {
  DATABASE_URL: "postgresql://localhost/test?schema=cause",
  ASK_LOCAL_SQL_ENABLED: false,
  ADJUST_QUERY_CACHE_ENABLED: false,
} }));
vi.mock("@/lib/db", () => ({ prisma: {
  apiQueryCache: { findUnique: vi.fn(), update: vi.fn(), upsert: vi.fn() },
  dataSource: { findUnique: vi.fn(), findMany: vi.fn() },
} }));

import { createApiSourceTool, externalSourcesSummary } from "@/lib/server/agents/tools";
import { createRunContext } from "@/lib/server/agents/events";
import { normalizeAdjustReportParams } from "@/lib/server/connectors/api-cache";
import type { ApiSourceConfig } from "@/lib/server/connectors/api";

const adjustConfig: ApiSourceConfig = {
  endpoint: "https://automate.adjust.com/reports-service",
  protocol: "rest",
  authType: "bearer",
  authToken: "test-token",
};
const adjustSource = { id: "adjust-test", name: "Adjust 报告服务", type: "api" as const, builtin: false, apiConfig: adjustConfig };
const otherRestSource = { id: "other-test", name: "其他 REST", type: "api" as const, builtin: false, apiConfig: { ...adjustConfig, endpoint: "https://api.example.com/v1" } };

function makeTool(source = adjustSource) {
  const ctx = createRunContext({ questionId: "adjust-task", question: "查 Competitor 计划点击", sink: () => undefined });
  return createApiSourceTool(ctx, [source]);
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("禁止未模拟的网络请求")));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Adjust 源已切本地落地表：API 直查路径切断", () => {
  it("Adjust 源不再装配进 query_api_source：GET/POST 均拒绝且不触发上游", async () => {
    for (const input of [
      { method: "GET" as const, path: "csv_report", params: { dimensions: "day", metrics: "clicks", date_period: "-30d:-1d" } },
      { method: "POST" as const, path: "report", body: "{\"metrics\":[\"clicks\"]}" },
    ]) {
      const output = await makeTool().invoke({ sourceId: adjustSource.id, ...input });
      const parsed = JSON.parse(String(output));
      expect(parsed.error).toContain("不存在");
      expect(parsed.outcome).toBe("unavailable");
      expect(parsed.nonFatal).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("源清单指向本地表并注入 Adjust 本地指引，非 Adjust REST 源不注入", () => {
    const summary = externalSourcesSummary([adjustSource]);
    expect(summary).toContain("data.adjust_daily_metrics");
    expect(summary).toContain("不再经 query_api_source 直查");
    expect(summary).toContain("POST /api/v1/syncs/adjust");
    expect(summary).not.toContain("只支持 method=\"GET\"");
    const other = externalSourcesSummary([otherRestSource]);
    expect(other).not.toContain("Adjust 归因投放数据已同步落地");
  });

  it("非 Adjust REST 源不受过滤影响，GET + params 正常放行", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("campaign_network,clicks\nCompetitor_A,10\n", { status: 200, headers: { "content-type": "text/csv" } }));
    const output = await makeTool(otherRestSource).invoke({
      sourceId: otherRestSource.id,
      method: "GET",
      path: "csv_report",
      params: { dimensions: "campaign_network", metrics: "clicks" },
    });
    const parsed = JSON.parse(String(output));
    expect(parsed.status).toBe(200);
    expect(parsed.rows).toEqual([{ campaign_network: "Competitor_A", clicks: 10 }]);
  });

  /** 模拟慢上游：20s 后才响应，signal abort 时拒绝 */
  function mockSlowUpstream() {
    vi.mocked(fetch).mockImplementation((_url, init) => new Promise<Response>((resolve, reject) => {
      const t = setTimeout(() => resolve(new Response("clicks\n10\n", { status: 200, headers: { "content-type": "text/csv" } })), 20_000);
      init?.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("This operation was aborted")); });
    }));
  }

  it("非 Adjust REST 源仍维持 15s 超时", async () => {
    vi.useFakeTimers();
    mockSlowUpstream();
    const pending = makeTool(otherRestSource).invoke({ sourceId: otherRestSource.id, method: "GET", path: "data" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(JSON.parse(String(await pending)).error).toContain("aborted");
  });
});

describe("用户选择「使用Adjust Api」：direct 模式直查 RS API", () => {
  function makeDirectTool() {
    const ctx = createRunContext({ questionId: "adjust-direct", question: "近 7 天安装量", apiMode: "adjust", sink: () => undefined });
    return createApiSourceTool(ctx, [adjustSource], { direct: true });
  }

  it("放行 Adjust 源，GET + params 直达上游并结构化为表格行", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("day,installs\n2026-11-25,10\n", { status: 200, headers: { "content-type": "text/csv" } }));
    const output = JSON.parse(String(await makeDirectTool().invoke({
      sourceId: adjustSource.id, method: "GET", path: "csv_report",
      params: { dimensions: "day", metrics: "installs", date_period: "-7d:-1d" },
    })));
    expect(output).toMatchObject({ status: 200, outcome: "success" });
    expect(output.rows).toEqual([{ day: "2026-11-25", installs: 10 }]);
    expect(fetch).toHaveBeenCalled();
  });

  it("GA4 式日期写法本地纠正后仍发上游；POST 与缺 date_period 本地拦截", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("installs\n10\n", { status: 200, headers: { "content-type": "text/csv" } }));
    const fixed = JSON.parse(String(await makeDirectTool().invoke({
      sourceId: adjustSource.id, path: "csv_report",
      params: { dimensions: "day", metrics: "installs", start_date: "2026-11-01", end_date: "2026-11-25" },
    })));
    expect(fixed.paramFixes.join()).toContain("date_period=2026-11-01:2026-11-25");
    expect(String(vi.mocked(fetch).mock.calls.at(-1)?.[0])).toContain("date_period=2026-11-01%3A2026-11-25");

    vi.mocked(fetch).mockClear();
    const post = JSON.parse(String(await makeDirectTool().invoke({ sourceId: adjustSource.id, method: "POST", path: "report", body: "{}" })));
    expect(post.error).toContain("只支持 GET");
    const missing = JSON.parse(String(await makeDirectTool().invoke({ sourceId: adjustSource.id, path: "report", params: { metrics: "installs" } })));
    expect(missing.error).toContain("缺少 date_period");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("源清单标注直查并注入 API 指引，不再提本地落地表", () => {
    const summary = externalSourcesSummary([adjustSource], { direct: true });
    expect(summary).toContain("Reports Service 直查");
    expect(summary).toContain("date_period");
    expect(summary).not.toContain("data.adjust_daily_metrics");
    expect(externalSourcesSummary([adjustSource], { direct: true, withGuides: false })).not.toContain("date_period");
  });
});

describe("normalizeAdjustReportParams 纯函数", () => {
  it("合法格式原样保留，无纠正留痕", () => {
    for (const date_period of ["yesterday", "last_month", "2026-10-26:2026-11-25", "-30d:-1d"]) {
      const result = normalizeAdjustReportParams({ dimensions: "day", metrics: "clicks", date_period });
      expect(result).toMatchObject({ ok: true, fixes: [] });
      if (result.ok) expect(result.params.date_period).toBe(date_period);
    }
  });
  it("不修改入参对象（纯函数）", () => {
    const input = { date_period: "2026-10-26/2026-11-25" };
    normalizeAdjustReportParams(input);
    expect(input.date_period).toBe("2026-10-26/2026-11-25");
  });
});