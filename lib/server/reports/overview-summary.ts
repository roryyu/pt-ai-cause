/**
 * 投放日报文字综述：规则选出要写的内容，大模型成文
 *
 * 1. buildSummaryFacts：按门槛挑渠道、按首存增减数量排序、下钻子渠道（OEM 按厂商合并），得到分板块的事实
 * 2. 大模型按固定板块把事实写成综述
 * 3. checkSummaryText：逐板块、逐行核对渠道、顺序、数字与涨跌幅，不符则把原因告诉模型重写
 * 4. 超时或多次不符时改用规则版（renderFacts，同样的板块与数字），日报照常发送
 * 图与 PDF 中的「首充」在综述里称「首存」，指同一指标。
 */
import { PT_GAMING, type AdjustProject } from "@/lib/server/integrations/adjust-projects";
import { normalizeName } from "./adjust-channel-rules";
import type { ChannelOverview, OverviewItem, OverviewRow, WindowCounts } from "./channel-overview";
import { completeSummary, type CompleteFn, type ReportSummary } from "./report-summary";

/** 生成总时限（含重写） */
export const OVERVIEW_SUMMARY_TIMEOUT_MS = 90_000;
const MAX_ATTEMPTS = 3;
const MAX_CHARS = 1200;

/** 单个板块最多列几个总渠道 / 每个渠道最多列几个子渠道 */
const MAX_CHANNELS = 4;
const MAX_SUBS = 4;
/** 子渠道增减不足此值不列，避免零碎 */
const MIN_SUB_DIFF = 10;
/** 上期首存低于此值，或涨幅达到 10 倍，视为小基数：只写增减数量，不写百分比 */
const LOW_BASE = 30;
const HUGE_RATE = 10;
/** 月环比只写重大变化：涨跌幅与占上月同期总首存的比例都要达到 */
const MONTH_MIN_RATE = 0.5;
const MONTH_MIN_SHARE = 0.05;
const MAX_MONTH_CHANNELS = 2;
/** 安装、注册异常：涨跌幅达到 30% 且数量足够大，而首存没有同向的明显变化 */
const ANOMALY_RATE = 0.3;
const ANOMALY_MIN = { installs: 500, registers: 50 } as const;

type Period = "day" | "week" | "month";
const PERIOD_KEYS = { day: ["yesterday", "dayBefore"], week: ["week", "prevWeek"], month: ["month", "prevMonth"] } as const;

/** 一条事实：某渠道在某板块的一行 */
interface Block {
  channel: string;
  line: string;
}
interface Section {
  title: string;
  /** 板块开头的固定说明，如无明显下降 */
  intro?: string;
  blocks: Block[];
}
export interface SummaryFacts {
  lead: string;
  sections: Section[];
}

const int = (v: number) => Math.round(v).toLocaleString("en-US");
/** 显示用整数之差，保证与正文中的数字对得上（Google Ads 转化数含小数） */
const diffOf = (cur: number, prev: number) => Math.round(cur) - Math.round(prev);

interface Change {
  cur: number;
  prev: number;
  diff: number;
  /** 涨跌比例；上期为 0 时为 null */
  rate: number | null;
}
function changeOf(w: WindowCounts, period: Period, metric: "installs" | "registers" | "firstDeposits" = "firstDeposits"): Change {
  const [a, b] = PERIOD_KEYS[period];
  const cur = w[a][metric];
  const prev = w[b][metric];
  return { cur, prev, diff: diffOf(cur, prev), rate: prev > 0 ? (cur - prev) / prev : null };
}

/** （+14.5%）；小基数或无基数返回空串 */
function pctText(c: Change): string {
  if (c.rate === null || c.prev < LOW_BASE || c.rate >= HUGE_RATE) return "";
  const v = (c.rate * 100).toFixed(1);
  return Number(v) === 0 ? "（+0.0%）" : `（${c.rate > 0 ? "+" : ""}${v}%）`;
}
const moveText = (c: Change) => `${c.diff >= 0 ? "增加" : "减少"} ${int(Math.abs(c.diff))}`;

