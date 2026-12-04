/**
 * Google Ads 明细直查接口（内网无鉴权）单测：
 * 逐行不聚合（stat_date × customer_id × campaign_id）、35 指标原值直出、
 * 事件表按同主键拼接（key=action_name(action_aliasname)，值=all_conversions 原值）、to 缺省今天（UTC）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { $queryRawUnsafe: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
vi.mock("@/lib/env", () => ({
  env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" },
}));

import { POST } from "../app/api/v1/daily-metrics-google-detail/route";
import { GOOGLE_ADS_METRICS } from "@/lib/server/integrations/google-ads-sync";

const req = (body: unknown) =>
  new Request("http://cause.test/api/v1/daily-metrics-google-detail", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const body = { campaigns: [{ name: "计划A", externalId: "23666557148" }], from: "2026-11-01", to: "2026-11-30" };
// 全维度 + 全指标列赋值的原始行（模拟 SQL 出口）
const rawRow = (overrides: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = {
    statDate: "2026-11-20", customerId: "9418580384", customerName: "playtime-brand-001",
    currencyCode: "USD", timeZone: "Asia/Shanghai",
    campaignId: "23666557148", campaignName: "计划A", campaignNetwork: "计划A",
    campaignStatus: "ENABLED", advertisingChannelType: "MULTI_CHANNEL", advertisingChannelSubType: "APP_CAMPAIGN",
    biddingStrategyType: "TARGET_CPA", campaignStartDateTime: "2025-04-28 17:07:50", campaignEndDateTime: "",
  };
  for (const m of GOOGLE_ADS_METRICS) row[m.column] = 1.5;
  return { ...row, ...overrides };
};
const eventRow = (overrides: Record<string, unknown> = {}) => ({
  statDate: "2026-11-20", customerId: "9418580384", campaignId: "23666557148",
  actionName: "Firstdeposit-s2s", actionAliasname: "购买", allConversions: 3.25, ...overrides,
});
// 按 SQL 表名分流：日报表回 rawRow，事件表默认无数据
const mockQueries = (daily: unknown[], events: unknown[]) => {
  mocks.prisma.$queryRawUnsafe.mockImplementation((sql: string) =>
    Promise.resolve(sql.includes("data.google_ads_daily_event_metrics") ? events : daily),
  );
};

beforeEach(() => {
  mocks.prisma.$queryRawUnsafe.mockReset();
  mockQueries([rawRow()], []);
});

describe("POST /api/v1/daily-metrics-google-detail", () => {
  it("行契约：维度列 + 35 指标原值；事件按同主键以 action_name(action_aliasname) 拼接 all_conversions 原值", async () => {
    mockQueries(
      [rawRow(), rawRow({ statDate: "2026-11-21", ctr: null })],
      [eventRow(), eventRow({ actionName: "Register-s2s", actionAliasname: "注册", allConversions: 52.5 }), eventRow({ customerId: "5815843411" })],
    );
    const res = await POST(req(body));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(GOOGLE_ADS_METRICS).toHaveLength(35);
    const row = json.data.rows[0];
    expect(row.customerId).toBe("9418580384");
    expect(row.campaignNetwork).toBe("计划A");
    expect(row.ctr).toBe(1.5);
    expect(row["Firstdeposit-s2s(购买)"]).toBe(3.25);
    expect(row["Register-s2s(注册)"]).toBe(52.5);
    expect(row).not.toHaveProperty("firstdeposit_s2s");
    expect(row).not.toHaveProperty("register_s2s");
    // 主键不匹配的事件不拼接；无事件的行不出现事件键；事件独有键不新增行
    expect(json.data.rows[1]).not.toHaveProperty("Firstdeposit-s2s(购买)");
    expect(json.data.rows[1].ctr).toBeNull();
    expect(json.data.rows).toHaveLength(2);
  });

  it("SQL：先日报表（不聚合）后事件表（all_conversions 原值），同窗口同匹配参数", async () => {
    await POST(req(body));
    expect(mocks.prisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    const sql = call[0] as string;
    expect(sql).toContain("data.google_ads_daily_metrics");
    expect(sql).not.toContain("GROUP BY");
    expect(sql).toContain("ORDER BY stat_date, campaign_id, customer_id");
    for (const m of GOOGLE_ADS_METRICS) {
      expect(sql).toContain(`${m.column}::float8 AS "${m.column}"`);
    }
    const eventCall = mocks.prisma.$queryRawUnsafe.mock.calls[1]!;
    const eventSql = eventCall[0] as string;
    expect(eventSql).toContain("data.google_ads_daily_event_metrics");
    expect(eventSql).toContain("all_conversions::float8");
    expect(eventSql).toContain('action_aliasname AS "actionAliasname"');
    expect(eventSql).not.toContain("SUM(");
    expect(eventCall[1]).toEqual(["计划A"]);
    expect(eventCall[2]).toBe("2026-11-01");
    expect(eventCall[3]).toBe("2026-11-30");
    expect(eventCall[4]).toEqual(["23666557148"]);
  });

  it("to 缺省为今天（UTC）；入参校验 400 不触库", async () => {
    const res = await POST(req({ campaigns: [{ externalId: "23666557148" }], from: "2026-11-01" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.window.to).toBe(new Date().toISOString().slice(0, 10));
    mocks.prisma.$queryRawUnsafe.mockClear();
    const bad = await POST(req({ ...body, from: "2026-12-01" }));
    expect(bad.status).toBe(400);
    expect(mocks.prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});