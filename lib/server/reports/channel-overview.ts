/**
 * 渠道总体情况：投放日报的唯一数据来源，每个项目各出一份。一次取数，同时供 Lark 文字综述（overview-summary.ts）、总体情况图与详细数据 PDF
 * （channel-detail-report.ts）使用，三者数字必然一致
 *
 * 行：Paid 合计 / OEM / DSP / FB / TT / Google Ads-H5 / Google Ads-App / iOS / Organic / GP包-Organic / Total，共十一行
 * 列：昨日、周环比、月环比，各含安装 / 注册 / 首充
 *   - 周环比：昨日所在周的周一 ~ 昨日，对比上周同期（周一出报告时即为完整的上一周对比再上一周）
 *   - 月环比：昨日所在月的 1 号 ~ 昨日，对比上月同日期（1 号出报告时即为完整的上个月；
 *     上月天数不足时截到上月最后一天）
 *
 * 取数：
 *   1. data.adjust_daily_app_metrics（项目×日×应用包×渠道，只取所选项目，首次归因口径）近 60 天首充合计 > 0 的 network 才统计
 *   2. 按 project-channel-rules.ts 归到唯一渠道，再汇总各周期
 *   3. Google Ads-H5 不用 Adjust，取 data.google_ads_daily_event_metrics 所有转化（排除应用广告系列）；
 *      各项目只取自己的客户账号与转化动作，见 google-ads-projects.ts
 * PT Gaming 固定显示全部行；其他项目不显示没有数据的渠道（如 Okada 没有 DSP）。
 * Paid = 七个渠道之和，其中 iOS 为 iOS 自然量，另含极少量 GP 包其他付费来源；Total = Paid + Organic + GP包-Organic。
 * GP包-Organic 为三个 GP 包的 Organic，与 Paid、Organic 平级；Organic 为其余免费量，不含它。
 * 明细：各渠道下按 network 汇总，Google Ads-H5 按 campaign_name 汇总；渠道合计由明细相加得到。
 * 任一所需日期缺数据时抛 ChannelOverviewDataError，由投递侧判为发送失败，避免把缺数当成下降发出去。
 */
import { prisma } from "@/lib/db";
import { PT_GAMING, type AdjustProject } from "@/lib/server/integrations/adjust-projects";
import { GOOGLE_ADS_PROJECTS } from "@/lib/server/integrations/google-ads-projects";
import { classifyForProject, vendorOf } from "./project-channel-rules";
import { isDeprecatedApp, normalizeName, type AdjustChannel } from "./adjust-channel-rules";
import { PALETTE, addDays, changeRate, listDates, type DateWindow } from "./daily-report-core";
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
export type WindowCounts = Record<WindowKey, Counts>;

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
  /** 子项，按本月首充从高到低；Paid（下一层是七个渠道）与 Total 无直接子项 */
  items: OverviewItem[];
}

export interface ChannelOverview {
  project: AdjustProject;
  endDate: string;
  windows: OverviewWindows;
  /** Paid、七个渠道、Organic、GP包-Organic、Total；PT Gaming 固定十一行，其他项目略去没有数据的渠道 */
  rows: OverviewRow[];
  /** 本月 1 号至昨日的每日合计（口径同 Total），供详细数据 PDF 的折线图 */
  daily: Array<Counts & { date: string }>;
  /** OEM 按厂商合并（广告、自然量、导入设备），供文字综述下钻 */
  oemVendors: OverviewItem[];
  /** 统计周期内有 Google Ads-H5 数据而昨日没有：可能停投，也可能该账号同步失败，投递时提示核对 */
  h5Missing?: boolean;
  /** 未匹配 / 暂挂来源在各周期的合计（未计入表格）与名单 */
  pending: { counts: WindowCounts; names: string[] };
}

/** 七个付费渠道，按展示顺序 */
const SUB_CHANNELS = ["OEM", "DSP", "FB", "TT", "Google Ads-H5", "Google Ads-App", "iOS"] as const;

/** 计入 Total 的归类：七个渠道、免费（含 GP 包 Organic）；未匹配来源与 Adjust 自统计的 H5 不计入 */
const IN_TOTAL: ReadonlySet<AdjustChannel | "Google Ads-H5"> = new Set([...SUB_CHANNELS, "free", "gp-organic"] as const);

/** 其他项目的渠道在各周期都没有注册、首充，且安装不足此值时不单列（多为测试包的个位数安装），仍计入合计 */
const MIN_CHANNEL_INSTALLS = 200;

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