/** 重点分析门槛：首存增减 ≥20 且涨跌幅 ≥10%，或增减 ≥50。上期为 0 时只看数量 */
const isKeyChange = (c: Change) => Math.abs(c.diff) >= 50 || (Math.abs(c.diff) >= 20 && (c.rate === null || Math.abs(c.rate) >= 0.1));
/** 周环比量级大，涨跌幅必须达到 10% 才算显著 */
const isWeekChange = (c: Change) => Math.abs(c.diff) >= 20 && (c.rate === null || Math.abs(c.rate) >= 0.1);

const byDiff = <T extends { c: Change }>(a: T, b: T) => Math.abs(b.c.diff) - Math.abs(a.c.diff);

/** 渠道的子项及展示名。H5 的 Campaign 与 iOS 自然量不下钻 */
function subsOf(o: ChannelOverview, r: OverviewRow): OverviewItem[] {
  if (r.label === "Google Ads-H5" || r.label === "iOS") return [];
  if (r.label === "OEM") return o.oemVendors;
  // 只有一个子项时与渠道本身重复
  if (r.items.length < 2) return [];
  return r.items.map((i) => {
    const name = normalizeName(i.name);
    if (r.kind === "organic" && o.project === PT_GAMING) return { ...i, name: name === "organic" ? "APK" : name === "web" ? "Web" : i.name };
    return name === "organic" ? { ...i, name: `${r.label} 自然量` } : i;
  });
}

/** 与渠道同方向的主要子渠道，如「OPPO（+27.9%）、小米（+25.9%）」；小基数写增减数量 */
function subText(subs: OverviewItem[], period: Period, sign: number, min: number, max = MAX_SUBS): string {
  return subs
    .map((i) => ({ name: i.name, c: changeOf(i, period) }))
    .filter((s) => s.c.diff * sign >= min)
    .sort(byDiff)
    .slice(0, max)
    .map((s) => `${s.name}${pctText(s.c) || ` ${moveText(s.c)}`}`)
    .join("、");
}
const contribution = (o: ChannelOverview, r: OverviewRow, period: Period, c: Change) => {
  const text = subText(subsOf(o, r), period, Math.sign(c.diff), Math.max(MIN_SUB_DIFF, Math.abs(c.diff) * 0.05));
  return text ? `，主要${c.diff > 0 ? "来自" : "受"} ${text}${c.diff > 0 ? "" : "拖累"}` : "";
};

