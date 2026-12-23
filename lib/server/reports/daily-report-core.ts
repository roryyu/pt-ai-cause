/**
 * PDF 每日报表通用内核（Google Ads 日报使用；Adjust 见 channel-overview.ts，只复用其中的日期与配色工具）
 *
 * 统一分析维度（统计截止日 = 昨天，UTC+8）：
 *   1. 近 14 天运行中 Campaign 合计的安装 / 注册 / 首充日趋势折线图
 *   2. 近 14 天单个首充花费（总花费 ÷ 总首充数）日趋势折线图
 *   3. 每个运行中 Campaign 的安装、注册、首充、花费、单个首充花费表，与再往前 14 天对比；
 *      以首充数变化为准，> +20% 整行标绿，< -20% 整行标红
 *
 * 各数据源只需提供「运行中 Campaign 列表 + Campaign×日 指标事实」与页面文案，
 * 窗口计算、组装、着色与 Gartner 风格 HTML 渲染全部在此完成。
 */
import { escapeXml, renderLineChart } from "./svg-line-chart";

/** 行着色阈值：变化率超过 ±20% */
export const TONE_THRESHOLD = 0.2;
/** 对比窗口天数 */
export const WINDOW_DAYS = 14;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DateWindow {
  from: string;
  to: string;
}

/** 日期加减（YYYY-MM-DD，按 UTC 计算避免本地时区漂移） */
export function addDays(date: string, delta: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** UTC+8 下的「昨天」（Google Ads 账户时区与 Adjust 报表时区均为 UTC+8） */
export function yesterdayUtc8(now = new Date()): string {
  return addDays(new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10), -1);
}

/** 当前窗口 [end-13, end] 与对比窗口 [end-27, end-14] */
export function computeWindows(endDate: string): { current: DateWindow; previous: DateWindow } {
  if (!DATE_RE.test(endDate)) throw new Error(`非法日期：${endDate}`);
  return {
    current: { from: addDays(endDate, -(WINDOW_DAYS - 1)), to: endDate },
    previous: { from: addDays(endDate, -(2 * WINDOW_DAYS - 1)), to: addDays(endDate, -WINDOW_DAYS) },
  };
}

/** 窗口内逐日日期列表 */
export function listDates(w: DateWindow): string[] {
  const out: string[] = [];
  for (let d = w.from; d <= w.to; d = addDays(d, 1)) out.push(d);
  return out;
}

export interface MetricTotals {
  installs: number;
  registers: number;
  firstDeposits: number;
  cost: number;
}

/** 单个首充花费：首充为 0 或无花费时无意义返回 null */
export function costPerFirstDeposit(t: Pick<MetricTotals, "cost" | "firstDeposits">): number | null {
  return t.firstDeposits > 0 && t.cost > 0 ? t.cost / t.firstDeposits : null;
}

/** 变化率：对比期为 0（或任一侧缺失）时无法比较返回 null */
export function changeRate(cur: number | null, prev: number | null): number | null {
  if (cur === null || prev === null || prev === 0) return null;
  return (cur - prev) / prev;
}

export type RowTone = "up" | "down" | "flat";

/** 行着色：变化率 > +20% 绿，< -20% 红，其余（含无法比较）不着色 */
export function rowTone(rate: number | null): RowTone {
  if (rate === null) return "flat";
  if (rate > TONE_THRESHOLD) return "up";
  if (rate < -TONE_THRESHOLD) return "down";
  return "flat";
}

export interface DailyPoint extends MetricTotals {
  date: string;
}

/** 运行中 Campaign（数据源出口）；key 在同一报表内唯一 */
export interface ReportCampaign {
  key: string;
  name: string;
  /** 名称下方的小字（渠道类型、ID、network 等） */
  subtitle: string;
}

/** Campaign×日 指标事实（数据源出口） */
export interface ReportFact extends Partial<MetricTotals> {
  statDate: string;
  key: string;
}

export interface CampaignRow extends ReportCampaign {
  current: MetricTotals;
  previous: MetricTotals;
  /** 首充数变化率（决定行着色） */
  firstDepositChange: number | null;
  tone: RowTone;
}

