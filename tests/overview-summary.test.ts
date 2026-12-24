/**
 * 投放日报文字综述单测：渠道门槛与排序、OEM 按厂商合并、小基数、周 / 月环比、无明显下降，
 * 以及对大模型输出的核对（数字、归属、格式、顺序、遗漏、推测）、重写与规则兜底。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {}, Prisma: {} }));
vi.mock("@/lib/env", () => ({ env: {} }));

import { assembleChannelOverview, type AdjustAppFact } from "@/lib/server/reports/channel-overview";
import { buildSummaryFacts, checkSummaryText, renderFacts, summarizeOverview, summaryTitle } from "@/lib/server/reports/overview-summary";

const D = "2026-12-23"; // 周三
const P = "2026-12-22";
const LAST_WEEK = "2026-12-16";
const fact = (statDate: string, network: string, app: string, firstDeposits: number, installs = 0, registers = 0): AdjustAppFact =>
  ({ statDate, network, app, installs, registers, firstDeposits });
/** 前日 → 昨日 的首存 */
const day = (network: string, app: string, before: number, after: number) => [fact(P, network, app, before), fact(D, network, app, after)];
const facts = (rows: AdjustAppFact[]) => buildSummaryFacts(assembleChannelOverview(D, rows, []));
const section = (f: ReturnType<typeof facts>, title: string) => f.sections.find((s) => s.title.includes(title));
const names = (f: ReturnType<typeof facts>, title: string) => section(f, title)?.blocks.map((b) => b.channel);

describe("挑选要写的内容", () => {
  it("昨日：增减 ≥20 且 ≥10%，或增减 ≥50 才列出，按增减数量排序，最多 4 个", () => {
    const f = facts([
      ...day("web", "PlayTime", 1000, 1300),
      ...day("Oppo Ads", "Oppo", 1000, 1050), // 5%，但增加 50
      ...day("unity-ios", "IOS", 100, 120), // 增加 20，20%
      ...day("TikTok SAN", "IOS", 300, 325), // 增加 25，只有 8.3%
      ...day("FBN-Adatha", "PlayTime", 60, 79), // 31.7%，只增加 19
    ]);
    expect(names(f, "昨日增长")).toEqual(["Organic", "OEM", "DSP"]);
    expect(f.lead).toBe("昨日首存 2,874（+16.8%），其中付费首存 1,574（+7.8%），整体增长主要来自 Organic 及 OEM。");
    expect(section(f, "昨日下降")).toMatchObject({ intro: "昨日暂无明显下降渠道。", blocks: [] });

    const many = facts([
      ...day("web", "PlayTime", 100, 200), ...day("Oppo Ads", "Oppo", 100, 300), ...day("unity-ios", "IOS", 100, 400),
      ...day("TikTok SAN", "IOS", 100, 500), ...day("FBN-Adatha", "PlayTime", 100, 600),
    ]);
    expect(names(many, "昨日增长")).toEqual(["FB", "TT", "DSP", "OEM"]);
  });

  it("OEM 按厂商合并广告、自然量与导入设备后计算；下降未达门槛时作为参照", () => {
    const f = facts([
      ...day("Oppo Ads", "Oppo", 100, 130), ...day("Organic", "Oppo", 50, 60), ...day("Imported devices", "Oppo", 50, 60), // 200 → 250
      ...day("Vivo Brand-Chrome名站", "PlayTime", 40, 60), ...day("Organic", "Vivo", 60, 60), // 按 network 识别厂商：100 → 120
      ...day("unity-ios", "IOS", 1000, 994),
    ]);
    expect(section(f, "昨日增长")!.blocks).toEqual([
      { channel: "OEM", line: "首存 370（+23.3%），较前日增加 70，主要来自 OPPO（+25.0%）、Vivo（+20.0%）" },
    ]);
    expect(section(f, "昨日下降")!.intro).toBe("昨日暂无明显下降渠道，DSP 首存 994（-0.6%），较前日减少 6，整体表现稳定。");
  });

  it("小基数只写增减数量，不写百分比", () => {
    const f = facts([...day("Google Ads ACI", "Googleplay", 1, 64), ...day("Google Ads Search", "IOS", 2, 2), ...day("Organic", "PlayTime", 40, 500)]);
    expect(section(f, "昨日增长")!.blocks).toEqual([
      { channel: "Organic", line: "首存 500，较前日增加 460" }, // 基数 40，但涨幅超过 10 倍
      { channel: "Google Ads-App", line: "首存 66，较前日增加 63，主要来自 Google Ads ACI 增加 63" },
    ]);
  });

  it("安装、注册异常：首存没有同向变化时才补充", () => {
    const f = facts([
      fact(P, "Oppo Ads", "Oppo", 100, 5000, 400), fact(D, "Oppo Ads", "Oppo", 101, 2000, 390),
      fact(P, "web", "PlayTime", 1000, 9000, 900), fact(D, "web", "PlayTime", 500, 1000, 100), // 首存同向下降，不重复说
    ]);
    expect(section(f, "昨日下降")!.blocks.map((b) => `${b.channel}：${b.line}`)).toEqual([
      "Organic：首存 500（-50.0%），较前日减少 500",
      "OEM：安装 2,000（-60.0%），较前日减少 3,000，首存无同向明显变化",
    ]);
  });

  it("周环比：下降注明昨日走势；整体下降但有子渠道增长的列入增长板块；月环比只写重大变化", () => {
    const f = facts([
      fact(LAST_WEEK, "gadmobe-apk", "PlayTime", 1000), fact(P, "gadmobe-apk", "PlayTime", 100), fact(D, "gadmobe-apk", "PlayTime", 200),
      fact(LAST_WEEK, "unity-ios", "IOS", 100), fact(D, "unity-ios", "IOS", 150),
      fact("2026-11-10", "web", "PlayTime", 1000), fact("2026-12-05", "web", "PlayTime", 3000),
      fact("2026-11-10", "Oppo Ads", "Oppo", 1000), fact("2026-12-05", "Oppo Ads", "Oppo", 1200),
    ]);
    expect(section(f, "本周重点关注")!.blocks).toEqual([
      { channel: "DSP", line: "首存本周累计 450，周环比（-59.1%），昨日回升但本周累计仍低于上周同期，主要受 gadmobe-apk（-70.0%）拖累" },
    ]);
    expect(section(f, "本周增长")!.blocks).toEqual([{ channel: "DSP", line: "部分渠道逆势增长，unity-ios（+50.0%）" }]);
    expect(section(f, "月度趋势")!.blocks).toEqual([{ channel: "Organic", line: "首存本月累计 3,000，月环比（+200.0%）" }]);
  });

  it("昨日没有取到 H5 数据：不分析该渠道，不写成下降 100%", () => {
    const h5 = [{ statDate: P, campaignName: "C", installs: 0, registers: 300, firstDeposits: 200 }];
    const o = assembleChannelOverview(D, day("web", "PlayTime", 1000, 1100), h5);
    expect(renderFacts(buildSummaryFacts(o))).toContain("Google Ads-H5：首存 0（-100.0%）");
    expect(renderFacts(buildSummaryFacts({ ...o, h5Missing: true }))).not.toContain("Google Ads-H5");
  });

  it("标题按项目", () => {
    expect(summaryTitle("PT Gaming", "2026-12-23")).toBe("【PT市场投放日报】2026年12月23日");
    expect(summaryTitle("Nustar", "2027-01-05")).toBe("【Nustar市场投放日报】2027年1月5日");
  });
});

