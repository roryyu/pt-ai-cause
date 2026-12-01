import { beforeEach, describe, expect, it, vi } from "vitest";

// Google Ads 明确日期报表本地读取器：查 data.google_ads_daily_metrics，不直连 API。
// 隔离 DB：$queryRawUnsafe 第一次调用返回账户同步覆盖，第二次返回区间明细行。
const prismaMock = vi.hoisted(() => ({ $queryRawUnsafe: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock, Prisma: {} }));
vi.mock("@/lib/env", () => ({ env: {} }));

import { readGoogleAdsLocalReport } from "@/lib/server/integrations/google-ads-report";

const scope = { customerId: "1234567890", campaignId: "42", startDate: "2026-11-20", endDate: "2026-11-26" };
const coverage = { min_date: "2026-11-01", max_date: "2026-11-30", currency_code: "USD", time_zone: "Asia/Shanghai" };
const day = (date: string, cost: bigint) => ({ date, cost_micros: cost, impressions: 10n, clicks: 1n });

beforeEach(() => {
  prismaMock.$queryRawUnsafe.mockReset();
});

describe("readGoogleAdsLocalReport（本地落地表）", () => {
  it("区间在同步覆盖内且有行：complete，BigInt 汇总不丢微单位精度", async () => {
    prismaMock.$queryRawUnsafe
      .mockResolvedValueOnce([coverage])
      .mockResolvedValueOnce([day("2026-11-20", 9007199254740993n), day("2026-11-26", 3n)]);
    const { report, days } = await readGoogleAdsLocalReport(scope);
    expect(report).toEqual({
      scope, status: "complete", currency: "USD", timeZone: "Asia/Shanghai",
      totals: { spendMicros: "9007199254740996", impressions: "20", clicks: "2" },
    });
    expect(days).toEqual([
      { date: "2026-11-20", spendMicros: "9007199254740993", impressions: "10", clicks: "1" },
      { date: "2026-11-26", spendMicros: "3", impressions: "10", clicks: "1" },
    ]);
    // 明细查询按客户+campaign+日期区间参数化
    const [sql, customerId, campaignId, from, to] = prismaMock.$queryRawUnsafe.mock.calls[1]!;
    expect(sql).toContain("data.google_ads_daily_metrics");
    expect([customerId, campaignId, from, to]).toEqual([scope.customerId, scope.campaignId, scope.startDate, scope.endDate]);
  });

  it("覆盖内零行：empty（Google 省略无指标日），不冒充 incomplete", async () => {
    prismaMock.$queryRawUnsafe.mockResolvedValueOnce([coverage]).mockResolvedValueOnce([]);
    const { report, days } = await readGoogleAdsLocalReport(scope);
    expect(report).toEqual({ scope, status: "empty", currency: "USD", timeZone: "Asia/Shanghai" });
    expect(days).toEqual([]);
  });

  it.each([
    { ...scope, endDate: "2026-12-01" },
    { ...scope, startDate: "2026-10-31" },
  ])("区间超出已同步覆盖：incomplete，不查明细 %j", async (outOfRange) => {
    prismaMock.$queryRawUnsafe.mockResolvedValueOnce([coverage]);
    const { report, days } = await readGoogleAdsLocalReport(outOfRange);
    expect(report.status).toBe("incomplete");
    expect(days).toEqual([]);
    expect(prismaMock.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it("客户账户从未同步：拒绝（未开通），与原版未授权口径一致", async () => {
    prismaMock.$queryRawUnsafe.mockResolvedValueOnce([{ min_date: null, max_date: null, currency_code: "", time_zone: "" }]);
    await expect(readGoogleAdsLocalReport(scope)).rejects.toThrow("未开通");
    expect(prismaMock.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });
});