/** 合并行：名称列表 + 合计指标 */
export interface OthersRow {
  count: number;
  names: string[];
  current: MetricTotals;
  previous: MetricTotals;
  firstDepositChange: number | null;
  tone: RowTone;
}

/** 明细表最多展示的行数（A4 第 2 页放得下；其余合并为一行，合计不变） */
export const MAX_TABLE_ROWS = 15;

export interface DailyReport {
  endDate: string;
  windows: { current: DateWindow; previous: DateWindow };
  /** 当前窗口逐日汇总（所有运行中 Campaign 合计） */
  daily: DailyPoint[];
  /** 明细行（至少一个指标非 0），按花费、首充、名称排序 */
  rows: CampaignRow[];
  /** 超出明细行数上限的其余行（有数据），表格中合并为一行并给出合计与变化 */
  others: OthersRow | null;
  /** 两个窗口安装 / 注册 / 首充 / 花费全为 0 的 Campaign，表格中折叠为一行 */
  inactive: { count: number; names: string[] };
  totals: { current: MetricTotals; previous: MetricTotals; firstDepositChange: number | null; tone: RowTone };
  /** 运行中 Campaign 总数（含折叠） */
  campaignCount: number;
  generatedAt: string;
}

export const zeroTotals = (): MetricTotals => ({ installs: 0, registers: 0, firstDeposits: 0, cost: 0 });
const addInto = (a: MetricTotals, b: Partial<MetricTotals>) => {
  a.installs += b.installs ?? 0;
  a.registers += b.registers ?? 0;
  a.firstDeposits += b.firstDeposits ?? 0;
  a.cost += b.cost ?? 0;
};
const isAllZero = (t: MetricTotals) => !t.installs && !t.registers && !t.firstDeposits && !t.cost;

/** 由运行中 Campaign 与事实行组装报表（纯函数，便于单测） */
export function assembleDailyReport(
  endDate: string,
  campaigns: ReportCampaign[],
  facts: ReportFact[],
  generatedAt = new Date().toISOString(),
  maxRows = MAX_TABLE_ROWS,
): DailyReport {
  const windows = computeWindows(endDate);
  const dates = listDates(windows.current);
  const dailyMap = new Map(dates.map((d) => [d, { date: d, ...zeroTotals() } as DailyPoint]));
  const per = new Map(campaigns.map((c) => [c.key, { c, current: zeroTotals(), previous: zeroTotals() }]));

  for (const f of facts) {
    const bucket = per.get(f.key);
    if (!bucket) continue; // 非运行中 Campaign 不计入
    if (f.statDate >= windows.current.from && f.statDate <= windows.current.to) {
      addInto(bucket.current, f);
      addInto(dailyMap.get(f.statDate)!, f);
    } else if (f.statDate >= windows.previous.from && f.statDate <= windows.previous.to) {
      addInto(bucket.previous, f);
    }
  }

  const all: CampaignRow[] = [...per.values()].map(({ c, current, previous }) => {
    const change = changeRate(current.firstDeposits, previous.firstDeposits);
    return { ...c, current, previous, firstDepositChange: change, tone: rowTone(change) };
  });
  all.sort(
    (a, b) =>
      b.current.cost - a.current.cost ||
      b.current.firstDeposits - a.current.firstDeposits ||
      b.current.registers - a.current.registers ||
      a.name.localeCompare(b.name),
  );

  const totCur = zeroTotals();
  const totPrev = zeroTotals();
  for (const r of all) {
    addInto(totCur, r.current);
    addInto(totPrev, r.previous);
  }
  const totChange = changeRate(totCur.firstDeposits, totPrev.firstDeposits);
  const inactive = all.filter((r) => isAllZero(r.current) && isAllZero(r.previous));
  const active = all.filter((r) => !inactive.includes(r));
  const rest = active.slice(maxRows);
  let others: OthersRow | null = null;
  if (rest.length) {
    const cur = zeroTotals();
    const prev = zeroTotals();
    for (const r of rest) {
      addInto(cur, r.current);
      addInto(prev, r.previous);
    }
    const change = changeRate(cur.firstDeposits, prev.firstDeposits);
    others = { count: rest.length, names: rest.map((r) => r.name), current: cur, previous: prev, firstDepositChange: change, tone: rowTone(change) };
  }

  return {
    endDate,
    windows,
    daily: dates.map((d) => dailyMap.get(d)!),
    rows: active.slice(0, maxRows),
    others,
    inactive: { count: inactive.length, names: inactive.map((r) => r.name) },
    totals: { current: totCur, previous: totPrev, firstDepositChange: totChange, tone: rowTone(totChange) },
    campaignCount: all.length,
    generatedAt,
  };
}