describe("核对与兜底", () => {
  const f = facts([
    ...day("web", "PlayTime", 1000, 1500), ...day("Organic", "PlayTime", 1000, 1200),
    ...day("Oppo Ads", "Oppo", 200, 300),
    ...day("TikTok SAN", "IOS", 500, 400),
  ]);
  const good = renderFacts(f);
  const bad = (from: string, to: string) => {
    expect(good).toContain(from);
    const r = checkSummaryText(good.replace(from, to), f);
    return r.ok ? "通过" : r.reason;
  };

  it("规则版与正常改写通过；项目符号与多余空格统一", () => {
    expect(checkSummaryText(good, f)).toEqual({ ok: true, text: good });
    const styled = good.replaceAll("• ", "* ").replace("主要来自 Web（+50.0%）、APK（+20.0%）", "由 **Web**（+50.0%）和 APK（+20.0%）拉动").replace("较前日增加 700，", "较前日增加 700， ");
    const r = checkSummaryText(styled, f);
    expect(r.ok && r.text).toContain("• Organic：首存 2,700（+35.0%），较前日增加 700，由 Web（+50.0%）和 APK（+20.0%）拉动。");
  });

  it("拦截：编造数字、张冠李戴、遗漏、格式不符、推测原因、增删或调换渠道、改动板块", () => {
    expect(bad("较前日增加 700", "较前日增加 710")).toContain("没有的数字 710");
    expect(bad("Web（+50.0%）、APK（+20.0%）", "Web（+20.0%）、APK（+50.0%）")).toContain("对象与事实不符");
    expect(bad("、APK（+20.0%）", "")).toContain("遗漏 APK（+20.0%）");
    expect(bad("首存 2,700（+35.0%）", "首存 2,700，增长 35.0%")).toContain("涨跌幅须写成");
    expect(bad("较前日增加 700", "较前日增加 700，可能与节假日有关")).toContain("不得推测原因");
    expect(bad("• TT：", "• FB：")).toContain("渠道须依次为：TT");
    expect(bad("📉 昨日下降情况", "📉 下降")).toContain("板块标题须依次为");
    // 用了其他渠道的数字
    expect(bad("较前日增加 100", "较前日增加 700")).toContain("没有的数字 700");
  });

  it("不合格时带原因重写；始终不合格、调用失败或超时用规则版", async () => {
    const o = assembleChannelOverview(D, day("web", "PlayTime", 1000, 1500), []);
    const text = renderFacts(buildSummaryFacts(o));
    const retry = vi.fn().mockResolvedValueOnce(text.replace("1,500", "1,600")).mockResolvedValueOnce(text);
    expect(await summarizeOverview(o, retry)).toEqual({ text, source: "ai" });
    expect(retry.mock.calls[1]![1]).toContain("上一稿不合格：总述：出现事实中没有的数字 1600");

    const never = vi.fn().mockResolvedValue("今天数据不错");
    expect(await summarizeOverview(o, never)).toMatchObject({ text, source: "rule" });
    expect(never).toHaveBeenCalledTimes(3);
    expect(await summarizeOverview(o, vi.fn().mockRejectedValue(new Error("网关不可用")))).toMatchObject({ source: "rule", reason: "模型调用失败：网关不可用" });
    const hang = (_s: string, _u: string, signal: AbortSignal) => new Promise<string>((_, no) => { signal.addEventListener("abort", () => no(new Error("aborted"))); });
    expect(await summarizeOverview(o, hang, 20)).toMatchObject({ text, source: "rule", reason: expect.stringContaining("超时") });
  });
});