/** 选出要写的内容 */
export function buildSummaryFacts(o: ChannelOverview): SummaryFacts {
  const row = (label: string) => o.rows.find((r) => r.label === label)!;
  // 昨日没有取到 H5 数据时不分析该渠道，避免把没同步写成下降 100%
  const channels = o.rows.filter((r) => r.kind !== "paid" && r.kind !== "total" && !(o.h5Missing && r.label === "Google Ads-H5"));
  const ranked = (period: Period) => channels.map((r) => ({ r, c: changeOf(r, period) })).sort(byDiff);

  // ── 总述 ──
  const day = ranked("day");
  const total = changeOf(row("Total"), "day");
  const paid = changeOf(row("Paid"), "day");
  const sign = Math.sign(total.diff);
  const main = day.filter((x) => x.c.diff * sign > 0 && isKeyChange(x.c)).slice(0, 2).map((x) => x.r.label);
  const lead = `昨日首存 ${int(total.cur)}${pctText(total)}，其中付费首存 ${int(paid.cur)}${pctText(paid)}`
    + (main.length ? `，整体${sign > 0 ? "增长" : "下降"}主要来自 ${main.join(" 及 ")}。` : "。");

  // ── 昨日 ──
  const dayBlock = ({ r, c }: { r: OverviewRow; c: Change }): Block => ({
    channel: r.label,
    line: `首存 ${int(c.cur)}${pctText(c)}，较前日${moveText(c)}${contribution(o, r, "day", c)}`,
  });
  const dayBlocks = (s: number): Block[] => {
    const key = day.filter((x) => x.c.diff * s > 0 && isKeyChange(x.c));
    const blocks = key.slice(0, MAX_CHANNELS).map(dayBlock);
    // 安装、注册异常：首存没有同向明显变化的渠道才补充，每个板块最多一条
    const anomaly = channels
      .filter((r) => !key.some((x) => x.r === r))
      .flatMap((r) => (["registers", "installs"] as const).map((m) => ({ r, m, c: changeOf(r, "day", m) })))
      .filter(({ m, c }) => c.diff * s >= ANOMALY_MIN[m] && c.rate !== null && Math.abs(c.rate) >= ANOMALY_RATE && pctText(c))
      .sort((a, b) => Math.abs(b.c.rate!) - Math.abs(a.c.rate!))[0];
    if (anomaly && blocks.length < MAX_CHANNELS) {
      const { r, m, c } = anomaly;
      blocks.push({ channel: r.label, line: `${m === "installs" ? "安装" : "注册"} ${int(c.cur)}${pctText(c)}，较前日${moveText(c)}，首存无同向明显变化` });
    }
    return blocks;
  };
  const up = dayBlocks(1);
  const down = dayBlocks(-1);
  const hasKeyDown = day.some((x) => x.c.diff < 0 && isKeyChange(x.c));
  let downIntro: string | undefined;
  if (!hasKeyDown) {
    // 未达门槛的最大降幅作为参照
    const minor = day.find((x) => x.c.diff < 0 && pctText(x.c));
    const stable = minor && Math.abs(minor.c.rate!) < 0.05 ? "，整体表现稳定" : "";
    downIntro = `昨日暂无明显下降渠道${minor ? `，${minor.r.label} 首存 ${int(minor.c.cur)}${pctText(minor.c)}，较前日${moveText(minor.c)}${stable}` : ""}。`;
  }

  // ── 本周 ──
  const week = ranked("week").filter((x) => isWeekChange(x.c));
  const weekHead = (c: Change) => `首存本周累计 ${int(c.cur)}，${pctText(c) ? `周环比${pctText(c)}` : c.prev === 0 ? "上周同期为 0" : `较上周同期${moveText(c)}`}`;
  const weekDown = week.filter((x) => x.c.diff < 0).slice(0, MAX_CHANNELS).map(({ r, c }): Block => {
    const d = changeOf(r, "day");
    const trend = d.diff > 0 && isKeyChange(d) ? "，昨日回升但本周累计仍低于上周同期" : d.diff < 0 && isKeyChange(d) ? "，昨日继续下降" : "";
    return { channel: r.label, line: `${weekHead(c)}${trend}${contribution(o, r, "week", c)}` };
  });
  const weekUp = week
    .flatMap(({ r, c }): Array<Block & { size: number }> => {
      if (c.diff > 0) return [{ channel: r.label, line: `${weekHead(c)}${contribution(o, r, "week", c)}`, size: c.diff }];
      // 整体下降但有子渠道明显增长的，也列入，按这些子渠道的增量合计参与排序
      const growing = subsOf(o, r).filter((i) => {
        const s = changeOf(i, "week");
        return s.diff > 0 && isWeekChange(s) && pctText(s);
      });
      const size = growing.reduce((n, i) => n + changeOf(i, "week").diff, 0);
      return growing.length ? [{ channel: r.label, line: `部分渠道逆势增长，${subText(growing, "week", 1, 1, 3)}`, size }] : [];
    })
    .sort((a, b) => b.size - a.size)
    .slice(0, MAX_CHANNELS)
    .map(({ channel, line }): Block => ({ channel, line }));

  // ── 本月 ──
  const monthBase = row("Total").prevMonth.firstDeposits;
  const month = ranked("month")
    .filter(({ c }) => c.rate !== null && pctText(c) && Math.abs(c.rate) >= MONTH_MIN_RATE && Math.abs(c.diff) >= monthBase * MONTH_MIN_SHARE)
    .slice(0, MAX_MONTH_CHANNELS)
    .map(({ r, c }): Block => ({ channel: r.label, line: `首存本月累计 ${int(c.cur)}，月环比${pctText(c)}` }));

  const sections: Section[] = [
    { title: "📈 昨日增长亮点", blocks: up, ...(up.length ? {} : { intro: "昨日暂无明显增长渠道。" }) },
    { title: "📉 昨日下降情况", blocks: down, ...(downIntro ? { intro: downIntro } : {}) },
    { title: "⚠️ 本周重点关注", blocks: weekDown },
    { title: "📊 本周增长亮点", blocks: weekUp },
    { title: "📅 月度趋势变化", blocks: month },
  ];
  return { lead, sections: sections.filter((s) => s.intro || s.blocks.length) };
}