/** 首存门槛：近 60 天首充合计 > 0 的 network（规范化名称），跨应用包汇总，废弃包先排除 */
export function depositingNetworks(adjust: AdjustAppFact[], endDate: string): Set<string> {
  const lookbackFrom = addDays(endDate, -(LOOKBACK_DAYS - 1));
  const out = new Set<string>();
  for (const f of adjust) {
    if (f.firstDeposits > 0 && f.statDate >= lookbackFrom && f.statDate <= endDate && !isDeprecatedApp(f.app)) {
      out.add(normalizeName(f.network));
    }
  }
  return out;
}

/** 归类并汇总（纯函数，便于单测） */
export function assembleChannelOverview(endDate: string, adjust: AdjustAppFact[], googleH5: GoogleH5Fact[], project: AdjustProject = PT_GAMING): ChannelOverview {
  const windows = computeOverviewWindows(endDate);
  const depositors = depositingNetworks(adjust, endDate);

  // 渠道 → 子项名 → 各周期合计；OEM 另按厂商汇总一份
  type GroupKey = AdjustChannel | "Google Ads-H5" | "oem-vendor";
  const groups = new Map<GroupKey, Map<string, WindowCounts>>();
  const daily = new Map(listDates(windows.month).map((d) => [d, zeroCounts()]));
  const add = (channel: GroupKey, name: string, statDate: string, c: Counts): void => {
    const day = daily.get(statDate);
    if (day && channel !== "oem-vendor" && IN_TOTAL.has(channel)) addCounts(day, c);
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
    const matched = classifyForProject(project, f.network, f.app);
    if (matched === "excluded") continue;
    // GP 包其他付费来源量极小，不单列，并入 iOS，保证各渠道相加等于 Paid
    const channel = matched === "paid-other" ? "iOS" : matched;
    // GP包-Organic 的 network 都是 Organic，按应用包区分才看得出差异；
    // iOS 里的 Organic 只来自 iOS 包，注明以免与 Organic 渠道混淆
    // 其他项目的自然量分布在多个包，也按应用包列出（PT Gaming 沿用 network，展示为 apk）
    const isOrganic = normalizeName(f.network) === "organic";
    const name = channel === "pending" ? `${f.network} × ${f.app}`
      : channel === "gp-organic" || (channel === "free" && isOrganic && project !== PT_GAMING) ? f.app
      : channel === "iOS" && isOrganic ? "Organic（iOS 自然量）" : f.network;
    add(channel, name, f.statDate, f);
    if (channel === "OEM") add("oem-vendor", vendorOf(f.network, f.app), f.statDate, f);
  }
  for (const f of googleH5) add("Google Ads-H5", f.campaignName, f.statDate, f);

  const of = (c: GroupKey) => sumWindows([...(groups.get(c)?.values() ?? [])]);
  /** 子项：去掉各周期全为 0 的，按本月首充、注册、安装从高到低 */
  const itemsOf = (c: GroupKey): OverviewItem[] =>
    [...(groups.get(c) ?? [])]
      .map(([name, w]) => ({ name, ...w }))
      .filter((i) => WINDOW_KEYS.some((k) => METRICS.some((m) => i[k][m] > 0)))
      .sort((a, b) => b.month.firstDeposits - a.month.firstDeposits || b.month.registers - a.month.registers
        || b.month.installs - a.month.installs || a.name.localeCompare(b.name));
  const subs = SUB_CHANNELS.map((c): OverviewRow => ({ label: c, kind: "sub", items: itemsOf(c), ...of(c) }));
  const paid = sumWindows(subs);
  const gpOrganic: OverviewRow = { label: "GP包-Organic", kind: "gpOrganic", items: itemsOf("gp-organic"), ...of("gp-organic") };
  const organic = of("free");
  const isListed = (r: OverviewRow) => project === PT_GAMING
    || WINDOW_KEYS.some((k) => r[k].registers > 0 || r[k].firstDeposits > 0 || r[k].installs >= MIN_CHANNEL_INSTALLS);

  return {
    project,
    endDate,
    windows,
    rows: [
      { label: "Paid", kind: "paid", items: [], ...paid },
      ...subs.filter(isListed),
      { label: "Organic", kind: "organic", items: itemsOf("free"), ...organic },
      ...[gpOrganic].filter(isListed),
      { label: "Total", kind: "total", items: [], ...sumWindows([paid, organic, gpOrganic]) },
    ],
    daily: [...daily].map(([date, c]) => ({ date, ...c })),
    oemVendors: itemsOf("oem-vendor"),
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

export function assertComplete(source: string, have: Iterable<string>, need: string[], hint: string): void {
  const set = new Set(have);
  const missing = need.filter((d) => !set.has(d));
  if (missing.length) {
    throw new ChannelOverviewDataError(`${source} 缺 ${missing.length} 天数据（${missing[0]} … ${missing.at(-1)}），请先补数：${hint}`);
  }
}

/** 某项目的 Adjust 日×应用包×渠道明细；firstBets 供「pt options」日报用 */
export const loadAdjustAppFacts = (project: AdjustProject, from: string, to: string) =>
  prisma.$queryRawUnsafe<Array<AdjustAppFact & { firstBets: number }>>(
    `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate", app, network,
            installs::float8 AS installs, register_cnt::float8 AS registers, first_deposit_cnt::float8 AS "firstDeposits",
            first_bet_cnt::float8 AS "firstBets"
       FROM data.adjust_daily_app_metrics
      WHERE project = $3 AND stat_date BETWEEN $1::date AND $2::date`,
    from,
    to,
    project,
  );

/** 某项目的 Google Ads-H5 日×Campaign 明细。应用广告系列（MULTI_CHANNEL）属于 Google Ads-App，由 Adjust 统计，这里排除 */
export const loadGoogleH5Facts = (project: AdjustProject, from: string, to: string) => {
  const ads = GOOGLE_ADS_PROJECTS[project];
  return prisma.$queryRawUnsafe<GoogleH5Fact[]>(
    `SELECT to_char(e.stat_date, 'YYYY-MM-DD') AS "statDate", e.campaign_name AS "campaignName",
            COALESCE(SUM(e.all_conversions) FILTER (WHERE e.action_aliasname = ANY($3::text[])), 0)::float8 AS installs,
            COALESCE(SUM(e.all_conversions) FILTER (WHERE e.action_name = ANY($4::text[])), 0)::float8 AS registers,
            COALESCE(SUM(e.all_conversions) FILTER (WHERE e.action_name = ANY($5::text[])), 0)::float8 AS "firstDeposits"
       FROM data.google_ads_daily_event_metrics e
      WHERE e.stat_date BETWEEN $1::date AND $2::date
        AND e.customer_id = ANY($6::text[])
        AND NOT EXISTS (
          SELECT 1 FROM data.google_ads_daily_metrics m
           WHERE m.customer_id = e.customer_id AND m.campaign_id = e.campaign_id
             AND m.advertising_channel_type = 'MULTI_CHANNEL')
      GROUP BY e.stat_date, e.campaign_name`,
    from,
    to,
    [...ads.installAliases],
    [...ads.registerActions],
    [...ads.firstDepositActions],
    [...ads.customerIds],
  );
};

/** 从库中取某项目的数据并组装 */
export async function loadChannelOverview(endDate: string, project: AdjustProject = PT_GAMING): Promise<ChannelOverview> {
  const windows = computeOverviewWindows(endDate);
  const need = requiredDates(windows);
  const lookbackFrom = addDays(endDate, -(LOOKBACK_DAYS - 1));
  const from = need[0]! < lookbackFrom ? need[0]! : lookbackFrom;
  const [adjust, google] = await Promise.all([
    loadAdjustAppFacts(project, from, endDate),
    loadGoogleH5Facts(project, need[0]!, endDate),
  ]);

  assertComplete("Adjust 应用包日表", adjust.map((r) => r.statDate), need,
    `npx tsx scripts/sync-adjust-data.ts --from ${from} --to ${endDate} --app-only`);
  let googleDates = google.map((r) => r.statDate);
  const have = new Set(googleDates);
  if (project !== PT_GAMING && need.some((d) => !have.has(d))) {
    // 其他项目可能有几天没投放，本项目没有数据不算缺；但全部账号都没有数据说明当天没同步，不能当成 0 发出去
    googleDates = (await prisma.$queryRawUnsafe<Array<{ statDate: string }>>(
      `SELECT DISTINCT to_char(stat_date, 'YYYY-MM-DD') AS "statDate" FROM data.google_ads_daily_event_metrics
        WHERE stat_date BETWEEN $1::date AND $2::date`,
      need[0]!,
      endDate,
    )).map((r) => r.statDate);
  }
  assertComplete("Google Ads 事件表", googleDates, need,
    `npx tsx scripts/sync-google-ads-data.ts --from ${need[0]} --to ${endDate} --tables daily,event`);
  return {
    ...assembleChannelOverview(endDate, adjust, google, project),
    h5Missing: have.size > 0 && !have.has(endDate),
  };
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
<html lang="zh-CN"><head><meta charset="utf-8"><title>${o.project} 渠道总体情况 ${o.endDate}</title>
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
  <h1>${o.project} 渠道总体情况</h1>
  <p class="asof">数据截至 ${o.endDate}（UTC+8）</p>
  <table>
    <colgroup><col class="name"><col span="9"></colgroup>
    ${overviewTableHead(o.windows)}
    <tbody>${rows}</tbody>
  </table>
</div></body></html>`;
}
