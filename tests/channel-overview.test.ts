/**
 * 渠道总体情况图单测：包名/渠道归类规则、周环比与月环比日期、汇总口径、缺数保护、HTML 着色、
 * 详细数据 PDF 的子项与合计。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ prisma: { $queryRawUnsafe: vi.fn() } }));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" } }));

import { classifyAdjust } from "@/lib/server/reports/adjust-channel-rules";
import {
  assembleChannelOverview,
  computeOverviewWindows,
  loadChannelOverview,
  overviewSummaryText,
  renderChannelOverviewHtml,
  type AdjustAppFact,
} from "@/lib/server/reports/channel-overview";
import { isItemVisible, renderChannelDetailHtml } from "@/lib/server/reports/channel-detail-report";
import { listDates } from "@/lib/server/reports/daily-report-core";

const fact = (statDate: string, network: string, app: string, installs: number, registers: number, firstDeposits: number): AdjustAppFact =>
  ({ statDate, network, app, installs, registers, firstDeposits });

describe("归类规则", () => {
  it.each([
    ["Oppo Ads", "Oppo", "OEM"],
    ["  tiktok san ", "PlayTime", "TT"], // 去空格、忽略大小写
    ["Snapchat Installs", "PlayTime", "FB"],
    ["Google Ads ACI", "IOS", "Google Ads-App"],
    ["Google Ads ACI", "PlayTime", "adjust-h5"], // H5 只取 Google Ads 后台
    ["Organic", "Googleplay", "gp-organic"], // GP 包只有 Organic 免费，单列
    ["Organic", "PtgamingGoogleplayLite", "gp-organic"],
    ["Organic", "ptgaminglite", "gp-organic"],
    ["Google Organic Search", "Googleplay", "paid-other"],
    ["web", "Googleplay", "paid-other"], // GP 包默认免费来源改计付费
    ["不认识的渠道", "ptgaminglite", "paid-other"],
    ["TikTok SAN", "Googleplay", "TT"], // GP 包有明确媒体归原媒体
    ["Organic", "IOS", "paid-other"],
    ["Organic", "PlayTime Fb001", "FB"],
    ["Organic", "Huawei", "OEM"],
    ["Organic", "PlayTime", "free"],
    ["Organic", "Grab", "pending"],
    ["Untrusted Devices", "PlayTime", "free"],
    ["Untrusted Devices", "Googleplay", "paid-other"],
    ["TikTok SAN 2", "PlayTime", "pending"], // 不按前缀猜测
    ["Apple Search Ads", "IOS", "excluded"],
    ["FBN-作废01", "PlayTime", "excluded"],
    ["Oppo Ads", "Deprecated", "excluded"],
  ])("%s × %s → %s", (network, app, channel) => {
    expect(classifyAdjust(network, app)).toBe(channel);
  });
});

describe("日期窗口", () => {
  it("周三出报告：周一至昨日对上周同期，月初至昨日对上月同日", () => {
    expect(computeOverviewWindows("2026-12-22")).toEqual({
      yesterday: { from: "2026-12-22", to: "2026-12-22" },
      dayBefore: { from: "2026-12-21", to: "2026-12-21" },
      week: { from: "2026-12-21", to: "2026-12-22" },
      prevWeek: { from: "2026-12-14", to: "2026-12-15" },
      month: { from: "2026-12-01", to: "2026-12-22" },
      prevMonth: { from: "2026-11-01", to: "2026-11-22" },
    });
  });

  it("周一出报告为完整上周；1 号出报告为完整上月；上月天数不足截到月末", () => {
    expect(computeOverviewWindows("2026-12-20")).toMatchObject({
      week: { from: "2026-12-14", to: "2026-12-20" }, prevWeek: { from: "2026-12-07", to: "2026-12-13" },
    });
    expect(computeOverviewWindows("2026-12-31").prevMonth).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(computeOverviewWindows("2027-01-15").prevMonth).toEqual({ from: "2026-12-01", to: "2026-12-15" });
  });
});

describe("汇总与渲染", () => {
  const D = "2026-12-22";
  const overview = assembleChannelOverview(D, [
    fact(D, "Oppo Ads", "Oppo", 100, 20, 10),
    fact("2026-12-15", "Oppo Ads", "Oppo", 200, 10, 10),
    fact(D, "Organic", "IOS", 7, 6, 5),
    fact(D, "Organic", "PlayTime", 1000, 90, 80),
    fact(D, "Google Ads ACI", "PlayTime", 999, 999, 999), // Adjust 的 H5 不计入
    fact(D, "Organic", "Grab", 3, 2, 1), // 暂挂
    fact(D, "TikTok SAN", "PlayTime", 50, 5, 0), // 60 天无首充，不统计
  ], [
    { statDate: D, campaignName: "XC-A", installs: 0, registers: 15, firstDeposits: 10 },
    { statDate: D, campaignName: "XC-B", installs: 0, registers: 25, firstDeposits: 20 },
    { statDate: "2026-11-10", campaignName: "XC-A", installs: 500, registers: 40, firstDeposits: 30 },
  ]);
  const row = (label: string) => overview.rows.find((r) => r.label === label)!;

  it("固定十行；Paid 含未单列来源，Total = Paid + Organic + GP包-Organic", () => {
    expect(overview.rows.map((r) => r.label)).toEqual(["Paid", "OEM", "DSP", "FB", "TT", "Google Ads-H5", "Google Ads-App", "Organic", "GP包-Organic", "Total"]);
    expect(row("Google Ads-H5").yesterday).toEqual({ installs: 0, registers: 40, firstDeposits: 30 });
    expect(row("TT").yesterday.installs).toBe(0);
    expect(row("Paid").yesterday).toEqual({ installs: 107, registers: 66, firstDeposits: 45 });
    expect(row("Organic").yesterday).toEqual({ installs: 1000, registers: 90, firstDeposits: 80 });
    expect(row("Total").yesterday).toEqual({ installs: 1107, registers: 156, firstDeposits: 125 });
    expect(overview.pending.names).toEqual(["Organic × Grab"]);
  });

  it("子项：network 或 Campaign，按本月首充排序，相加等于渠道合计；Paid 无直接子项", () => {
    const names = (label: string) => row(label).items.map((i) => i.name);
    expect(names("OEM")).toEqual(["Oppo Ads"]);
    expect(names("Google Ads-H5")).toEqual(["XC-B", "XC-A"]);
    expect(names("Paid")).toEqual([]);
    // 不属于六个渠道的付费来源单独成组，与六个渠道相加等于 Paid
    expect(overview.paidOther.items.map((i) => i.name)).toEqual(["Organic（iOS 自然量）"]);
    const paidParts = [...overview.rows.filter((r) => r.kind === "sub"), overview.paidOther];
    for (const m of ["installs", "registers", "firstDeposits"] as const) {
      expect(paidParts.reduce((n, r) => n + r.month[m], 0)).toBe(row("Paid").month[m]);
    }
    expect(names("Organic")).toEqual(["Organic"]);
    expect(names("TT")).toEqual([]);
    expect(names("Total")).toEqual([]);
    for (const r of overview.rows.filter((x) => x.kind === "sub" || x.kind === "organic")) {
      expect(r.items.reduce((n, i) => n + i.month.firstDeposits, 0)).toBe(r.month.firstDeposits);
    }
  });

  it("GP包-Organic：与 Paid、Organic 平级，不含在 Organic 内；三者相加等于 Total", () => {
    const o = assembleChannelOverview(D, [
      fact(D, "Organic", "PlayTime", 1000, 50, 40),
      fact(D, "Organic", "ptgaminglite", 300, 20, 10),
      fact(D, "Organic", "Googleplay", 5, 1, 1),
      fact(D, "Google Organic Search", "Googleplay", 7, 2, 2), // 付费，不进 GP包-Organic
    ], []);
    const get = (label: string) => o.rows.find((r) => r.label === label)!;
    expect(get("GP包-Organic").yesterday).toEqual({ installs: 305, registers: 21, firstDeposits: 11 });
    expect(get("Organic").yesterday).toEqual({ installs: 1000, registers: 50, firstDeposits: 40 });
    expect(get("Organic").items.map((i) => [i.name, i.yesterday.installs])).toEqual([["Organic", 1000]]);
    expect(get("GP包-Organic").items.map((i) => [i.name, i.yesterday.installs])).toEqual([["ptgaminglite", 300], ["Googleplay", 5]]);
    expect(get("Paid").yesterday.installs).toBe(7);
    expect(get("Total").yesterday.installs).toBe(1312);
    expect(o.daily.at(-1)!.installs).toBe(1312);
    expect(renderChannelOverviewHtml(o)).toContain('<tr class="gpOrganic"><th scope="row">GP包-Organic</th>');
  });

  it("每日合计：本月 1 号至昨日，不含未匹配来源，相加等于 Total 本月；PDF 在表格上方画三条折线", () => {
    expect(overview.daily.map((d) => d.date)).toEqual(listDates({ from: "2026-12-01", to: D }));
    for (const m of ["installs", "registers", "firstDeposits"] as const) {
      expect(overview.daily.reduce((n, d) => n + d[m], 0)).toBe(row("Total").month[m]);
    }
    const html = renderChannelDetailHtml(overview);
    expect(html.indexOf("<svg")).toBeLessThan(html.indexOf("<table>"));
    for (const label of ["安装 1,107", "注册 156", "首充 125"]) expect(html).toContain(`>${label}</text>`);
  });

  it("详细数据 PDF：表头与总体情况图一致，各渠道块下带子项，名称转义", () => {
    const o = assembleChannelOverview(D, [], [{ statDate: D, campaignName: "A<b>&C", installs: 200, registers: 1, firstDeposits: 1 }]);
    const html = renderChannelDetailHtml(o);
    const head = (h: string) => h.match(/<thead>[\s\S]*?<\/thead>/)![0];
    expect(head(html)).toBe(head(renderChannelOverviewHtml(o)));
    // 第一层 Paid / Organic / Total，第二层为 Paid 之后的六个渠道与 iOS
    expect([...html.matchAll(/<tbody class="(\w+)">/g)].map((m) => m[1])).toEqual(["paid", ...Array(7).fill("sub"), "organic", "gpOrganic", "total"]);
    expect(html).toContain('<tr class="item"><th scope="row">A&lt;b&gt;&amp;C<small>Google Ads-H5</small></th>');
    const detail = renderChannelDetailHtml(overview);
    expect(detail).not.toContain("未匹配来源");
    expect(renderChannelOverviewHtml(overview)).not.toContain('<th scope="row">iOS</th>');
  });

  it("详细数据 PDF：昨日安装不足 200 的子项（含 Google Ads-H5）只隐藏不影响合计，第一、二层始终显示", () => {
    const o = assembleChannelOverview(D, [
      fact(D, "Oppo Ads", "Oppo", 200, 2, 2),
      fact(D, "Vivo Ads", "Vivo", 199, 1, 1),
      fact("2026-12-01", "Vivo Ads", "Vivo", 5000, 0, 0), // 只看昨日，本月再多也隐藏
      fact(D, "Organic", "IOS", 300, 1, 1),
    ], [
      { statDate: D, campaignName: "XC-A", installs: 0, registers: 9, firstDeposits: 9 },
      { statDate: D, campaignName: "XC-B", installs: 250, registers: 1, firstDeposits: 1 },
    ]);
    const oem = o.rows.find((r) => r.label === "OEM")!;
    expect(oem.items.map((i) => [i.name, isItemVisible(i)])).toEqual([["Oppo Ads", true], ["Vivo Ads", false]]);
    const html = renderChannelDetailHtml(o);
    expect([...html.matchAll(/<tr class="item"><th scope="row">(.*?)<small>/g)].map((m) => m[1])).toEqual(["Oppo Ads", "XC-B", "Organic（iOS 自然量）"]);
    expect([...html.matchAll(/<tr class="head"><th scope="row">(.*?)<\/th>/g)].map((m) => m[1])).toEqual(
      ["Paid", "OEM", "DSP", "FB", "TT", "Google Ads-H5", "Google Ads-App", "iOS", "Organic", "GP包-Organic", "Total"]);
    // OEM 合计仍含被隐藏的 Vivo Ads：昨日 200 + 199，本月再加 5000
    const head = html.match(/<th scope="row">OEM<\/th>.*?<\/tr>/)![0];
    expect(head).toContain("<b>399</b>");
    expect(head).toContain("<b>5,399</b>");
  });

  it("详细数据 PDF：Organic 渠道只列 web 与 apk（即 Organic），合计不变，其他渠道的 Organic 不改名", () => {
    const o = assembleChannelOverview(D, [
      fact(D, "web", "PlayTime", 900, 5, 5),
      fact(D, "Organic", "PlayTime", 800, 4, 4),
      fact(D, "Untrusted Devices", "PlayTime", 700, 3, 3),
      fact(D, "Organic", "Oppo", 600, 2, 2),
    ], []);
    const html = renderChannelDetailHtml(o);
    const items = [...html.matchAll(/<tr class="item"><th scope="row">(.*?)<small>(.*?)<\/small>/g)].map((m) => `${m[2]}:${m[1]}`);
    expect(items).toEqual(["OEM:Organic", "Organic:web", "Organic:apk"]);
    expect(html.match(/<tbody class="organic">.*?<\/tr>/)![0]).toContain("<b>2,400</b>");
  });

  it("上升绿、下降红、持平与无基数为灰；图中不带文字说明", () => {
    const html = renderChannelOverviewHtml(overview);
    const oem = html.match(/<th scope="row">OEM<\/th>.*?<\/tr>/)![0];
    expect(oem).toContain('<span class="d down">▼ 50.0%</span>');
    expect(oem).toContain('<span class="d up">▲ 100.0%</span>');
    expect(oem).toContain('<span class="d none">0.0%</span>');
    expect(oem).toContain('<span class="d none">—</span>');
    expect(html).not.toContain('class="notes"');
  });
});

describe("Lark 文字综述", () => {
  const D = "2026-12-22";
  const P = "2026-12-21";

  it("Total / Organic / GP包-Organic / Paid 昨日较前日，持平与前日为 0 单独表述；下面按指标说明升降原因", () => {
    const o = assembleChannelOverview("2026-12-01", [
      fact("2026-12-01", "Organic", "PlayTime", 1100, 50, 30),
      fact("2026-11-30", "Organic", "PlayTime", 1000, 100, 30),
      fact("2026-12-01", "Oppo Ads", "Oppo", 100, 10, 5),
      fact("2026-11-30", "Oppo Ads", "Oppo", 200, 10, 0),
      fact("2026-12-01", "Organic", "ptgaminglite", 8, 0, 1),
      fact("2026-11-30", "Organic", "ptgaminglite", 5, 0, 1),
    ], []);
    expect(overviewSummaryText(o).split("\n")).toEqual([
      "昨日（12/1）较前日（11/30）：",
      "Total：安装 1,208（↑0.2%），注册 60（↓45.5%），首充 36（↑16.1%）",
      "Organic：安装 1,100（↑10.0%），注册 50（↓50.0%），首充 30（持平）",
      "  · 安装上升是因为 apk 上升 10.0%",
      "  · 注册下降是因为 apk 下降 50.0%",
      "GP包-Organic：安装 8（↑60.0%），注册 0（前日为 0），首充 1（持平）",
      "  · 安装上升是因为 ptgaminglite 上升 60.0%",
      "Paid：安装 100（↓50.0%），注册 10（持平），首充 5（前日为 0）",
      "  · 安装下降是因为 Oppo Ads 下降 50.0%",
      "  · 首充上升是因为 Oppo Ads 新增 5",
    ]);
  });

  it("升降原因：只列与大类同向的，最多 3 个，按增减数量排序；厂商 Organic 注明 OEM", () => {
    const pair = (network: string, app: string, before: number, after: number) => [fact(P, network, app, before, 0, 1), fact(D, network, app, after, 0, 1)];
    const o = assembleChannelOverview(D, [
      ...pair("Oppo Ads", "Oppo", 1000, 1500),
      ...pair("Organic", "Oppo", 1000, 1300),
      ...pair("Vivo Ads", "Vivo", 1000, 1200),
      ...pair("Xiaomi Ads", "Xiaomi", 1000, 1100), // 第 4 名不列
      ...pair("TikTok SAN", "PlayTime", 1000, 900),
      ...pair("unity-ios", "IOS", 1000, 990), // 不足前日合计的 0.5%
    ], []);
    expect(overviewSummaryText(o)).toContain("\n  · 安装上升是因为 Oppo Ads 上升 50.0%、OEM Organic 上升 30.0%、Vivo Ads 上升 20.0%");
    expect(overviewSummaryText(o)).not.toContain("TikTok SAN");
  });

  it("升降原因：小渠道百分比再大也不列；都不足门槛时取影响最大的一个", () => {
    const pair = (network: string, before: number, after: number) => [fact(P, network, "PlayTime", before, 0, 1), fact(D, network, "PlayTime", after, 0, 1)];
    const small = overviewSummaryText(assembleChannelOverview(D, [...pair("web", 100000, 90000), ...pair("Organic", 100, 10)], []));
    expect(small).toContain("\n  · 安装下降是因为 web 下降 10.0%\n");
    const tiny = overviewSummaryText(assembleChannelOverview(D, [...pair("web", 100000, 99700), ...pair("Organic", 10000, 9900)], []));
    expect(tiny).toContain("\n  · 安装下降是因为 web 下降 0.3%\n");
  });

  it("Google Ads-H5 的各 Campaign 合为一个渠道，文末不带说明", () => {
    const h5 = (statDate: string, campaignName: string, firstDeposits: number) => ({ statDate, campaignName, installs: 0, registers: 0, firstDeposits });
    const down = overviewSummaryText(assembleChannelOverview(D, [], [h5(P, "A", 100), h5(P, "B", 50), h5(D, "A", 40), h5(D, "B", 20)]));
    expect(down).toContain("  · 首充下降是因为 Google Ads-H5 下降 60.0%");
    expect(down.split("\n").at(-1)).toBe("  · 首充下降是因为 Google Ads-H5 下降 60.0%");
  });
});

describe("取数", () => {
  beforeEach(() => mocks.prisma.$queryRawUnsafe.mockReset());
  const dates = [...listDates({ from: "2026-11-01", to: "2026-11-22" }), ...listDates({ from: "2026-12-01", to: "2026-12-22" })];
  const adjust = dates.map((d) => fact(d, "Organic", "PlayTime", 1, 1, 1));
  const google = dates.map((statDate) => ({ statDate, campaignName: "XC-A", installs: 0, registers: 1, firstDeposits: 1 }));

  it("数据齐全时出图；任一来源缺日期时报错并给出补数命令", async () => {
    mocks.prisma.$queryRawUnsafe.mockResolvedValueOnce(adjust).mockResolvedValueOnce(google);
    expect((await loadChannelOverview("2026-12-22")).rows).toHaveLength(10);
    // 回看 60 天早于上月 1 号时，取更早的一天
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[0]!.slice(1)).toEqual(["2026-10-24", "2026-12-22"]);

    mocks.prisma.$queryRawUnsafe.mockResolvedValueOnce(adjust.slice(0, -1)).mockResolvedValueOnce(google);
    await expect(loadChannelOverview("2026-12-22")).rejects.toThrow(/Adjust 应用包日表 缺 1 天数据.*--app-only/);
    mocks.prisma.$queryRawUnsafe.mockResolvedValueOnce(adjust).mockResolvedValueOnce(google.slice(0, -1));
    await expect(loadChannelOverview("2026-12-22")).rejects.toThrow(/Google Ads 事件表 缺 1 天数据/);
  });
});