/** 规则版综述，也是交给模型的事实文本 */
export function renderFacts(f: SummaryFacts): string {
  return [
    f.lead,
    ...f.sections.flatMap((s) => ["", s.title, ...(s.intro ? [s.intro] : []), ...s.blocks.map((b) => `• ${b.channel}：${b.line}。`)]),
  ].join("\n");
}

const SYSTEM_PROMPT = `你是投放数据分析师，为公司管理层写每日投放日报的文字综述。用户消息是已按规则筛选、排序并核对过的事实，请据此成文。

分析规则：
- 以首存为主；事实中出现安装或注册时，才作为异常补充。
- 涨跌幅一律写成（+14.5%）、（-14.5%）的形式，全角括号、带正负号，紧跟在对应的数字、渠道名、「周环比」或「月环比」之后；不写「增长 14.5%」。
- 事实中只给增减数量、没给百分比的，是小基数渠道，只写数量，不写百分比。
- 增长与下降分开写。没有明显下降时保留「昨日暂无明显下降渠道」这句话。
- 不推测业务原因，不写「可能」「预计」「受某某影响」等没有数据依据的判断；不提建议；不写空泛的套话。

输出格式：
- 第一行为总述，之后按事实中的板块顺序输出，板块标题原样保留，板块之间空一行；不增减板块。
- 事实中以「• 」开头的每一条，对应输出一条，同样以「• 渠道名：」开头，渠道名和顺序不变，不增减条目，一条占一行。
- 渠道名、子渠道名、数字和百分比必须与事实完全一致，不得改写名称、自行计算、换算单位或四舍五入；每条只能用该条事实里的数字，子渠道不得遗漏。
- 可以调整措辞和语序，让句子简洁通顺，各条句式不必相同。
- 只输出综述正文，纯文本，不用 Markdown，不加日报标题、日期或结尾。`;

const compact = (s: string) => s.replace(/\s+/g, "");
const numbersIn = (s: string) => (s.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, "").replace(/\.$/, ""));
const PCT = /（([+-][\d.]+%)）/g;
/** 各处涨跌幅及其归属（紧邻括号前的名称或数字） */
const pairsIn = (s: string): Array<{ before: string; pct: string }> =>
  [...compact(s).matchAll(PCT)].map((m) => ({ before: m.input.slice(0, m.index), pct: m[1]! }));

/** 核对一段文字：数字都出自对应事实，涨跌幅格式正确且归属一致，事实中的涨跌幅没有遗漏 */
function checkLine(text: string, fact: string): string | null {
  const allowed = new Set(numbersIn(fact));
  const unknown = numbersIn(text).filter((n) => !allowed.has(n));
  if (unknown.length) return `出现事实中没有的数字 ${unknown.join("、")}`;
  if (/%/.test(compact(text).replace(PCT, ""))) return "涨跌幅须写成（+14.5%）或（-14.5%）的形式";
  // 归属：取事实中括号前的最后一段（名称、数字或「周环比」）作为标签
  const labels = pairsIn(fact).map((p) => ({ pct: p.pct, label: p.before.split(/[，、。；：）]|来自|受|首存(?!本)|安装|注册/).at(-1)! }));
  const used = pairsIn(text);
  for (const u of used) {
    if (!labels.some((l) => l.pct === u.pct && u.before.endsWith(l.label))) return `（${u.pct}）的对象与事实不符`;
  }
  const missing = labels.filter((l) => !used.some((u) => u.pct === l.pct && u.before.endsWith(l.label)));
  if (missing.length) return `遗漏 ${missing.map((l) => `${l.label}（${l.pct}）`).join("、")}`;
  return null;
}