// ───────────────────────────── HTML 渲染 ─────────────────────────────

/** Gartner 风格配色（深海军蓝主色 + Gartner Blue + 亮蓝 / 青绿点缀） */
export const PALETTE = {
  navy: "#002856",
  blue: "#006699",
  bright: "#00A3E0",
  teal: "#00A499",
  grey: "#5B6770",
  line: "#D5DCE3",
  upBg: "#E4F4EA",
  upFg: "#0B6B3A",
  downBg: "#FCE8E6",
  downFg: "#B3261E",
} as const;

/** 各数据源的页面文案 */
export interface ReportMeta {
  /** 报表标题，如「Google Ads 投放日报」 */
  title: string;
  /** 范围说明，如「运行中 Campaign」 */
  scopeLabel: string;
  /** 明细行的单位名（表头、折叠行、合计行），缺省「Campaign」；Adjust 按渠道为「渠道」 */
  unitLabel?: string;
  currency: string;
  /** 页脚来源说明（纯文本） */
  source: string;
  /** 口径说明（可信 HTML，由调用方拼装固定文案） */
  notesHtml: string;
  /** 无花费数据时第 2 部分的占位说明 */
  noCostHint?: string;
  /**
   * 是否展示花费类指标（花费、单个首充花费），缺省 true。
   * false（如 Adjust 无成本数据）：去掉两个花费 KPI、单个首充花费趋势图与表格两列，
   * 第 1 页改为安装 / 注册 / 首充三张独立折线图。
   */
  costMetrics?: boolean;
  /** 报告综述正文（大模型生成或规则兜底，见 report-summary.ts）；缺省用规则综述第一条 */
  summary?: string;
}

const int = (v: number) => Math.round(v).toLocaleString("en-US");
const money = (v: number | null, digits = 2) =>
  v === null ? "—" : `$${v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const pct = (r: number | null) => (r === null ? "—" : `${r > 0 ? "+" : ""}${(r * 100).toFixed(1)}%`);
const mmdd = (d: string) => d.slice(5).replace("-", "/");

/** 变化率单元格（小号，带方向箭头） */
function deltaCell(rate: number | null, inverse = false): string {
  if (rate === null) return `<span class="delta none">—</span>`;
  // inverse：成本类指标下降为好
  const good = inverse ? rate < 0 : rate > 0;
  const arrow = rate > 0 ? "▲" : rate < 0 ? "▼" : "";
  return `<span class="delta ${rate === 0 ? "none" : good ? "good" : "bad"}">${arrow} ${pct(rate)}</span>`;
}

function kpiTile(label: string, value: string, rate: number | null, inverse = false): string {
  return `<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-value">${value}</div><div class="kpi-delta">${deltaCell(rate, inverse)} <span class="vs">vs 前 14 天</span></div></div>`;
}

// ───────────────────────────── 报告综述 ─────────────────────────────

/** 「a、b、c 等 N 个」：最多列 max 项 */
const listUpTo = (items: string[], max: number) =>
  items.length > max ? `${items.slice(0, max).join("、")} 等 ${items.length} 个` : items.join("、");
