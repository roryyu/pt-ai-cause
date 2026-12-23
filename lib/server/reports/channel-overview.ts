/**
 * 渠道总体情况：Adjust 日报的唯一数据来源。一次取数，同时供 Lark 文字综述、总体情况图与详细数据 PDF
 * （channel-detail-report.ts）使用，三者数字必然一致
 *
 * 行：Paid 合计 / OEM / DSP / FB / TT / Google Ads-H5 / Google Ads-App / Organic / GP包-Organic / Total，共十行
 * 列：昨日、周环比、月环比，各含安装 / 注册 / 首充
 *   - 周环比：昨日所在周的周一 ~ 昨日，对比上周同期（周一出报告时即为完整的上一周对比再上一周）
 *   - 月环比：昨日所在月的 1 号 ~ 昨日，对比上月同日期（1 号出报告时即为完整的上个月；
 *     上月天数不足时截到上月最后一天）
 *
 * 取数：
 *   1. data.adjust_daily_app_metrics（日×应用包×渠道）近 60 天首充合计 > 0 的 network 才统计
 *   2. 按 adjust-channel-rules.ts 归到唯一渠道，再汇总各周期
 *   3. Google Ads-H5 不用 Adjust，取 data.google_ads_daily_event_metrics 所有转化（排除应用广告系列）
 * Paid = 六个渠道 + iOS 自然量 + GP 包其他付费来源（后两项在图中不单列，在详细数据 PDF 中列为「iOS」）；Total = Paid + Organic + GP包-Organic。
 * GP包-Organic 为三个 GP 包的 Organic，与 Paid、Organic 平级；Organic 为其余免费量，不含它。
 * 明细：各渠道下按 network 汇总，Google Ads-H5 按 campaign_name 汇总；渠道合计由明细相加得到。
 * 任一所需日期缺数据时抛 ChannelOverviewDataError，由投递侧判为发送失败，避免把缺数当成下降发出去。
 */
import { prisma } from "@/lib/db";
import { classifyAdjust, isDeprecatedApp, normalizeName, type AdjustChannel } from "./adjust-channel-rules";
import { PALETTE, addDays, changeRate, listDates, type DateWindow } from "./daily-report-core";
import { REPORT_EVENT_MAP } from "./google-ads-daily-report";
import { escapeXml } from "./svg-line-chart";

/** 首存门槛回看天数：近 60 天首充合计为 0 的 network 不统计 */
export const LOOKBACK_DAYS = 60;

export interface Counts {
  installs: number;
  registers: number;
  firstDeposits: number;
}
const METRICS = ["installs", "registers", "firstDeposits"] as const;

export interface OverviewWindows {
  yesterday: DateWindow;
  /** 前日：只用于 Lark 文字综述，图中不展示 */
  dayBefore: DateWindow;
  week: DateWindow;
  prevWeek: DateWindow;
  month: DateWindow;
  prevMonth: DateWindow;
}
const WINDOW_KEYS = ["yesterday", "dayBefore", "week", "prevWeek", "month", "prevMonth"] as const;
type WindowKey = (typeof WINDOW_KEYS)[number];
type WindowCounts = Record<WindowKey, Counts>;

