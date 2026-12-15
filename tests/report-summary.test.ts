/**
 * 报告综述（大模型）单测：模型输入构造、输出清洗与数字校验、重试、失败 / 超时 / 空报表时的规则兜底。
 * 模型调用通过注入的 complete 函数模拟，不访问网关。
 */
import { describe, expect, it, vi } from "vitest";
import { assembleDailyReport, buildOverview } from "@/lib/server/reports/daily-report-core";
import { buildSummaryPrompt, checkSummary, ruleSummary, summarizeReport, type CompleteFn } from "@/lib/server/reports/report-summary";

const camps = [
  { key: "A", name: "XC-PMAX", subtitle: "PMax · 1" },
  { key: "B", name: "同名", subtitle: "Video · 2" },
  { key: "C", name: "同名", subtitle: "Video · 3" },
];
const report = assembleDailyReport("2026-12-13", camps, [
  { statDate: "2026-11-20", key: "A", installs: 500, registers: 100, firstDeposits: 1000, cost: 1000 },
  { statDate: "2026-12-05", key: "A", installs: 400, registers: 300, firstDeposits: 4321, cost: 2000 },
  { statDate: "2026-11-21", key: "B", installs: 10, registers: 10, firstDeposits: 50, cost: 50 },
  { statDate: "2026-12-06", key: "B", installs: 5, registers: 5, firstDeposits: 10, cost: 80 },
  { statDate: "2026-12-07", key: "C", installs: 1, registers: 0, firstDeposits: 0, cost: 20 },
]);
const prompt = buildSummaryPrompt("Google Ads 投放日报", report, {});
const GOOD = "首充 4,331（+312.5%）主要来自 XC-PMAX（4,321，+332.1%），贡献高度集中；同名 [Video · 2] 首充 10（-80.0%）明显下滑，需关注该计划投放效果与素材。";

describe("模型输入", () => {
  it("含标题、周期、规则事实与明细（重名附副标题，含花费）", () => {
    expect(prompt).toContain("报告：Google Ads 投放日报");
    expect(prompt).toContain("统计周期：2026-11-30 ~ 2026-12-13（近 14 天），对比 2026-11-16 ~ 2026-11-29");
    for (const line of buildOverview(report, {})) expect(prompt).toContain(`- ${line}`);
    expect(prompt).toContain("- XC-PMAX：首充 4,321（+332.1%），安装 400（-20.0%），注册 300（+200.0%），花费 $2,000（+100.0%）");
    expect(prompt).toContain("- 同名 [Video · 2]：首充 10（-80.0%）");
    expect(prompt).toContain("- 同名 [Video · 3]：首充 0（无对比）");
  });

  it("无花费版式（Adjust）不含花费，单位为渠道", () => {
    const p = buildSummaryPrompt("Adjust 投放日报", report, { unitLabel: "渠道", costMetrics: false });
    expect(p).toContain("渠道明细（按首充排序");
    expect(p).not.toContain("花费");
  });
});

describe("输出校验", () => {
  it("通过：清洗 think 标签、Markdown、前缀与换行", () => {
    const res = checkSummary(`<think>先看总量</think>**报告综述：**\n${GOOD.slice(0, 40)}\n${GOOD.slice(40)}`, prompt);
    expect(res).toEqual({ ok: true, text: GOOD });
  });

  it("拒绝输入中不存在的数字（自行换算 / 编造），≤31 的小整数放行", () => {
    const res = checkSummary("首充约 4.3 千，较前期增长 3 倍，XC-PMAX 贡献 99.8%，近 7 天保持高位，12/11 达到峰值需持续关注。", prompt);
    expect(res).toEqual({ ok: false, reason: "综述含输入中不存在的数字：4.3、99.8" });
  });

  it("拒绝过短 / 过长", () => {
    expect(checkSummary("首充大涨。", prompt)).toMatchObject({ ok: false, reason: "综述过短（5 字）" });
    expect(checkSummary("首充".repeat(150), prompt)).toMatchObject({ ok: true });
    expect(checkSummary("首充".repeat(151), prompt)).toMatchObject({ ok: false, reason: "综述过长（302 字）" });
  });
});

describe("summarizeReport", () => {
  it("模型输出合格：source = ai，系统提示要求约 100 字与原样引用数字", async () => {
    const complete = vi.fn<CompleteFn>(async () => GOOD);
    const res = await summarizeReport("Google Ads 投放日报", report, {}, complete);
    expect(res).toEqual({ text: GOOD, source: "ai" });
    expect(complete).toHaveBeenCalledTimes(1);
    const [system, user] = complete.mock.calls[0]!;
    expect(system).toContain("80–120 字");
    expect(system).toContain("原样引用");
    expect(user).toBe(prompt);
  });

  it("第一次不合格则重试一次", async () => {
    const complete = vi.fn<CompleteFn>().mockResolvedValueOnce("太短").mockResolvedValueOnce(GOOD);
    const res = await summarizeReport("Google Ads 投放日报", report, {}, complete);
    expect(res.source).toBe("ai");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("两次都失败：规则兜底并给出原因", async () => {
    const complete = vi.fn<CompleteFn>(async () => { throw new Error("HTTP 502"); });
    const res = await summarizeReport("Google Ads 投放日报", report, {}, complete);
    expect(res).toEqual({ text: ruleSummary(report, {}), source: "rule", reason: "模型调用失败：HTTP 502" });
    expect(res.text).toBe(buildOverview(report, {})[0]);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("超时：不再重试，规则兜底", async () => {
    const complete = vi.fn<CompleteFn>((_s, _u, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    const res = await summarizeReport("Google Ads 投放日报", report, {}, complete, 20);
    expect(res).toMatchObject({ source: "rule", reason: "模型调用超时（0s）" });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("空报表不调用模型", async () => {
    const complete = vi.fn<CompleteFn>();
    const res = await summarizeReport("Adjust 投放日报", assembleDailyReport("2026-12-13", [], []), { unitLabel: "渠道" }, complete);
    expect(res).toEqual({ text: "统计周期内没有有数据的渠道。", source: "rule", reason: "无数据" });
    expect(complete).not.toHaveBeenCalled();
  });
});