const share = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(0)}%` : "—");

/**
 * 报告综述：按数据生成的几条结论（纯文本，无 HTML），PDF 第 1 页与 Lark 文字消息共用。
 * 规则化生成、不经模型，保证数字与报表完全一致：
 *   1. 总体：合计指标与对比前 14 天的变化
 *   2. 趋势：当前窗口内近 7 天日均 vs 前 7 天日均（首充，无首充时用安装），以及单日峰值
 *   3. 集中度：首充贡献前三的行及占比（有花费时附花费最高的一行）
 *   4. 变化：首充增幅 / 降幅超过 20% 的行（与表格着色一致）
 *   5. 仅有花费数据时：有花费但零首充的行
 */
export function buildOverview(r: DailyReport, meta: Pick<ReportMeta, "unitLabel" | "costMetrics">): string[] {
  const unit = meta.unitLabel ?? "Campaign";
  const sp = /^[A-Za-z]/.test(unit) ? " " : "";
  /** 英文单位名后接中文时补空格：「9 个 Campaign 近 14 天」 */
  const after = /[A-Za-z]$/.test(unit) ? " " : "";
  const withCost = meta.costMetrics !== false;
  const c = r.totals.current;
  const p = r.totals.previous;
  const v = (cur: number, prev: number) => `${int(cur)}（${pct(changeRate(cur, prev))}）`;
  if (r.campaignCount === 0) return [`统计周期内没有有数据的${unit}。`];

  const lines: string[] = [];
  // 1. 总体
  const base = `安装 ${v(c.installs, p.installs)}，注册 ${v(c.registers, p.registers)}，首充 ${v(c.firstDeposits, p.firstDeposits)}`;
  if (withCost) {
    const cpa = costPerFirstDeposit(c);
    lines.push(
      `${r.campaignCount} 个${sp}${unit}${after}近 14 天合计花费 ${money(c.cost, 0)}（${pct(changeRate(c.cost, p.cost))}），${base}；单个首充花费 ${money(cpa)}（${pct(changeRate(cpa, costPerFirstDeposit(p)))}）。`,
    );
  } else {
    lines.push(`${r.campaignCount} 个${sp}${unit}${after}近 14 天合计${base}。`);
  }

  // 2. 趋势（近 7 天 vs 前 7 天日均；无首充时看安装）
  const key: keyof MetricTotals = r.daily.some((d) => d.firstDeposits > 0) ? "firstDeposits" : "installs";
  const metricLabel = key === "firstDeposits" ? "首充" : "安装";
  const half = Math.floor(r.daily.length / 2);
  const avg = (arr: DailyPoint[]) => (arr.length ? arr.reduce((t, d) => t + d[key], 0) / arr.length : 0);
  const early = avg(r.daily.slice(0, half));
  const late = avg(r.daily.slice(half));
  const peak = r.daily.reduce((m, d) => (d[key] > m[key] ? d : m), r.daily[0]!);
  if (peak && peak[key] > 0) {
    lines.push(
      `${metricLabel}近 ${r.daily.length - half} 天日均 ${int(late)}，较此前 ${half} 天日均 ${int(early)} ${pct(changeRate(late, early))}；单日峰值 ${mmdd(peak.date)}（${int(peak[key])}）。`,
    );
  }

  // 3. 集中度
  const all = [...r.rows];
  // 重名行（如两个同名 Campaign）附副标题区分：「名称 [Demand Gen · 245…]」
  const nameCount = new Map<string, number>();
  for (const x of all) nameCount.set(x.name, (nameCount.get(x.name) ?? 0) + 1);
  const label = (x: CampaignRow) => ((nameCount.get(x.name) ?? 0) > 1 && x.subtitle ? `${x.name} [${x.subtitle}]` : x.name);
  const byFd = all.filter((x) => x.current.firstDeposits > 0).sort((a, b) => b.current.firstDeposits - a.current.firstDeposits);
  if (byFd.length) {
    const top = byFd.slice(0, 3).map((x) => `${label(x)}（${int(x.current.firstDeposits)}，${share(x.current.firstDeposits, c.firstDeposits)}）`);
    let text = `首充主要来自 ${top.join("、")}`;
    if (withCost) {
      const topCost = [...all].sort((a, b) => b.current.cost - a.current.cost)[0];
      if (topCost && topCost.current.cost > 0) text += `；花费最高的是 ${label(topCost)}（${money(topCost.current.cost, 0)}，${share(topCost.current.cost, c.cost)}）`;
    }
    lines.push(`${text}。`);
  }

  // 4. 变化（与表格着色口径一致）
  const fmt = (x: CampaignRow) => `${label(x)}（${pct(x.firstDepositChange)}）`;
  const ups = all.filter((x) => x.tone === "up").sort((a, b) => (b.firstDepositChange ?? 0) - (a.firstDepositChange ?? 0));
  const downs = all.filter((x) => x.tone === "down").sort((a, b) => (a.firstDepositChange ?? 0) - (b.firstDepositChange ?? 0));
  if (ups.length || downs.length) {
    const parts = [];
    if (ups.length) parts.push(`首充增幅超过 20%：${listUpTo(ups.map(fmt), 3)}`);
    if (downs.length) parts.push(`降幅超过 20%：${listUpTo(downs.map(fmt), 3)}`);
    lines.push(`${parts.join("；")}。`);
  } else {
    lines.push(`列表中各${unit}首充变化均在 ±20% 以内。`);
  }

  // 5. 有花费零首充（仅有花费数据的报表）
  if (withCost) {
    const waste = all.filter((x) => x.current.cost > 0 && x.current.firstDeposits === 0).sort((a, b) => b.current.cost - a.current.cost);
    if (waste.length) {
      const sum = waste.reduce((t, x) => t + x.current.cost, 0);
      lines.push(`${waste.length} 个${sp}${unit}${after}有花费但无首充，合计 ${money(sum, 0)}：${listUpTo(waste.map((x) => `${label(x)}（${money(x.current.cost, 0)}）`), 3)}。`);
    }
  }
  return lines;
}

/** 渲染完整 HTML（A4 纵向，两页：趋势图 / 明细表） */
export function renderDailyReportHtml(r: DailyReport, meta: ReportMeta): string {
  const { current, previous } = r.windows;
  const tc = r.totals.current;
  const tp = r.totals.previous;
  const cpaCur = costPerFirstDeposit(tc);
  const cpaPrev = costPerFirstDeposit(tp);
  const labels = r.daily.map((d) => mmdd(d.date));
  const cur = escapeXml(meta.currency);
  const title = escapeXml(meta.title);
  const unit = escapeXml(meta.unitLabel ?? "Campaign");
  /** 中英文之间留空格：「9 个 Campaign」「9 个渠道」 */
  const countOf = (n: number) => `${n} 个${/^[A-Za-z]/.test(unit) ? " " : ""}${unit}`;
  const withCost = meta.costMetrics !== false;
  const metricNames = withCost ? "安装 / 注册 / 首充 / 花费" : "安装 / 注册 / 首充";
  const colCount = withCost ? 6 : 4;

  const summary = meta.summary ?? buildOverview(r, meta)[0] ?? "";
  const chart1 = renderLineChart({
    labels,
    height: 260,
    series: [
      { name: "安装", color: PALETTE.teal, values: r.daily.map((d) => d.installs) },
      { name: "注册", color: PALETTE.bright, values: r.daily.map((d) => d.registers) },
      { name: "首充", color: PALETTE.navy, values: r.daily.map((d) => d.firstDeposits), width: 2.6 },
    ],
  });
  const cpaValues = r.daily.map((d) => costPerFirstDeposit(d));
  const chart2 = cpaValues.some((v) => v !== null)
    ? renderLineChart({
        labels,
        height: 220,
        format: (v) => `$${v.toFixed(v >= 100 ? 0 : 2)}`,
        series: [{ name: "单个首充花费", color: PALETTE.blue, values: cpaValues, width: 2.6, area: true }],
      })
    : `<div class="empty">${escapeXml(meta.noCostHint ?? "统计周期内无花费或无首充，无法计算单个首充花费")}</div>`;

  /** 无花费版式：每个指标一张独立折线图（各自纵轴，量级差异大时也能看清趋势） */
  const singleChart = (name: string, color: string, values: number[]) =>
    renderLineChart({ labels, height: 170, series: [{ name, color, values, width: 2.6, area: true }] });

  const legend = (items: Array<[string, string]>) =>
    `<div class="legend">${items.map(([n, c]) => `<span><i style="background:${c}"></i>${n}</span>`).join("")}</div>`;

  const rowHtml = (name: string, sub: string, c: MetricTotals, p: MetricTotals, change: number | null, tone: RowTone, cls = "") => {
    const cell = (v: string, rate: number | null, inverse = false) => `<td class="num"><div>${v}</div>${deltaCell(rate, inverse)}</td>`;
    return `<tr class="tone-${tone}${cls ? ` ${cls}` : ""}">
      <td class="name"><div class="cname">${escapeXml(name)}</div><div class="csub">${escapeXml(sub)}</div></td>
      ${cell(int(c.installs), changeRate(c.installs, p.installs))}
      ${cell(int(c.registers), changeRate(c.registers, p.registers))}
      ${cell(int(c.firstDeposits), change)}
      ${withCost ? cell(money(c.cost, 0), changeRate(c.cost, p.cost), true) : ""}
      ${withCost ? cell(money(costPerFirstDeposit(c)), changeRate(costPerFirstDeposit(c), costPerFirstDeposit(p)), true) : ""}
    </tr>`;
  };

  const rowsHtml = r.rows.map((row) => rowHtml(row.name, row.subtitle, row.current, row.previous, row.firstDepositChange, row.tone)).join("");
  /** 名称列表过长时截断：「a、b、c 等 N 个」 */
  const nameList = (names: string[], max = 10) =>
    names.length > max ? `${names.slice(0, max).join("、")} 等 ${names.length} 个` : names.join("、");
  const othersHtml = r.others
    ? rowHtml(`其余 ${countOf(r.others.count)}（合计）`, nameList(r.others.names, 6), r.others.current, r.others.previous, r.others.firstDepositChange, r.others.tone, "others")
    : "";
  const inactiveHtml = r.inactive.count
    ? `<tr class="tone-flat folded"><td class="name" colspan="${colCount}"><div class="cname">其余 ${countOf(r.inactive.count)}：两个周期${metricNames}均为 0</div><div class="csub">${escapeXml(nameList(r.inactive.names))}</div></td></tr>`
    : "";
  const totalHtml = rowHtml(`合计（${countOf(r.campaignCount)}）`, `所有${meta.scopeLabel}`, tc, tp, r.totals.firstDepositChange, r.totals.tone, "total");
  const emptyHtml = r.campaignCount === 0 ? `<tr><td colspan="${colCount}" class="emptyrow">统计周期内无 ${escapeXml(meta.scopeLabel)}</td></tr>` : "";

  const period = `${current.from} ~ ${current.to}`;
  const prevPeriod = `${previous.from} ~ ${previous.to}`;
  const generated = new Date(r.generatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });

  const header = (page: number) => `
    <header class="top"><div class="bar"></div>
      <div class="brandline"><span>${title}</span><span>数据截至 ${r.endDate} · 第 ${page} / 2 页</span></div>
    </header>`;
  const footer = `<footer><span>Source: ${escapeXml(meta.source)}${withCost ? ` · 币种 ${cur}` : ""} · 生成于 ${generated}（UTC+8）</span><span class="mark">PT · Cause Analytics</span></footer>`;

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${title} ${r.endDate}</title>
<style>
  @page { size: A4; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { font-family: "Helvetica Neue", Helvetica, Arial, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif; color: ${PALETTE.navy}; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .page { width: 210mm; height: 297mm; padding: 14mm 15mm 12mm; position: relative; page-break-after: always; overflow: hidden; }
  .page:last-child { page-break-after: auto; }
  .top .bar { height: 5px; background: ${PALETTE.navy}; margin: -14mm -15mm 0; }
  .brandline { display: flex; justify-content: space-between; font-size: 9px; color: ${PALETTE.grey}; letter-spacing: .04em; text-transform: uppercase; margin-top: 6mm; }
  h1 { font-size: 28px; line-height: 1.15; margin: 6mm 0 2mm; font-weight: 800; letter-spacing: -.01em; }
  .subtitle { font-size: 11.5px; color: ${PALETTE.grey}; margin: 0 0 4mm; }
  .subtitle b { color: ${PALETTE.navy}; }
  .overview { background: #F4F7FA; border-left: 3px solid ${PALETTE.blue}; padding: 7px 12px 7px 12px; margin: 0 0 5mm; }
  .overview .ov-title { font-size: 10px; font-weight: 800; letter-spacing: .04em; color: ${PALETTE.blue}; margin-bottom: 3px; }
  .overview p { margin: 0; font-size: 10.5px; line-height: 1.6; color: ${PALETTE.navy}; }
  .kpis { display: grid; grid-template-columns: repeat(${withCost ? 5 : 3}, 1fr); gap: 0; border-top: 2px solid ${PALETTE.navy}; border-bottom: 1px solid ${PALETTE.line}; margin-bottom: 7mm; }
  .kpi { padding: 10px 10px 9px; border-right: 1px solid ${PALETTE.line}; }
  .kpi:last-child { border-right: 0; }
  .kpi-label { font-size: 9.5px; color: ${PALETTE.grey}; text-transform: uppercase; letter-spacing: .03em; }
  .kpi-value { font-size: 20px; font-weight: 800; margin: 4px 0 3px; }
  .kpi-delta { font-size: 9px; }
  .vs { color: #8A949C; }
  h2 { font-size: 14.5px; font-weight: 800; margin: 0 0 1mm; display: flex; align-items: baseline; gap: 8px; }
  h2 .no { display: inline-flex; width: 20px; height: 20px; border-radius: 50%; background: ${PALETTE.blue}; color: #fff; font-size: 11px; align-items: center; justify-content: center; flex: none; }
  .desc { font-size: 10px; color: ${PALETTE.grey}; margin: 0 0 2mm 28px; }
  .section { margin-bottom: 6mm; }
  .section.tight { margin-bottom: 3mm; }
  .legend { display: flex; gap: 14px; font-size: 9.5px; color: ${PALETTE.grey}; margin: 0 0 1mm 28px; }
  .legend i { display: inline-block; width: 14px; height: 3px; border-radius: 2px; margin-right: 5px; vertical-align: middle; }
  .chart { display: block; }
  .chart .axis { font-size: 9.5px; fill: #6B7680; }
  .chart .endlabel { font-size: 10px; font-weight: 700; }
  .empty { margin: 3mm 0 0 28px; padding: 18mm 0; text-align: center; font-size: 11px; color: ${PALETTE.grey}; background: #F4F6F8; border: 1px dashed ${PALETTE.line}; border-radius: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 10.5px; margin-top: 3mm; }
  thead th { background: ${PALETTE.navy}; color: #fff; font-weight: 700; text-align: right; padding: 7px 8px; font-size: 9.5px; letter-spacing: .02em; }
  thead th:first-child { text-align: left; }
  thead th small { display: block; font-weight: 400; opacity: .75; font-size: 8.5px; }
  tbody td { padding: 6px 8px; border-bottom: 1px solid ${PALETTE.line}; vertical-align: middle; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.num div { font-weight: 700; font-size: 11px; }
  .cname { font-weight: 700; font-size: 10.5px; word-break: break-all; }
  .csub { font-size: 8.5px; color: #8A949C; margin-top: 1px; }
  .delta { font-size: 8.5px; font-weight: 600; white-space: nowrap; }
  .delta.good { color: ${PALETTE.upFg}; } .delta.bad { color: ${PALETTE.downFg}; } .delta.none { color: #9AA5B1; }
  tr.tone-up td { background: ${PALETTE.upBg}; }
  tr.tone-down td { background: ${PALETTE.downBg}; }
  tr.tone-up td:first-child { box-shadow: inset 4px 0 0 ${PALETTE.upFg}; }
  tr.tone-down td:first-child { box-shadow: inset 4px 0 0 ${PALETTE.downFg}; }
  tr.folded td { background: #F4F6F8; }
  tr.folded .cname { font-weight: 600; color: ${PALETTE.grey}; }
  tr.others td { border-top: 1px dashed ${PALETTE.grey}; }
  tr.others .cname { color: ${PALETTE.grey}; }
  tr.total td { border-top: 2px solid ${PALETTE.navy}; border-bottom: 2px solid ${PALETTE.navy}; }
  tr.total .cname { font-size: 11px; }
  td.emptyrow { text-align: center; color: ${PALETTE.grey}; padding: 12mm 0; }
  .notes { margin-top: 6mm; font-size: 9px; color: ${PALETTE.grey}; line-height: 1.6; border-left: 3px solid ${PALETTE.bright}; padding-left: 10px; }
  .notes b { color: ${PALETTE.navy}; }
  .keyline { display: flex; gap: 16px; font-size: 9px; color: ${PALETTE.grey}; margin: 2mm 0 0 28px; }
  .keyline span { display: inline-flex; align-items: center; gap: 5px; }
  .keyline i { width: 12px; height: 10px; display: inline-block; border-radius: 2px; }
  footer { position: absolute; left: 15mm; right: 15mm; bottom: 8mm; display: flex; justify-content: space-between; font-size: 8px; color: #8A949C; border-top: 1px solid ${PALETTE.line}; padding-top: 6px; }
  footer .mark { font-weight: 800; color: ${PALETTE.blue}; letter-spacing: .02em; font-size: 9px; }
</style></head>
<body>
<section class="page">
  ${header(1)}
  <h1>${title}</h1>
  <p class="subtitle">统计周期 <b>${period}</b>（近 14 天）· 对比周期 ${prevPeriod} · 范围：${r.campaignCount} 个${escapeXml(meta.scopeLabel)}</p>
  <div class="overview"><div class="ov-title">报告综述</div><p>${escapeXml(summary)}</p></div>
  <div class="kpis">
    ${kpiTile("安装", int(tc.installs), changeRate(tc.installs, tp.installs))}
    ${kpiTile("注册", int(tc.registers), changeRate(tc.registers, tp.registers))}
    ${kpiTile("首充", int(tc.firstDeposits), changeRate(tc.firstDeposits, tp.firstDeposits))}
    ${withCost ? kpiTile("花费", money(tc.cost, 0), changeRate(tc.cost, tp.cost), true) : ""}
    ${withCost ? kpiTile("单个首充花费", money(cpaCur), changeRate(cpaCur, cpaPrev), true) : ""}
  </div>
${withCost ? `
  <div class="section">
    <h2><span class="no">1</span>安装、注册与首充趋势</h2>
    <p class="desc">近 14 天所有${escapeXml(meta.scopeLabel)} 合计，按日</p>
    ${legend([["安装", PALETTE.teal], ["注册", PALETTE.bright], ["首充", PALETTE.navy]])}
    ${chart1}
  </div>

  <div class="section">
    <h2><span class="no">2</span>单个首充花费趋势</h2>
    <p class="desc">每日总花费 ÷ 每日总首充数（${cur}）；当日无首充时断开</p>
    ${chart2}
  </div>` : `
  <div class="section tight">
    <h2><span class="no">1</span>安装趋势</h2>
    <p class="desc">近 14 天所有${escapeXml(meta.scopeLabel)} 合计，按日</p>
    ${singleChart("安装", PALETTE.teal, r.daily.map((d) => d.installs))}
  </div>
  <div class="section tight">
    <h2><span class="no">2</span>注册趋势</h2>
    <p class="desc">Register 事件数，按日</p>
    ${singleChart("注册", PALETTE.bright, r.daily.map((d) => d.registers))}
  </div>
  <div class="section tight">
    <h2><span class="no">3</span>首充趋势</h2>
    <p class="desc">FirstDeposit 事件数，按日</p>
    ${singleChart("首充", PALETTE.navy, r.daily.map((d) => d.firstDeposits))}
  </div>`}
  ${footer}
</section>

<section class="page">
  ${header(2)}
  <div class="section" style="margin-top:7mm">
    <h2><span class="no">${withCost ? 3 : 4}</span>${escapeXml(meta.scopeLabel)} 明细与环比</h2>
    <p class="desc">近 14 天（${period}）vs 前 14 天（${prevPeriod}）；数值下方为变化率。以<b>首充数</b>变化为准：增幅超过 +20% 整行标绿，降幅超过 -20% 整行标红</p>
    <div class="keyline"><span><i style="background:${PALETTE.upBg};box-shadow:inset 3px 0 0 ${PALETTE.upFg}"></i>首充 &gt; +20%</span><span><i style="background:${PALETTE.downBg};box-shadow:inset 3px 0 0 ${PALETTE.downFg}"></i>首充 &lt; -20%</span><span>— 表示前 14 天无数据，无法比较</span></div>
    <table>
      <thead><tr>
        <th style="width:${withCost ? 31 : 40}%">${unit}</th><th>安装</th><th>注册</th><th>首充</th>${withCost ? `<th>花费<small>${cur}</small></th><th>单个首充花费<small>${cur}</small></th>` : ""}
      </tr></thead>
      <tbody>${emptyHtml}${rowsHtml}${othersHtml}${inactiveHtml}${totalHtml}</tbody>
    </table>
  </div>
  <div class="notes"><b>口径说明</b><br>${meta.notesHtml}</div>
  ${footer}
</section>
</body></html>`;
}
