/**
 * 「pt options」文字日报单测：周期（上个自然周、上个自然月）、渠道归类、日均环比、首投口径、文字格式与缺数据
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ prisma: { $queryRawUnsafe: vi.fn() } }));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));

import { listDates } from "@/lib/server/reports/daily-report-core";
import { assemblePtOptions, computePtOptionsWindows, loadPtOptions, renderPtOptionsText } from "@/lib/server/reports/pt-options";

const D = "2026-12-23"; // 周三
const fact = (statDate: string, network: string, app: string, registers: number, firstBets: number, firstDeposits: number) =>
  ({ statDate, network, app, installs: 0, registers, firstBets, firstDeposits });

describe("周期", () => {
  it("上周为上个完整的周一至周日，上月为上个自然月；周日、周一与跨年均正确", () => {
    expect(computePtOptionsWindows(D)).toEqual({
      yesterday: { from: D, to: D },
      lastWeek: { from: "2026-12-14", to: "2026-12-20" },
      lastMonth: { from: "2026-11-01", to: "2026-11-30" },
    });
    expect(computePtOptionsWindows("2026-12-20").lastWeek).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(computePtOptionsWindows("2026-12-21").lastWeek).toEqual({ from: "2026-12-14", to: "2026-12-20" });
    expect(computePtOptionsWindows("2027-01-02")).toMatchObject({
      lastWeek: { from: "2026-12-21", to: "2026-12-27" }, lastMonth: { from: "2026-12-01", to: "2026-12-31" },
    });
  });
});

describe("归类与文字", () => {
  it("Organic 含 GP包-Organic；Paid 含 iOS 自然量与 Google Ads-H5，H5 不计首投；Adjust 自统计的 H5 与无首存来源不计", () => {
    const o = assemblePtOptions(D, [
      fact(D, "web", "PlayTime", 100, 90, 80),
      fact(D, "Organic", "Googleplay", 10, 9, 8),
      fact(D, "Organic", "IOS", 5, 4, 3),
      fact(D, "无首存来源", "PlayTime", 999, 999, 0),
    ], [{ statDate: D, campaignName: "XC-A", installs: 7, registers: 20, firstDeposits: 15 }]);
    expect(o.organic.yesterday).toEqual({ registers: 110, firstBets: 99, firstDeposits: 88 });
    expect(o.paid.yesterday).toEqual({ registers: 25, firstBets: 4, firstDeposits: 18 });
  });

  it("环比基数为日均：上周合计 ÷ 7、上月合计 ÷ 当月天数；格式逐字一致", () => {
    const text = renderPtOptionsText(assemblePtOptions(D, [
      fact(D, "web", "PlayTime", 43300, 1500, 50),
      fact("2026-12-14", "web", "PlayTime", 7 * 40000, 7 * 1000, 7 * 100), // 集中在一天，日均仍按 7 天
      fact("2026-11-05", "web", "PlayTime", 30 * 50000, 30 * 3000, 30 * 50),
      fact(D, "Organic", "IOS", 12, 3, 1),
    ], []));
    expect(text).toBe([
      "【2026年12月23日】",
      "Organic Traffic",
      "注册：43,300（WoW +8.25% / MoM -13.40%）",
      "首投：1,500（WoW +50.00% / MoM -50.00%）",
      "首存：50（WoW -50.00% / MoM 0.00%）",
      "Paid Traffic",
      "注册：12（WoW — / MoM —）",
      "首投：3（WoW — / MoM —）",
      "首存：1（WoW — / MoM —）",
    ].join("\n"));
  });
});

describe("取数", () => {
  const query = mocks.prisma.$queryRawUnsafe;
  const dates = [...listDates({ from: "2026-11-01", to: "2026-11-30" }), ...listDates({ from: "2026-12-14", to: "2026-12-20" }), D];
  const adjust = dates.map((d) => fact(d, "web", "PlayTime", 2, 2, 2));
  const google = dates.map((statDate) => ({ statDate, campaignName: "C", installs: 0, registers: 1, firstDeposits: 1 }));
  beforeEach(() => query.mockReset());

  it("只取 PT Gaming；数据齐全时得到汇总", async () => {
    query.mockResolvedValueOnce(adjust).mockResolvedValueOnce(google);
    const o = await loadPtOptions(D);
    expect(query.mock.calls[0]!.slice(1)).toEqual(["2026-10-25", D, "PT Gaming"]);
    expect(o.organic).toEqual({
      yesterday: { registers: 2, firstBets: 2, firstDeposits: 2 },
      lastWeek: { registers: 14, firstBets: 14, firstDeposits: 14 },
      lastMonth: { registers: 60, firstBets: 60, firstDeposits: 60 },
    });
  });

  it("缺日期报错；首投列未重拉（全为 0）的日期同样报错，不当成 0 参与环比", async () => {
    query.mockResolvedValueOnce(adjust.slice(0, -1)).mockResolvedValueOnce(google);
    await expect(loadPtOptions(D)).rejects.toThrow("Adjust 应用包日表 缺 1 天数据");
    query.mockResolvedValueOnce(adjust.map((f) => (f.statDate < "2026-12-01" ? { ...f, firstBets: 0 } : f))).mockResolvedValueOnce(google);
    await expect(loadPtOptions(D)).rejects.toThrow("首投（FirstBet） 缺 30 天数据");
    query.mockResolvedValueOnce(adjust).mockResolvedValueOnce(google.slice(0, -1));
    await expect(loadPtOptions(D)).rejects.toThrow("Google Ads 事件表 缺 1 天数据");
  });
});
