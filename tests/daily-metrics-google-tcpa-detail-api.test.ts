/**
 * Google Ads Campaign tCPA 明细直查接口（内网无鉴权）单测：
 * 逐行不聚合（日×账户×Campaign）、列规格复用 TCPA_COLUMNS（dim/text → camelCase 维度，int/micros/num → 原列名 float8 原值）、
 * 超限 truncated、to 缺省今天（UTC）、入参校验。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { $queryRawUnsafe: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
vi.mock("@/lib/env", () => ({
  env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" },
}));

import { POST } from "../app/api/v1/daily-metrics-google-tcpa-detail/route";
import { TCPA_COLUMNS } from "@/lib/server/integrations/google-ads-sync";

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const isDim = (kind: string) => kind === "dim" || kind === "text";
const req = (body: unknown) =>
  new Request("http://cause.test/api/v1/daily-metrics-google-tcpa-detail", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const body = { campaigns: [{ name: "计划A", externalId: "23892143177" }], from: "2026-11-01", to: "2026-11-30" };
// 全维度 + 全数值列赋值的原始行（模拟 SQL 出口）
const rawRow = (overrides: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { statDate: "2026-11-09", campaignNetwork: "计划A" };
  for (const c of TCPA_COLUMNS) {
    if (c.col === "stat_date") continue;
    row[isDim(c.kind) ? camel(c.col) : c.col] = isDim(c.kind) ? "x" : 1.5;
  }
  return { ...row, ...overrides };
};

beforeEach(() => {
  mocks.prisma.$queryRawUnsafe.mockReset();
  mocks.prisma.$queryRawUnsafe.mockResolvedValue([rawRow()]);
});

describe("POST /api/v1/daily-metrics-google-tcpa-detail", () => {
  it("行契约：camelCase 维度 + 原列名数值原值（含 average_target_cpa）；null 数值保留", async () => {
    mocks.prisma.$queryRawUnsafe.mockResolvedValue([
      rawRow({ campaignId: "23892143177", biddingStrategyType: "MAXIMIZE_CONVERSIONS", average_target_cpa: 19.337337, average_target_cpa_micros: 19337337 }),
      rawRow({ statDate: "2026-11-10", cost_per_conversion: null }),
    ]);
    const res = await POST(req(body));
    expect(res.status).toBe(200);
    const json = await res.json();
    const row = json.data.rows[0];
    expect(row.statDate).toBe("2026-11-09");
    expect(row.campaignNetwork).toBe("计划A");
    expect(row.campaignId).toBe("23892143177");
    expect(row.customerId).toBe("x");
    expect(row.biddingStrategyType).toBe("MAXIMIZE_CONVERSIONS");
    expect(row.average_target_cpa).toBe(19.337337);
    expect(row.average_target_cpa_micros).toBe(19337337);
    expect(row.cost).toBe(1.5);
    expect(json.data.rows[1].cost_per_conversion).toBeNull();
    expect(json.data.truncated).toBe(false);
    expect(json.data.window).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("SQL：tCPA 表不聚合，全列出口，按计划名或 Campaign ID 匹配", async () => {
    await POST(req(body));
    expect(mocks.prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    const sql = call[0] as string;
    expect(sql).toContain("data.google_ads_daily_campaign_tcpa_metrics");
    expect(sql).not.toContain("GROUP BY");
    expect(sql).toContain("ORDER BY stat_date, campaign_id, customer_id");
    expect(sql).toContain("LIMIT 20001");
    for (const c of TCPA_COLUMNS) {
      if (c.col === "stat_date") continue;
      if (isDim(c.kind)) expect(sql).toContain(`${c.col} AS "${camel(c.col)}"`);
      else expect(sql).toContain(`${c.col}::float8 AS "${c.col}"`);
    }
    expect(call.slice(1)).toEqual([["计划A"], "2026-11-01", "2026-11-30", ["23892143177"]]);
  });

  it("超过 20000 行：截断并标记 truncated", async () => {
    mocks.prisma.$queryRawUnsafe.mockResolvedValue(Array.from({ length: 20_001 }, () => rawRow()));
    const json = await (await POST(req(body))).json();
    expect(json.data.rows).toHaveLength(20_000);
    expect(json.data.truncated).toBe(true);
  });

  it("to 缺省为今天（UTC）；入参校验 400 不触库", async () => {
    const res = await POST(req({ campaigns: [{ externalId: "23892143177" }], from: "2026-11-01" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.window.to).toBe(new Date().toISOString().slice(0, 10));
    mocks.prisma.$queryRawUnsafe.mockClear();
    for (const bad of [
      { ...body, from: "2026-12-01" },
      { ...body, from: "2025-01-01" },
      { ...body, campaigns: [] },
      { ...body, campaigns: [{}] },
      { ...body, from: "2026/11/01" },
    ]) {
      expect((await POST(req(bad))).status).toBe(400);
    }
    expect(mocks.prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});