/** 清洗并核对模型输出；不合格返回原因，供重写 */
export function checkSummaryText(raw: string, f: SummaryFacts): { ok: true; text: string } | { ok: false; reason: string } {
  const lines = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/```[a-z]*|\*\*/g, "")
    .split("\n")
    .map((l) => l.trim().replace(/^[*\-•]\s*/, "• ").replace(/([，。、；：）])\s+/g, "$1"))
    .filter(Boolean);
  const fail = (reason: string) => ({ ok: false as const, reason });
  if (lines.join("").length > MAX_CHARS) return fail(`过长，须在 ${MAX_CHARS} 字以内`);
  const guess = lines.join("\n").match(/可能|或许|预计|推测|疑似|受[^，。、]{0,12}影响/);
  if (guess) return fail(`不得推测原因：「${guess[0]}」`);

  const titles = f.sections.map((s) => s.title);
  const at = titles.map((t) => lines.indexOf(t));
  if (at.some((i, k) => i < 0 || (k > 0 && i <= at[k - 1]!))) return fail(`板块标题须依次为：${titles.join("、")}`);
  const lead = lines.slice(0, at[0]);
  if (lead.length !== 1) return fail("第一个板块之前只能有一行总述");
  const leadError = checkLine(lead[0]!, f.lead);
  if (leadError) return fail(`总述：${leadError}`);

  const out = [lead[0]!];
  for (const [k, s] of f.sections.entries()) {
    const body = lines.slice(at[k]! + 1, at[k + 1] ?? lines.length);
    const bullets = body.filter((l) => l.startsWith("• "));
    const intro = body.filter((l) => !l.startsWith("• "));
    if (intro.length !== (s.intro ? 1 : 0) || (s.intro && body[0] !== intro[0])) return fail(`「${s.title}」的说明文字与事实不符`);
    if (s.intro) {
      const phrase = s.intro.match(/^昨日暂无明显..渠道/)![0];
      const err = intro[0]!.includes(phrase) ? checkLine(intro[0]!, s.intro) : `须保留「${phrase}」`;
      if (err) return fail(`「${s.title}」：${err}`);
    }
    const names = bullets.map((l) => l.slice(2).split(/[：:]/)[0]!.trim());
    if (names.join("|") !== s.blocks.map((b) => b.channel).join("|")) {
      return fail(`「${s.title}」的渠道须依次为：${s.blocks.map((b) => b.channel).join("、") || "无"}`);
    }
    for (const [i, b] of s.blocks.entries()) {
      const err = checkLine(bullets[i]!.slice(2 + names[i]!.length), b.line);
      if (err) return fail(`「${s.title}」${b.channel}：${err}`);
    }
    out.push("", s.title, ...body);
  }
  return { ok: true, text: out.join("\n") };
}

/** 生成文字综述；大模型失败、超时或核对不过时用规则版（不抛错） */
export async function summarizeOverview(
  o: ChannelOverview,
  complete: CompleteFn = completeSummary,
  timeoutMs = OVERVIEW_SUMMARY_TIMEOUT_MS,
): Promise<ReportSummary> {
  const facts = buildSummaryFacts(o);
  const prompt = renderFacts(facts);
  const signal = AbortSignal.timeout(timeoutMs);
  let reason = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !signal.aborted; attempt += 1) {
    try {
      const retry = reason ? `\n\n上一稿不合格：${reason}。请重写全文。` : "";
      const checked = checkSummaryText(await complete(SYSTEM_PROMPT, prompt + retry, signal), facts);
      if (checked.ok) return { text: checked.text, source: "ai" };
      reason = checked.reason;
    } catch (e) {
      reason = signal.aborted ? `模型调用超时（${Math.round(timeoutMs / 1000)}s）` : `模型调用失败：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return { text: prompt, source: "rule", reason };
}

/** 昨日没有取到 H5 数据时附在综述后的说明 */
export const H5_MISSING_NOTE = "注：昨日未取到 Google Ads-H5 数据，以上合计不含该渠道昨日的数。";

/** 综述标题，如【PT市场投放日报】2026年12月23日 */
export function summaryTitle(project: AdjustProject, endDate: string): string {
  const [y, m, d] = endDate.split("-").map(Number);
  return `【${project === PT_GAMING ? "PT" : project}市场投放日报】${y}年${m}月${d}日`;
}