/** 各周期起止日期，均以统计截止日（昨日）为锚点 */
export function computeOverviewWindows(endDate: string): OverviewWindows {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate)) throw new Error(`非法日期：${endDate}`);
  // 周一为 0 … 周日为 6
  const weekday = (new Date(`${endDate}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = addDays(endDate, -weekday);
  const monthStart = `${endDate.slice(0, 7)}-01`;
  const prevMonthEnd = addDays(monthStart, -1);
  const sameDay = `${prevMonthEnd.slice(0, 7)}-${endDate.slice(8)}`;
  return {
    yesterday: { from: endDate, to: endDate },
    dayBefore: { from: addDays(endDate, -1), to: addDays(endDate, -1) },
    week: { from: monday, to: endDate },
    prevWeek: { from: addDays(monday, -7), to: addDays(endDate, -7) },
    month: { from: monthStart, to: endDate },
    prevMonth: { from: `${prevMonthEnd.slice(0, 7)}-01`, to: sameDay < prevMonthEnd ? sameDay : prevMonthEnd },
  };
}

/** Adjust 日×应用包×渠道 明细 */
export interface AdjustAppFact extends Counts {
  statDate: string;
  app: string;
  network: string;
}
/** Google Ads H5 日×Campaign 明细 */
export interface GoogleH5Fact extends Counts {
  statDate: string;
  campaignName: string;
}

/** 渠道下的子项：network；Google Ads-H5 为 Campaign，GP包-Organic 为应用包 */
export interface OverviewItem extends WindowCounts {
  name: string;
}

export interface OverviewRow extends WindowCounts {
  label: string;
  kind: "paid" | "sub" | "organic" | "gpOrganic" | "total";
  /** 子项，按本月首充从高到低；Paid（下一层是六个渠道）与 Total 无直接子项 */
  items: OverviewItem[];
}

export interface ChannelOverview {
  endDate: string;
  windows: OverviewWindows;
  /** 固定十行：Paid、六个渠道、Organic、GP包-Organic、Total */
  rows: OverviewRow[];
  /** 本月 1 号至昨日的每日合计（口径同 Total），供详细数据 PDF 的折线图 */
  daily: Array<Counts & { date: string }>;
  /** 计入 Paid 但不属于六个渠道的来源（iOS 自然量、GP 包其他付费来源）：图中不单列，详细数据 PDF 列在六个渠道之后 */
  paidOther: OverviewRow;
  /** 未匹配 / 暂挂来源在各周期的合计（未计入表格）与名单 */
  pending: { counts: WindowCounts; names: string[] };
}

/** 图中六个付费渠道，按展示顺序 */
const SUB_CHANNELS = ["OEM", "DSP", "FB", "TT", "Google Ads-H5", "Google Ads-App"] as const;

/** 计入 Total 的归类：六个渠道、其他付费、免费（含 GP 包 Organic）；未匹配来源与 Adjust 自统计的 H5 不计入 */
const IN_TOTAL: ReadonlySet<AdjustChannel | "Google Ads-H5"> = new Set([...SUB_CHANNELS, "paid-other", "free", "gp-organic"] as const);

const zeroCounts = (): Counts => ({ installs: 0, registers: 0, firstDeposits: 0 });
const zeroWindows = (): WindowCounts => ({
  yesterday: zeroCounts(), dayBefore: zeroCounts(), week: zeroCounts(), prevWeek: zeroCounts(), month: zeroCounts(), prevMonth: zeroCounts(),
});
const addCounts = (a: Counts, b: Counts) => {
  for (const m of METRICS) a[m] += b[m];
};
const sumWindows = (parts: WindowCounts[]): WindowCounts => {
  const out = zeroWindows();
  for (const p of parts) for (const k of WINDOW_KEYS) addCounts(out[k], p[k]);
  return out;
};

/** 归类并汇总（纯函数，便于单测） */
export function assembleChannelOverview(endDate: string, adjust: AdjustAppFact[], googleH5: GoogleH5Fact[]): ChannelOverview {
  const windows = computeOverviewWindows(endDate);
  const lookbackFrom = addDays(endDate, -(LOOKBACK_DAYS - 1));

  // 首存门槛：按 network 跨应用包汇总，废弃包先排除
  const depositors = new Set<string>();
  for (const f of adjust) {
    if (f.firstDeposits > 0 && f.statDate >= lookbackFrom && f.statDate <= endDate && !isDeprecatedApp(f.app)) {
      depositors.add(normalizeName(f.network));
    }
  }

  // 渠道 → 子项名 → 各周期合计
  const groups = new Map<AdjustChannel | "Google Ads-H5", Map<string, WindowCounts>>();
  const daily = new Map(listDates(windows.month).map((d) => [d, zeroCounts()]));
  const add = (channel: AdjustChannel | "Google Ads-H5", name: string, statDate: string, c: Counts): void => {
    const day = daily.get(statDate);
    if (day && IN_TOTAL.has(channel)) addCounts(day, c);
    for (const k of WINDOW_KEYS) {
      if (statDate < windows[k].from || statDate > windows[k].to) continue;
      let items = groups.get(channel);
      if (!items) groups.set(channel, (items = new Map()));
      let t = items.get(name);
      if (!t) items.set(name, (t = zeroWindows()));
      addCounts(t[k], c);
    }
  };

  for (const f of adjust) {
    if (!depositors.has(normalizeName(f.network))) continue;
    const channel = classifyAdjust(f.network, f.app);
    if (channel === "excluded") continue;
    // GP包-Organic 的 network 都是 Organic，按应用包区分才看得出差异；
    // paid-other 里的 Organic 只来自 iOS 包，注明以免与 Organic 渠道混淆
    const name = channel === "pending" ? `${f.network} × ${f.app}`
      : channel === "gp-organic" ? f.app
      : channel === "paid-other" && normalizeName(f.network) === "organic" ? "Organic（iOS 自然量）" : f.network;
    add(channel, name, f.statDate, f);
  }
  for (const f of googleH5) add("Google Ads-H5", f.campaignName, f.statDate, f);

  const of = (c: AdjustChannel | "Google Ads-H5") => sumWindows([...(groups.get(c)?.values() ?? [])]);
  /** 子项：去掉各周期全为 0 的，按本月首充、注册、安装从高到低 */
  const itemsOf = (c: AdjustChannel | "Google Ads-H5"): OverviewItem[] =>
    [...(groups.get(c) ?? [])]
      .map(([name, w]) => ({ name, ...w }))
      .filter((i) => WINDOW_KEYS.some((k) => METRICS.some((m) => i[k][m] > 0)))
      .sort((a, b) => b.month.firstDeposits - a.month.firstDeposits || b.month.registers - a.month.registers
        || b.month.installs - a.month.installs || a.name.localeCompare(b.name));
  const subs = SUB_CHANNELS.map((c): OverviewRow => ({ label: c, kind: "sub", items: itemsOf(c), ...of(c) }));
  const paidOther: OverviewRow = { label: "iOS", kind: "sub", items: itemsOf("paid-other"), ...of("paid-other") };
  const paid = sumWindows([...subs, paidOther]);
  const gpOrganic: OverviewRow = { label: "GP包-Organic", kind: "gpOrganic", items: itemsOf("gp-organic"), ...of("gp-organic") };
  const organic = of("free");

  return {
    endDate,
    windows,
    rows: [
      { label: "Paid", kind: "paid", items: [], ...paid },
      ...subs,
      { label: "Organic", kind: "organic", items: itemsOf("free"), ...organic },
      gpOrganic,
      { label: "Total", kind: "total", items: [], ...sumWindows([paid, organic, gpOrganic]) },
    ],
    daily: [...daily].map(([date, c]) => ({ date, ...c })),
    paidOther,
    pending: { counts: of("pending"), names: itemsOf("pending").map((i) => i.name).sort() },
  };
}

/** 所需日期缺数据：不出图，提示补数 */
export class ChannelOverviewDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelOverviewDataError";
  }
}

/** 前日与各环比周期用到的全部日期 */
function requiredDates(w: OverviewWindows): string[] {
  return [...new Set([w.prevMonth, w.month, w.prevWeek, w.week, w.dayBefore].flatMap(listDates))].sort();
}

function assertComplete(source: string, have: Iterable<string>, need: string[], hint: string): void {
  const set = new Set(have);
  const missing = need.filter((d) => !set.has(d));
  if (missing.length) {
    throw new ChannelOverviewDataError(`${source} 缺 ${missing.length} 天数据（${missing[0]} … ${missing.at(-1)}），请先补数：${hint}`);
  }
}

/** 从库中取数并组装 */
export async function loadChannelOverview(endDate: string): Promise<ChannelOverview> {
  const windows = computeOverviewWindows(endDate);
  const need = requiredDates(windows);
  const lookbackFrom = addDays(endDate, -(LOOKBACK_DAYS - 1));
  const from = need[0]! < lookbackFrom ? need[0]! : lookbackFrom;

  const [adjust, google] = await Promise.all([
    prisma.$queryRawUnsafe<AdjustAppFact[]>(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate", app, network,
              installs::float8 AS installs, register_cnt::float8 AS registers, first_deposit_cnt::float8 AS "firstDeposits"
         FROM data.adjust_daily_app_metrics
        WHERE stat_date BETWEEN $1::date AND $2::date`,
      from,
      endDate,
    ),
    // 应用广告系列（MULTI_CHANNEL）属于 Google Ads-App，由 Adjust 统计，这里排除
    prisma.$queryRawUnsafe<GoogleH5Fact[]>(
      `SELECT to_char(e.stat_date, 'YYYY-MM-DD') AS "statDate", e.campaign_name AS "campaignName",
              COALESCE(SUM(e.all_conversions) FILTER (WHERE e.action_aliasname = ANY($3::text[])), 0)::float8 AS installs,
              COALESCE(SUM(e.all_conversions) FILTER (WHERE e.action_name = ANY($4::text[])), 0)::float8 AS registers,
              COALESCE(SUM(e.all_conversions) FILTER (WHERE e.action_name = ANY($5::text[])), 0)::float8 AS "firstDeposits"
         FROM data.google_ads_daily_event_metrics e
        WHERE e.stat_date BETWEEN $1::date AND $2::date
          AND NOT EXISTS (
            SELECT 1 FROM data.google_ads_daily_metrics m
             WHERE m.customer_id = e.customer_id AND m.campaign_id = e.campaign_id
               AND m.advertising_channel_type = 'MULTI_CHANNEL')
        GROUP BY e.stat_date, e.campaign_name`,
      need[0]!,
      endDate,
      [...REPORT_EVENT_MAP.installAliases],
      [...REPORT_EVENT_MAP.registerActions],
      [...REPORT_EVENT_MAP.firstDepositActions],
    ),
  ]);

  assertComplete("Adjust 应用包日表", adjust.map((r) => r.statDate), need,
    `npx tsx scripts/sync-adjust-data.ts --from ${from} --to ${endDate} --app-only`);
  assertComplete("Google Ads 事件表", google.map((r) => r.statDate), need,
    `npx tsx scripts/sync-google-ads-data.ts --from ${need[0]} --to ${endDate} --tables daily,event`);
  return assembleChannelOverview(endDate, adjust, google);
}

