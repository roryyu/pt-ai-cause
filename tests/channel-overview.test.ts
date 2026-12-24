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
  renderChannelOverviewHtml,
  type AdjustAppFact,
} from "@/lib/server/reports/channel-overview";
import { isItemVisible, renderChannelDetailHtml } from "@/lib/server/reports/channel-detail-report";
import { classifyForProject } from "@/lib/server/reports/project-channel-rules";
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
    ["Google Organic Search", "Googleplay", "Google Ads-App"],
    ["Google Organic Search", "PtgamingGoogleplayLite", "Google Ads-App"],
    ["Google Organic Search", "ptgaminglite", "Google Ads-App"],
    ["Google Organic Search", "PlayTime", "pending"], // 规则表只列三个 GP 包
    ["web", "Googleplay", "paid-other"], // GP 包默认免费来源改计付费
    ["不认识的渠道", "ptgaminglite", "paid-other"],
    ["TikTok SAN", "Googleplay", "TT"], // GP 包有明确媒体归原媒体
    ["Organic", "IOS", "iOS"],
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

describe("其他项目的归类规则", () => {
  it.each([
    ["Nustar", "Google Ads H5 -Inhouse", "nustar", "adjust-h5"],
    ["Nustar", "Google Ads ACI", "ios", "Google Ads-App"],
    ["Nustar", "Google Ads ACI", "Googleplay", "Google Ads-App"],
    ["Nustar", "Organic", "Googleplay", "gp-organic"],
    ["Nustar", "Untrusted Devices", "Googleplay", "paid-other"],
    ["Nustar", "Organic", "facebook", "FB"],
    ["Nustar", "FB-Adatha03", "facebook", "FB"], // 名称含 DSP 厂商，仍归 FB
    ["Nustar", "Gadmobe3", "dsp", "DSP"],
    ["Nustar", "Vivo Brand-Chrome Site", "nustar", "OEM"],
    ["Nustar", "Tiktok W2A", "nustar", "TT"],
    ["Nustar", "ELI_agent", "nustar", "free"],
    ["Okada", "Operation link", "ok-official", "free"],
    ["Okada", "Organic", "ok-oppo", "OEM"],
    ["FBM", "FBM-OPPO ADS", "fbmplay", "OEM"], // 不因 FB 开头误归 FB
    ["FBM", "Organic", "fbmplay", "free"],
    ["Hann", "Organic", "hannonline-fb-official-1", "free"], // 接替官网包，不算 FB 投放
    ["Hann", "hannonline-fb-official-1", "hannonline-fb-official-1", "free"],
    ["Hann", "Organic", "hannonline-fb-newrochella", "FB"],
    ["Hann", "Organic", "hannonline-官网", "free"],
    ["Hann", "Organic", "hannonline-ios", "iOS"],
    ["Hann", "SC_0911", "hannonline-oppo", "OEM"],
    ["NWR", "NWR Play", "NWR-official", "free"],
    ["NWR", "某新渠道", "NWR-official", "pending"],
    ["NWR", "Viber", "NWR-official", "excluded"],
    ["PT Gaming", "Organic", "PlayTime Fb001", "FB"], // PT Gaming 仍按名单
  ] as const)("%s：%s × %s → %s", (project, network, app, channel) => {
    expect(classifyForProject(project, network, app)).toBe(channel);
  });
});

