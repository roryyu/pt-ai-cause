/**
 * 每日报告综述：生成报告后请求大模型写一段约 100 字的综述，突出最值得关注的数据变化。
 *
 * - 输入：规则综述（buildOverview，数字与报表一致）+ 明细行（按首充排序的前 15 行与合并行）。
 * - 校验：清洗 Markdown / 换行后长度须在 30–300 字（提示词要求 ≤120 字，部分模型实际输出 200–300 字，按上限放行）；综述中出现的每个数字都必须原样出现在输入里
 *   （≤31 的小整数除外，如「近 7 天」「12/11」），防止模型自行计算或编造数字。
 * - 兜底：模型调用失败、超时或校验不通过时，改用规则综述第一条（总体指标与变化），报告与 Lark 发送不受影响。
 * 所有模型调用经统一模型网关（lib/server/model-gateway.ts）。
 */
import { buildOverview, type CampaignRow, type DailyReport, type MetricTotals, type ReportMeta } from "./daily-report-core";

/** 综述生成总时限（含一次重试），超时即用规则兜底 */
export const SUMMARY_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 2;
const MIN_CHARS = 30;
const MAX_CHARS = 300;

export type SummaryLayout = Pick<ReportMeta, "unitLabel" | "costMetrics">;

export interface ReportSummary {
  /** 综述正文（一段话） */
  text: string;
  /** ai = 大模型生成；rule = 规则兜底 */
  source: "ai" | "rule";
  /** 兜底原因（source = rule 时） */
  reason?: string;
}

/** 模型调用函数（可注入，便于测试） */
export type CompleteFn = (system: string, user: string, signal: AbortSignal) => Promise<string>;

/** 综述用的模型调用：默认经统一模型网关；按需导入，避免仅渲染 / 测试时触发网关环境变量校验 */
export const completeSummary: CompleteFn = async (system, user, signal) => {
  const { chatCompletion, withModelRequestSignal } = await import("@/lib/server/model-gateway");
  return withModelRequestSignal(signal, () =>
    chatCompletion([{ role: "system", content: system }, { role: "user", content: user }], { maxTokens: 4096 }));
};

const int = (v: number) => Math.round(v).toLocaleString("en-US");
const pct = (r: number | null) => (r === null ? "无对比" : `${r > 0 ? "+" : ""}${(r * 100).toFixed(1)}%`);
const rate = (cur: number, prev: number) => (prev > 0 ? (cur - prev) / prev : null);

const SYSTEM_PROMPT = [
  "你是投放数据分析师，为公司管理层写每日投放报告的综述。要求：",
  "1. 中文，一段话，80–120 字，不超过 120 字；不分点、不用 Markdown、不加标题或前缀；中文与数字、英文名称之间留一个空格。",
  "2. 只挑 2–3 个最值得关注的数据变化（大幅增长或下滑、有花费无产出、贡献过于集中等），说清对象、指标与变化幅度；可用半句话点出需要关注的方向；不要写空泛的收尾套话。",
  "3. 所有数字必须原样引用输入中的数值（保留千分位、货币符号与百分比写法），不得自行计算、换算单位（如「万」）或四舍五入；不得编造输入中没有的信息。",
  "4. 不要复述统计周期和报告范围。",
].join("\n");

/** 明细行一行文字：名称（重名附副标题）+ 首充及变化 + 安装 / 注册（+ 花费） */
function rowLine(name: string, cur: MetricTotals, prev: MetricTotals, fdChange: number | null, withCost: boolean): string {
  const parts = [
    `首充 ${int(cur.firstDeposits)}（${pct(fdChange)}）`,
    `安装 ${int(cur.installs)}（${pct(rate(cur.installs, prev.installs))}）`,
    `注册 ${int(cur.registers)}（${pct(rate(cur.registers, prev.registers))}）`,
  ];
  if (withCost) parts.push(`花费 $${int(cur.cost)}（${pct(rate(cur.cost, prev.cost))}）`);
  return `- ${name}：${parts.join("，")}`;
}