// ───────────────────────────── 图片 HTML ─────────────────────────────

/** 图片宽度（CSS 像素，截图时 2 倍清晰度） */
export const OVERVIEW_WIDTH = 1180;

const num = (v: number) => Math.round(v).toLocaleString("en-US");
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
const range = (w: DateWindow) => (w.from === w.to ? md(w.from) : `${md(w.from)}–${md(w.to)}`);

/** 环比：上升绿、下降红；上期为 0 无法比较显示 — */
function delta(cur: number, prev: number): string {
  const rate = changeRate(cur, prev);
  if (rate === null) return `<span class="d none">—</span>`;
  const text = `${Math.abs(rate * 100).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  if (Number((rate * 100).toFixed(1)) === 0) return `<span class="d none">0.0%</span>`;
  return rate > 0 ? `<span class="d up">▲ ${text}</span>` : `<span class="d down">▼ ${text}</span>`;
}

/** 综述中每个指标最多列几个细分渠道作为原因 */
const MAX_DRIVERS = 3;
/** 细分渠道的增减达到所属大类前日值的此比例才列出，略去零碎波动 */
const MIN_DRIVER_SHARE = 0.005;
const METRIC_NAMES = { installs: "安装", registers: "注册", firstDeposits: "首充" } as const;

type SummaryGroup = "Paid" | "Organic" | "GP包-Organic";

/** 大类下的细分渠道：OEM、DSP、FB、TT 到 network，Google Ads 与 iOS 各作为一个渠道；Organic 到 network，名称同详细数据 PDF；GP包-Organic 到应用包 */
function subChannels(o: ChannelOverview, label: SummaryGroup): OverviewItem[] {
  const row = (l: string) => o.rows.find((r) => r.label === l)!;
  const whole = (r: OverviewRow): OverviewItem => ({ ...r, name: r.label });
  const isOrganic = (i: OverviewItem) => normalizeName(i.name) === "organic";
  if (label === "GP包-Organic") return row(label).items;
  if (label === "Organic") {
    return row("Organic").items.map((i) => (isOrganic(i) ? { ...i, name: "apk" } : i));
  }
  return [
    ...["OEM", "DSP", "FB", "TT"].flatMap((c) => row(c).items.map((i) => (isOrganic(i) ? { ...i, name: `${c} Organic` } : i))),
    ...["Google Ads-H5", "Google Ads-App"].map((c) => whole(row(c))),
    whole(o.paidOther),
  ];
}

/**
 * 某大类某指标升降的原因：与大类同方向的细分渠道，按增减数量从大到小（小渠道的百分比再大也排不到前面）。
 * 都达不到门槛时取影响最大的一个，保证有升降就有原因
 */
function drivers(o: ChannelOverview, label: SummaryGroup, m: (typeof METRICS)[number]): OverviewItem[] {
  const total = o.rows.find((r) => r.label === label)!;
  const sign = Math.sign(total.yesterday[m] - total.dayBefore[m]);
  const min = Math.max(1, total.dayBefore[m] * MIN_DRIVER_SHARE);
  const diff = (i: OverviewItem) => (i.yesterday[m] - i.dayBefore[m]) * sign;
  const same = subChannels(o, label).filter((i) => diff(i) > 0).sort((x, y) => diff(y) - diff(x));
  const main = same.filter((i) => diff(i) >= min).slice(0, MAX_DRIVERS);
  return main.length ? main : same.slice(0, 1);
}

/** 较前日的升降百分比（一位小数）；前日为 0 时返回 null */
function changePct(cur: number, prev: number): number | null {
  const rate = changeRate(cur, prev);
  return rate === null ? null : Number((rate * 100).toFixed(1));
}

/**
 * Lark 文字综述：Total / Organic / GP包-Organic / Paid 昨日各指标及较前日的升降，
 * 除 Total 外逐项说明升降的原因（哪些细分渠道、各自升降多少）
 */
export function overviewSummaryText(o: ChannelOverview): string {
  const change = (cur: number, prev: number) => {
    const pct = changePct(cur, prev);
    if (pct === null) return "前日为 0";
    return pct === 0 ? "持平" : `${pct > 0 ? "↑" : "↓"}${Math.abs(pct).toFixed(1)}%`;
  };
  const lines = (["Total", "Organic", "GP包-Organic", "Paid"] as const).flatMap((label) => {
    const r = o.rows.find((x) => x.label === label)!;
    const head = `${label}：${METRICS.map((m) => `${METRIC_NAMES[m]} ${num(r.yesterday[m])}（${change(r.yesterday[m], r.dayBefore[m])}）`).join("，")}`;
    if (label === "Total") return [head];
    const reasons = METRICS.flatMap((m) => {
      if (r.yesterday[m] === r.dayBefore[m] || changePct(r.yesterday[m], r.dayBefore[m]) === 0) return []; // 持平不解释
      const word = r.yesterday[m] > r.dayBefore[m] ? "上升" : "下降";
      const ds = drivers(o, label, m);
      const text = ds.map((d) => {
        const pct = changePct(d.yesterday[m], d.dayBefore[m]);
        return pct === null ? `${d.name} 新增 ${num(d.yesterday[m])}` : `${d.name} ${word} ${Math.abs(pct).toFixed(1)}%`;
      }).join("、");
      return text ? [`  · ${METRIC_NAMES[m]}${word}是因为 ${text}`] : [];
    });
    return [head, ...reasons];
  });
  return [`昨日（${range(o.windows.yesterday)}）较前日（${range(o.windows.dayBefore)}）：`, ...lines].join("\n");
}

/** 表头（两行）：总体情况图与详细数据 PDF 共用 */
export function overviewTableHead(w: OverviewWindows): string {
  const metricHeads = `<th class="g">安装</th><th>注册</th><th>首充</th>`;
  return `<thead>
      <tr><th rowspan="2">渠道分类</th><th colspan="3" class="g">昨日<small>${range(w.yesterday)}</small></th><th colspan="3" class="g">周环比<small>${range(w.week)} 对比 ${range(w.prevWeek)}</small></th><th colspan="3" class="g">月环比<small>${range(w.month)} 对比 ${range(w.prevMonth)}</small></th></tr>
      <tr>${metricHeads}${metricHeads}${metricHeads}</tr>
    </thead>`;
}

/** 一行的九个指标单元格：昨日三列只有数值，周、月环比数值下方带升降 */
export function overviewMetricCells(r: WindowCounts): string {
  const cells = (cur: Counts, prev?: Counts) =>
    METRICS.map((m, i) => `<td${i === 0 ? ' class="g"' : ""}><b>${num(cur[m])}</b>${prev ? delta(cur[m], prev[m]) : ""}</td>`).join("");
  return cells(r.yesterday) + cells(r.week, r.prevWeek) + cells(r.month, r.prevMonth);
}

/** 渲染总体情况图 HTML（根节点 #overview，供截图） */
export function renderChannelOverviewHtml(o: ChannelOverview): string {
  const rows = o.rows.map((r) => `<tr class="${r.kind}"><th scope="row">${escapeXml(r.label)}</th>${overviewMetricCells(r)}</tr>`).join("");

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>渠道总体情况 ${o.endDate}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #fff; font-family: "Helvetica Neue", Helvetica, Arial, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif; color: ${PALETTE.navy}; }
  #overview { width: ${OVERVIEW_WIDTH}px; padding: 32px 36px 28px; background: #fff; border-top: 6px solid ${PALETTE.navy}; }
  h1 { margin: 0; font-size: 28px; line-height: 1.2; font-weight: 800; }
  .asof { margin: 6px 0 20px; font-size: 15px; color: ${PALETTE.grey}; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; table-layout: fixed; }
  col.name { width: 172px; }
  thead th { background: ${PALETTE.navy}; color: #fff; font-size: 14px; font-weight: 600; text-align: right; padding: 6px 12px 10px; }
  thead tr:first-child th { font-size: 17px; font-weight: 700; text-align: center; padding: 11px 12px 5px; }
  thead tr:first-child th small { display: block; margin-top: 2px; font-size: 13px; font-weight: 400; color: #C9D6E2; }
  thead tr:first-child th:first-child { text-align: left; vertical-align: middle; }
  thead .g { border-left: 1px solid #4A6684; }
  tbody th { text-align: left; font-size: 16px; font-weight: 600; padding: 9px 12px; white-space: nowrap; }
  tbody td { text-align: right; padding: 9px 12px; vertical-align: middle; }
  tbody th, tbody td { border-bottom: 1px solid ${PALETTE.line}; }
  tbody td.g { border-left: 1px solid ${PALETTE.line}; }
  td b { display: block; font-size: 16px; font-weight: 600; line-height: 1.25; }
  .d { display: block; margin-top: 2px; font-size: 13px; font-weight: 600; white-space: nowrap; }
  .d.up { color: ${PALETTE.upFg}; } .d.down { color: ${PALETTE.downFg}; } .d.none { color: #7A868F; }
  tr.sub th { padding-left: 30px; font-weight: 500; }
  tr.paid th, tr.paid td, tr.organic th, tr.organic td, tr.gpOrganic th, tr.gpOrganic td { background: #EAF1F6; }
  tr.paid th, tr.organic th, tr.gpOrganic th, tr.paid b, tr.organic b, tr.gpOrganic b { font-weight: 800; }
  tr.total th, tr.total td { background: #D6E3ED; border-top: 2px solid ${PALETTE.navy}; border-bottom: 2px solid ${PALETTE.navy}; }
  tr.total th, tr.total b { font-weight: 800; }
</style></head>
<body><div id="overview">
  <h1>渠道总体情况</h1>
  <p class="asof">数据截至 ${o.endDate}（UTC+8）</p>
  <table>
    <colgroup><col class="name"><col span="9"></colgroup>
    ${overviewTableHead(o.windows)}
    <tbody>${rows}</tbody>
  </table>
</div></body></html>`;
}