describe("其他项目的日报", () => {
  const D = "2026-12-22";
  it("H5 取 Google Ads 后台、不计 Adjust 的 H5；没有数据的渠道不显示；Organic 按应用包列出；标题带项目名", () => {
    const o = assembleChannelOverview(D, [
      fact(D, "Google Ads H5 -Inhouse", "nustar", 300, 30, 20),
      fact(D, "Organic", "nustar", 1000, 50, 40),
      fact(D, "Organic", "ios", 3, 0, 0), // 个位数安装：不单列，仍计入 Paid
    ], [{ statDate: D, campaignName: "NS-KW-Com", installs: 0, registers: 70, firstDeposits: 60 }], "Nustar");
    expect(o.rows.map((r) => r.label)).toEqual(["Paid", "Google Ads-H5", "Organic", "Total"]);
    expect(o.rows[0]!.yesterday).toEqual({ installs: 3, registers: 70, firstDeposits: 60 });
    expect(o.rows.at(-1)!.yesterday).toEqual({ installs: 1003, registers: 120, firstDeposits: 100 });
    const pdf = renderChannelDetailHtml(o);
    expect([...pdf.matchAll(/<tr class="item"><th scope="row">(.*?)<small>/g)].map((m) => m[1])).toEqual(["nustar"]); // Campaign 安装不足 200，隐藏
    expect(pdf).toContain("<h1>Nustar 渠道详细数据</h1>");
    expect(pdf).toContain('content: "Nustar 渠道详细数据');
    expect(renderChannelOverviewHtml(o)).toContain("<h1>Nustar 渠道总体情况</h1>");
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

  it("固定十一行；Paid = 七个渠道之和，Total = Paid + Organic + GP包-Organic", () => {
    expect(overview.rows.map((r) => r.label)).toEqual(["Paid", "OEM", "DSP", "FB", "TT", "Google Ads-H5", "Google Ads-App", "iOS", "Organic", "GP包-Organic", "Total"]);
    expect(row("iOS").yesterday).toEqual({ installs: 7, registers: 6, firstDeposits: 5 });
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
    // 七个渠道相加等于 Paid
    expect(names("iOS")).toEqual(["Organic（iOS 自然量）"]);
    const paidParts = overview.rows.filter((r) => r.kind === "sub");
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
    expect(get("Google Ads-App").items.map((i) => i.name)).toEqual(["Google Organic Search"]);
    expect(get("Total").yesterday.installs).toBe(1312);
    expect(o.daily.at(-1)!.installs).toBe(1312);
    expect(renderChannelOverviewHtml(o)).toContain('<tr class="gpOrganic"><th scope="row">GP包-Organic</th>');
  });

  it("GP 包其他付费来源并入 iOS，不影响 Paid 等于各渠道之和", () => {
    const o = assembleChannelOverview(D, [
      fact(D, "Organic", "IOS", 100, 10, 5),
      fact(D, "Untrusted Devices", "ptgaminglite", 3, 1, 1),
    ], []);
    const ios = o.rows.find((r) => r.label === "iOS")!;
    expect(ios.items.map((i) => i.name)).toEqual(["Organic（iOS 自然量）", "Untrusted Devices"]);
    expect(ios.yesterday).toEqual({ installs: 103, registers: 11, firstDeposits: 6 });
    expect(o.rows[0]!.yesterday).toEqual(ios.yesterday);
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
    // 第一层 Paid / Organic / Total，第二层为 Paid 之后的七个渠道
    expect([...html.matchAll(/<tbody class="(\w+)">/g)].map((m) => m[1])).toEqual(["paid", ...Array(7).fill("sub"), "organic", "gpOrganic", "total"]);
    expect(html).toContain('<tr class="item"><th scope="row">A&lt;b&gt;&amp;C<small>Google Ads-H5</small></th>');
    const detail = renderChannelDetailHtml(overview);
    expect(detail).not.toContain("未匹配来源");
    expect(renderChannelOverviewHtml(overview)).toContain('<th scope="row">iOS</th>');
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

describe("取数", () => {
  beforeEach(() => mocks.prisma.$queryRawUnsafe.mockReset());
  const dates = [...listDates({ from: "2026-11-01", to: "2026-11-22" }), ...listDates({ from: "2026-12-01", to: "2026-12-22" })];
  const adjust = dates.map((d) => fact(d, "Organic", "PlayTime", 1, 1, 1));
  const google = dates.map((statDate) => ({ statDate, campaignName: "XC-A", installs: 0, registers: 1, firstDeposits: 1 }));

  it("数据齐全时出图；任一来源缺日期时报错并给出补数命令", async () => {
    mocks.prisma.$queryRawUnsafe.mockResolvedValueOnce(adjust).mockResolvedValueOnce(google);
    expect((await loadChannelOverview("2026-12-22")).rows).toHaveLength(11);
    // 回看 60 天早于上月 1 号时，取更早的一天
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[0]!.slice(1)).toEqual(["2026-10-24", "2026-12-22", "PT Gaming"]);

    // Google Ads 只取本项目的客户账号与转化动作
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[1]!.at(-1)).toEqual(["9418580384", "5815843411", "2496010497"]);
    mocks.prisma.$queryRawUnsafe.mockClear().mockResolvedValueOnce(adjust).mockResolvedValueOnce(google);
    const nustar = await loadChannelOverview("2026-12-22", "Nustar");
    expect(nustar).toMatchObject({ project: "Nustar", h5Missing: false });
    expect(nustar.rows.map((r) => r.label)).toEqual(["Paid", "Google Ads-H5", "Organic", "Total"]);
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[0]!.at(-1)).toBe("Nustar");
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[1]!.slice(3)).toEqual([[], ["Regist"], ["Firstdeposit"], ["3858134141"]]);

    mocks.prisma.$queryRawUnsafe.mockResolvedValueOnce(adjust.slice(0, -1)).mockResolvedValueOnce(google);
    await expect(loadChannelOverview("2026-12-22")).rejects.toThrow(/Adjust 应用包日表 缺 1 天数据.*--app-only/);
    mocks.prisma.$queryRawUnsafe.mockResolvedValueOnce(adjust).mockResolvedValueOnce(google.slice(0, -1));
    await expect(loadChannelOverview("2026-12-22")).rejects.toThrow(/Google Ads 事件表 缺 1 天数据/);
  });

  it("其他项目：本项目没投放的日期不算缺，昨日突然没有时标记；所有账号都没有则为未同步，报错", async () => {
    const all = dates.map((statDate) => ({ statDate }));
    const load = (rows: typeof google, synced: typeof all) => {
      mocks.prisma.$queryRawUnsafe.mockReset().mockResolvedValueOnce(adjust).mockResolvedValueOnce(rows).mockResolvedValueOnce(synced);
      return loadChannelOverview("2026-12-22", "Hann");
    };
    expect((await load(google.slice(5), all)).h5Missing).toBe(false);
    expect((await load(google.slice(0, -1), all)).h5Missing).toBe(true);
    const none = await load([], all); // 没有投放（如 Okada）：不显示该行
    expect(none.h5Missing).toBe(false);
    expect(none.rows.map((r) => r.label)).not.toContain("Google Ads-H5");
    await expect(load(google.slice(0, -1), all.slice(0, -1))).rejects.toThrow(/Google Ads 事件表 缺 1 天数据/);
  });
});