/** 构造模型输入（用户消息） */
export function buildSummaryPrompt(title: string, r: DailyReport, layout: SummaryLayout): string {
  const withCost = layout.costMetrics !== false;
  const unit = layout.unitLabel ?? "Campaign";
  const names = new Map<string, number>();
  for (const row of r.rows) names.set(row.name, (names.get(row.name) ?? 0) + 1);
  const label = (row: CampaignRow) => ((names.get(row.name) ?? 0) > 1 && row.subtitle ? `${row.name} [${row.subtitle}]` : row.name);

  const rows = r.rows.map((row) => rowLine(label(row), row.current, row.previous, row.firstDepositChange, withCost));
  if (r.others) rows.push(rowLine(`其余 ${r.others.count} 个${unit}（合计）`, r.others.current, r.others.previous, r.others.firstDepositChange, withCost));

  const { current, previous } = r.windows;
  return [
    `报告：${title}`,
    `统计周期：${current.from} ~ ${current.to}（近 14 天），对比 ${previous.from} ~ ${previous.to}`,
    "",
    "关键事实：",
    ...buildOverview(r, layout).map((l) => `- ${l}`),
    "",
    `${unit}明细（按首充排序，括号内为较前 14 天变化）：`,
    ...(rows.length ? rows : ["- 无"]),
  ].join("\n");
}

/** 取文本中的数字（去千分位），用于校验综述数字是否出自输入 */
function numbersIn(text: string): string[] {
  return (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, ""));
}

/** 清洗并校验模型输出；不合格返回错误原因 */
export function checkSummary(raw: string, prompt: string): { ok: true; text: string } | { ok: false; reason: string } {
  const text = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/```[a-z]*|```/g, "")
    .replace(/[*#>`]/g, "")
    .replace(/^\s*(报告)?综述[:：]\s*/, "")
    .replace(/\s*\n\s*/g, "")
    .trim();
  const len = [...text].length;
  if (len < MIN_CHARS) return { ok: false, reason: `综述过短（${len} 字）` };
  if (len > MAX_CHARS) return { ok: false, reason: `综述过长（${len} 字）` };
  const allowed = new Set(numbersIn(prompt));
  const unknown = numbersIn(text).filter((n) => !allowed.has(n) && !(Number.isInteger(Number(n)) && Number(n) <= 31));
  if (unknown.length) return { ok: false, reason: `综述含输入中不存在的数字：${[...new Set(unknown)].join("、")}` };
  return { ok: true, text };
}

/** 规则兜底综述：总体指标与变化（规则综述第一条） */
export function ruleSummary(r: DailyReport, layout: SummaryLayout): string {
  return buildOverview(r, layout)[0] ?? "";
}

/** 生成报告综述：大模型优先，失败 / 超时 / 校验不通过时用规则兜底（不抛错） */
export async function summarizeReport(
  title: string,
  r: DailyReport,
  layout: SummaryLayout,
  complete: CompleteFn = completeSummary,
  timeoutMs = SUMMARY_TIMEOUT_MS,
): Promise<ReportSummary> {
  const fallback = (reason: string): ReportSummary => ({ text: ruleSummary(r, layout), source: "rule", reason });
  if (r.campaignCount === 0) return fallback("无数据");

  const prompt = buildSummaryPrompt(title, r, layout);
  const signal = AbortSignal.timeout(timeoutMs);
  let reason = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const checked = checkSummary(await complete(SYSTEM_PROMPT, prompt, signal), prompt);
      if (checked.ok) return { text: checked.text, source: "ai" };
      reason = checked.reason;
    } catch (err) {
      reason = signal.aborted ? `模型调用超时（${Math.round(timeoutMs / 1000)}s）` : `模型调用失败：${err instanceof Error ? err.message : String(err)}`;
    }
    if (signal.aborted) break;
  }
  return fallback(reason);
}
