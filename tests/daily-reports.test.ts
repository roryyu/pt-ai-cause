/**
 * 每日 PDF 报表单测（Google Ads / Adjust 共用内核）：
 * 窗口计算、变化率与 ±20% 着色阈值、报表组装（运行中过滤 / 窗口归属 / 合计 / 全零折叠）、
 * HTML 渲染（转义、着色类名、无花费占位）、两个数据源的取数 SQL、SVG 折线图。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { $queryRawUnsafe: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
vi.mock("@/lib/env", () => ({
  env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" },
}));

import {
  assembleDailyReport,
  buildOverview,
  changeRate,
  computeWindows,
  costPerFirstDeposit,
  listDates,
  renderDailyReportHtml,
  rowTone,
  yesterdayUtc8,
  type ReportMeta,
} from "@/lib/server/reports/daily-report-core";
import { REPORT_EVENT_MAP, loadGoogleAdsDailyReport, renderGoogleAdsDailyReportHtml } from "@/lib/server/reports/google-ads-daily-report";
import { loadAdjustDailyReport, networkSubtitle, renderAdjustDailyReportHtml } from "@/lib/server/reports/adjust-daily-report";
import { niceTicks, renderLineChart } from "@/lib/server/reports/svg-line-chart";

const META: ReportMeta = { title: "测试日报", scopeLabel: "运行中 Campaign", currency: "USD", source: "test", notesHtml: "口径" };

describe("窗口与口径", () => {
  it("近 14 天与再往前 14 天首尾相接、各 14 天", () => {
    const w = computeWindows("2026-12-13");
    expect(w.current).toEqual({ from: "2026-11-30", to: "2026-12-13" });
    expect(w.previous).toEqual({ from: "2026-11-16", to: "2026-11-29" });
    expect(listDates(w.current)).toHaveLength(14);
    expect(listDates(w.previous)).toHaveLength(14);
    expect(() => computeWindows("2026/12/13")).toThrow();
  });

  it("昨天按 UTC+8 计算（UTC 16:30 已是次日）", () => {
    expect(yesterdayUtc8(new Date("2026-12-13T16:30:00Z"))).toBe("2026-12-13");
    expect(yesterdayUtc8(new Date("2026-12-13T15:30:00Z"))).toBe("2026-12-12");
  });

  it("变化率与 ±20% 着色阈值（严格大于）；单个首充花费在无首充或无花费时为空", () => {
    expect(changeRate(120, 100)).toBeCloseTo(0.2);
    expect(rowTone(0.2)).toBe("flat");
    expect(rowTone(0.2001)).toBe("up");
    expect(rowTone(-0.2)).toBe("flat");
    expect(rowTone(-0.2001)).toBe("down");
    expect(changeRate(5, 0)).toBeNull();
    expect(rowTone(null)).toBe("flat");
    expect(costPerFirstDeposit({ cost: 100, firstDeposits: 0 })).toBeNull();
    expect(costPerFirstDeposit({ cost: 0, firstDeposits: 5 })).toBeNull();
    expect(costPerFirstDeposit({ cost: 100, firstDeposits: 8 })).toBe(12.5);
  });
});

describe("报表组装", () => {
  const campaigns = [
    { key: "A", name: "计划A", subtitle: "Search · A" },
    { key: "B", name: "计划<B>", subtitle: "Video · B" },
    { key: "C", name: "沉睡计划", subtitle: "Search · C" },
  ];
  const facts = [
    // A：首充 10 → 13（+30% 绿）
    { statDate: "2026-11-20", key: "A", cost: 100, installs: 5, registers: 8, firstDeposits: 10 },
    { statDate: "2026-12-01", key: "A", cost: 130, installs: 6, registers: 9, firstDeposits: 13 },
    // B：首充 10 → 7（-30% 红）
    { statDate: "2026-11-29", key: "B", cost: 50, installs: 1, registers: 2, firstDeposits: 10 },
    { statDate: "2026-12-13", key: "B", cost: 70, installs: 2, registers: 3, firstDeposits: 7 },
    // C：两个窗口指标全 0 → 折叠
    { statDate: "2026-12-02", key: "C", cost: 0, installs: 0, registers: 0, firstDeposits: 0 },
    // 非运行中 Campaign 与窗口外数据不计入
    { statDate: "2026-12-05", key: "Z", cost: 999, installs: 9, registers: 9, firstDeposits: 9 },
    { statDate: "2026-11-15", key: "A", cost: 999, installs: 9, registers: 9, firstDeposits: 9 },
  ];

  it("按窗口归属、过滤非运行中、按花费排序、全零折叠并计算合计", () => {
    const r = assembleDailyReport("2026-12-13", campaigns, facts, "2026-12-14T02:00:00Z");
    expect(r.rows.map((x) => x.key)).toEqual(["A", "B"]);
    expect(r.inactive).toEqual({ count: 1, names: ["沉睡计划"] });
    expect(r.campaignCount).toBe(3);
    const [a, b] = r.rows as [(typeof r.rows)[number], (typeof r.rows)[number]];
    expect(a.current).toEqual({ installs: 6, registers: 9, firstDeposits: 13, cost: 130 });
    expect(a.previous).toEqual({ installs: 5, registers: 8, firstDeposits: 10, cost: 100 });
    expect(a.tone).toBe("up");
    expect(b.tone).toBe("down");
    expect(r.totals.current).toEqual({ installs: 8, registers: 12, firstDeposits: 20, cost: 200 });
    expect(r.totals.previous.firstDeposits).toBe(20);
    expect(r.totals.tone).toBe("flat");
    // 逐日只覆盖当前窗口 14 天，且仅含运行中 Campaign
    expect(r.daily).toHaveLength(14);
    expect(r.daily.find((d) => d.date === "2026-12-05")!.cost).toBe(0);
    expect(r.daily.find((d) => d.date === "2026-12-13")!.firstDeposits).toBe(7);
  });

  it("超出行数上限：前 N 行保留，其余合并为一行（合计与变化率按合并后计算，总计不变）", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ key: `N${i}`, name: `渠道${i}`, subtitle: "" }));
    const manyFacts = many.flatMap((c, i) => [
      { statDate: "2026-12-01", key: c.key, installs: 10, registers: 10, firstDeposits: 50 - i * 10, cost: 0 },
      { statDate: "2026-11-20", key: c.key, installs: 10, registers: 10, firstDeposits: 10, cost: 0 },
    ]);
    const r = assembleDailyReport("2026-12-13", many, manyFacts, "2026-12-14T02:00:00Z", 2);
    expect(r.rows.map((x) => x.key)).toEqual(["N0", "N1"]);
    expect(r.others).toMatchObject({ count: 3, names: ["渠道2", "渠道3", "渠道4"] });
    expect(r.others!.current.firstDeposits).toBe(30 + 20 + 10);
    expect(r.others!.previous.firstDeposits).toBe(30);
    expect(r.others!.firstDepositChange).toBeCloseTo(1);
    expect(r.others!.tone).toBe("up");
    expect(r.totals.current.firstDeposits).toBe(150);
    expect(r.campaignCount).toBe(5);
    const html = renderDailyReportHtml(r, { ...META, unitLabel: "渠道" });
    expect(html).toContain("其余 3 个渠道（合计）");
    expect(html).toContain("渠道2、渠道3、渠道4");
    expect(assembleDailyReport("2026-12-13", campaigns, facts).others).toBeNull();
  });

  it("HTML 含三部分、着色类名与折叠行，Campaign 名被转义", () => {
    const html = renderDailyReportHtml(assembleDailyReport("2026-12-13", campaigns, facts, "2026-12-14T02:00:00Z"), META);
    expect(html).toContain("安装、注册与首充趋势");
    expect(html).toContain("单个首充花费趋势");
    expect(html).toContain("运行中 Campaign 明细与环比");
    expect(html).toContain('class="tone-up"');
    expect(html).toContain('class="tone-down"');
    expect(html).toContain("其余 1 个 Campaign");
    expect(html).toContain("计划&lt;B&gt;");
    expect(html).not.toContain("计划<B>");
    expect((html.match(/<svg /g) ?? []).length).toBe(2);
  });

  it("全程无花费时第 2 部分显示占位说明而不画图", () => {
    const noCost = facts.map((f) => ({ ...f, cost: 0 }));
    const html = renderDailyReportHtml(assembleDailyReport("2026-12-13", campaigns, noCost), { ...META, noCostHint: "无花费数据" });
    expect(html).toContain('<div class="empty">无花费数据</div>');
    expect((html.match(/<svg /g) ?? []).length).toBe(1);
  });
});

describe("取数 SQL", () => {
  beforeEach(() => mocks.prisma.$queryRawUnsafe.mockReset());

  it("Google：运行中按窗口内最新快照 ENABLED；事件按动作映射聚合 all_conversions；按账户+ID 区分同名", async () => {
    mocks.prisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        { customerId: "1", campaignId: "9", campaignName: "同名", channelType: "SEARCH", currencyCode: "USD" },
        { customerId: "2", campaignId: "9", campaignName: "同名", channelType: "VIDEO", currencyCode: "USD" },
      ])
      .mockResolvedValueOnce([{ statDate: "2026-12-01", customerId: "2", campaignId: "9", cost: 10, installs: 0, registers: 1, firstDeposits: 1 }]);
    const r = await loadGoogleAdsDailyReport("2026-12-13");
    expect(r.currency).toBe("USD");
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ key: "2|9", subtitle: "Video · 9" });
    expect(r.inactive.count).toBe(1);
    const [sql1, ...p1] = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    expect(sql1).toContain("DISTINCT ON (customer_id, campaign_id)");
    expect(sql1).toContain("campaign_status = 'ENABLED'");
    expect(p1).toEqual(["2026-11-30", "2026-12-13"]);
    const [sql2, ...p2] = mocks.prisma.$queryRawUnsafe.mock.calls[1]!;
    expect(sql2).toContain("SUM(all_conversions) FILTER (WHERE action_aliasname = ANY($3::text[]))");
    expect(sql2).toContain("FULL JOIN ev");
    expect(p2).toEqual([
      "2026-11-16",
      "2026-12-13",
      [...REPORT_EVENT_MAP.installAliases],
      [...REPORT_EVENT_MAP.registerActions],
      [...REPORT_EVENT_MAP.firstDepositActions],
    ]);
    expect(renderGoogleAdsDailyReportHtml(r)).toContain("Google Ads 投放日报");
  });

  it("Adjust：按渠道（network）汇总，两次查询都排除名称含 google 的渠道", async () => {
    mocks.prisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        { network: "Chuanyin Ads", campaigns: 12 },
        { network: "Organic", campaigns: 0 },
      ])
      .mockResolvedValueOnce([
        { statDate: "2026-12-01", key: "Chuanyin Ads", installs: 900, registers: 80, firstDeposits: 30, cost: 0 },
        { statDate: "2026-11-20", key: "Chuanyin Ads", installs: 800, registers: 70, firstDeposits: 50, cost: 0 },
        { statDate: "2026-12-02", key: "Organic", installs: 500, registers: 90, firstDeposits: 40, cost: 0 },
      ]);
    const r = await loadAdjustDailyReport("2026-12-13");
    expect(r.rows.map((x) => [x.name, x.subtitle])).toEqual([["Organic", ""], ["Chuanyin Ads", "12 个计划"]]);
    expect(r.rows[1]!.tone).toBe("down");
    for (const [sql] of mocks.prisma.$queryRawUnsafe.mock.calls) {
      expect(sql).toContain("a.network NOT ILIKE '%google%'");
      expect(sql).not.toContain("google_ads_daily");
    }
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[1]![0]).toContain("GROUP BY a.stat_date, a.network");
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[0]!.slice(1)).toEqual(["2026-11-30", "2026-12-13"]);
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[1]!.slice(1)).toEqual(["2026-11-16", "2026-12-13"]);
    const html = renderAdjustDailyReportHtml(r);
    expect(html).toContain("Adjust 投放日报");
    expect(html).toContain("<th style=\"width:40%\">渠道</th>");
    expect(html).toContain("合计（2 个渠道）");
    expect(html).toContain("未接入成本数据");
    // 无花费版式：3 个 KPI、三张独立折线图、表格无花费列
    expect(html).toContain("repeat(3, 1fr)");
    for (const h of ["安装趋势", "注册趋势", "首充趋势"]) expect(html).toContain(h);
    expect(html).not.toContain("kpi-label\">单个首充花费");
    expect(html).not.toContain("单个首充花费趋势");
    expect(html).not.toContain("<th>花费");
    expect(html).not.toContain("币种 USD");
    expect((html.match(/<svg /g) ?? []).length).toBe(3);
    expect(networkSubtitle(0)).toBe("");
  });
});

describe("报告综述 buildOverview", () => {
  const camps = [
    { key: "A", name: "大计划", subtitle: "PMax · 1" },
    { key: "B", name: "同名", subtitle: "Video · 2" },
    { key: "C", name: "同名", subtitle: "Video · 3" },
  ];
  const facts = [
    // A：首充 10 → 40（+300% 绿），花费 100 → 200
    { statDate: "2026-11-20", key: "A", installs: 5, registers: 10, firstDeposits: 10, cost: 100 },
    { statDate: "2026-12-01", key: "A", installs: 5, registers: 20, firstDeposits: 10, cost: 100 },
    { statDate: "2026-12-12", key: "A", installs: 5, registers: 20, firstDeposits: 30, cost: 100 },
    // B：首充 10 → 0（-100% 红），仍有花费
    { statDate: "2026-11-21", key: "B", installs: 1, registers: 1, firstDeposits: 10, cost: 50 },
    { statDate: "2026-12-02", key: "B", installs: 1, registers: 1, firstDeposits: 0, cost: 80 },
    // C：同名不同 Campaign，有花费零首充
    { statDate: "2026-12-03", key: "C", installs: 0, registers: 0, firstDeposits: 0, cost: 20 },
  ];
  const r = assembleDailyReport("2026-12-13", camps, facts, "2026-12-14T02:00:00Z");

  it("有花费：总体、趋势、集中度、±20% 变化、有花费零首充；重名附副标题；英文单位后留空格", () => {
    const lines = buildOverview(r, {});
    expect(lines[0]).toBe("3 个 Campaign 近 14 天合计花费 $300（+100.0%），安装 11（+83.3%），注册 41（+272.7%），首充 40（+100.0%）；单个首充花费 $7.50（0.0%）。");
    // 当前窗口 11-30~12-13：前 7 天首充 10（12-01）→ 日均 1；后 7 天 30（12-12）→ 日均 4；峰值 12/12
    expect(lines[1]).toBe("首充近 7 天日均 4，较此前 7 天日均 1 +200.0%；单日峰值 12/12（30）。");
    expect(lines[2]).toBe("首充主要来自 大计划（40，100%）；花费最高的是 大计划（$200，67%）。");
    expect(lines[3]).toBe("首充增幅超过 20%：大计划（+300.0%）；降幅超过 20%：同名 [Video · 2]（-100.0%）。");
    expect(lines[4]).toBe("2 个 Campaign 有花费但无首充，合计 $100：同名 [Video · 2]（$80）、同名 [Video · 3]（$20）。");
    expect(lines).toHaveLength(5);
  });

  it("无花费版式（Adjust）：不出现花费，中文单位不加空格；变化均在 ±20% 内时给出说明；空报表一句话", () => {
    const flat = assembleDailyReport("2026-12-13", [{ key: "W", name: "web", subtitle: "" }], [
      { statDate: "2026-11-20", key: "W", installs: 100, registers: 10, firstDeposits: 10, cost: 0 },
      { statDate: "2026-12-05", key: "W", installs: 110, registers: 11, firstDeposits: 11, cost: 0 },
    ]);
    const lines = buildOverview(flat, { unitLabel: "渠道", costMetrics: false });
    expect(lines[0]).toBe("1 个渠道近 14 天合计安装 110（+10.0%），注册 11（+10.0%），首充 11（+10.0%）。");
    expect(lines.join("")).not.toContain("花费");
    expect(lines.at(-1)).toBe("列表中各渠道首充变化均在 ±20% 以内。");
    expect(buildOverview(assembleDailyReport("2026-12-13", [], []), { unitLabel: "渠道" })).toEqual(["统计周期内没有有数据的渠道。"]);
  });

  it("综述渲染在 PDF 第 1 页：传入的综述（HTML 转义），缺省用规则综述第一条", () => {
    const html = renderDailyReportHtml(r, { ...META, summary: "首充 <大涨> & 值得关注" });
    expect(html).toContain('<div class="overview"><div class="ov-title">报告综述</div><p>首充 &lt;大涨&gt; &amp; 值得关注</p></div>');
    expect(html.indexOf("报告综述")).toBeLessThan(html.indexOf('class="kpis"'));
    expect(renderDailyReportHtml(r, META)).toContain(`<p>${buildOverview(r, {})[0]!.replace(/&/g, "&amp;")}</p>`);
  });
});

describe("SVG 折线图", () => {
  it("刻度取整且覆盖最大值", () => {
    expect(niceTicks(2300)).toEqual([0, 500, 1000, 1500, 2000, 2500]);
    expect(niceTicks(0)).toEqual([0, 1]);
  });

  it("null 断开折线、末点标签互不重叠", () => {
    const svg = renderLineChart({
      labels: ["a", "b", "c"],
      series: [
        { name: "x", color: "#111", values: [1, null, 100] },
        { name: "y", color: "#222", values: [1, 2, 99] },
      ],
    });
    // x 断成两段 → 2 条 path；y 一条
    expect((svg.match(/<path /g) ?? []).length).toBe(3);
    const labelYs = [...svg.matchAll(/<text x="[\d.]+" y="([\d.]+)" dy="3.5" class="endlabel"/g)].map((m) => Number(m[1]));
    expect(labelYs).toHaveLength(2);
    expect(Math.abs(labelYs[0]! - labelYs[1]!)).toBeGreaterThanOrEqual(12);
  });
});
