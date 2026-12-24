/**
 * 渠道详细数据 PDF（投放日报附件）：上方为本月每日安装、注册、首充折线图（口径同 Total），下方为明细表。表头、周期与口径同渠道总体情况图，每个渠道下展开子项
 *
 * 层级：第一层 Paid / Organic / GP包-Organic / Total；第二层为 Paid 下的七个渠道；第三层为子项，按 network 汇总，Google Ads-H5 按 campaign_name 汇总。
 * PT Gaming 的 Organic 下只列 web 与 Organic（显示为 apk，不含 GP 包）；其他项目的 Organic 按应用包列出。iOS 为 iOS 自然量，另含极少量 GP 包其他付费来源。
 * 第一、二层始终显示；安装量小的子项（含 Google Ads-H5 的 Campaign）只在展示时隐藏（isItemVisible），各级合计仍包含它们。
 * 数据直接使用 loadChannelOverview 的结果，不再单独查询。A4 纵向，跨页自动重复表头，页脚带页码。
 */
import { overviewMetricCells, overviewTableHead, type ChannelOverview, type OverviewItem, type OverviewRow } from "./channel-overview";
import { PT_GAMING, type AdjustProject } from "@/lib/server/integrations/adjust-projects";
import { normalizeName } from "./adjust-channel-rules";
import { PALETTE } from "./daily-report-core";
import { escapeXml, renderLineChart } from "./svg-line-chart";

/** 子项展示门槛：昨日安装低于此值时不列出 */
export const MIN_VISIBLE_INSTALLS = 200;

/** 子项是否列出，所有渠道同一规则 */
export function isItemVisible(i: OverviewItem): boolean {
  return i.yesterday.installs >= MIN_VISIBLE_INSTALLS;
}

/** PT Gaming 的 Organic 渠道只列这两个 network 及其显示名，其余仅计入合计 */
const ORGANIC_ITEM_NAMES = new Map([["web", "web"], ["organic", "apk"]]);

/** 渠道下要列出的子项（只影响展示，不影响合计） */
export function visibleItems(r: OverviewRow, project: AdjustProject): OverviewItem[] {
  const items = r.items.filter(isItemVisible);
  if (r.kind !== "organic" || project !== PT_GAMING) return items;
  return items.flatMap((i) => {
    const name = ORGANIC_ITEM_NAMES.get(normalizeName(i.name));
    return name ? [{ ...i, name }] : [];
  });
}

/** 折线颜色：已按白底校验色觉障碍可区分度与对比度 */
const CHART_SERIES = [
  { key: "installs", name: "安装", color: "#006699" },
  { key: "registers", name: "注册", color: "#00A499" },
  { key: "firstDeposits", name: "首充", color: "#C8690F" },
] as const;

/** 本月每日折线图。安装约为注册、首充的十倍，用同一条对数轴才能都看清 */
function dailyChart(o: ChannelOverview): string {
  const chart = renderLineChart({
    labels: o.daily.map((d) => `${Number(d.date.slice(5, 7))}/${Number(d.date.slice(8))}`),
    series: CHART_SERIES.map((s) => ({ name: s.name, color: s.color, values: o.daily.map((d) => d[s.key]) })),
    width: 720,
    height: 126, // 留出空间，使常见行数的表格能排在一页内
    log: true,
    endNames: true,
  });
  const legend = CHART_SERIES.map((s) => `<span><i style="background:${s.color}"></i>${s.name}</span>`).join("");
  return `<section class="daily"><h2>${Number(o.endDate.slice(5, 7))} 月每日趋势（Total）<small>对数刻度</small></h2><div class="legend">${legend}</div>${chart}</section>`;
}

/** 渲染详细数据 HTML（打印为 PDF） */
export function renderChannelDetailHtml(o: ChannelOverview): string {
  // 每个渠道一个 tbody：渠道合计行 + 子项行；子项名下标注所属渠道，跨页后仍能辨认
  const blocks = o.rows
    .map((r) => {
      const items = visibleItems(r, o.project)
        .map((i) => `<tr class="item"><th scope="row">${escapeXml(i.name)}<small>${escapeXml(r.label)}</small></th>${overviewMetricCells(i)}</tr>`)
        .join("");
      return `<tbody class="${r.kind}"><tr class="head"><th scope="row">${escapeXml(r.label)}</th>${overviewMetricCells(r)}</tr>${items}</tbody>`;
    })
    .join("");
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${o.project} 渠道详细数据 ${o.endDate}</title>
<style>
  @page {
    size: A4; margin: 11mm 10mm 13mm;
    @bottom-left { content: "${o.project} 渠道详细数据 · 数据截至 ${o.endDate}"; font: 8px "Helvetica Neue", Arial, "PingFang SC", "Noto Sans CJK SC", sans-serif; color: #6B7680; }
    @bottom-right { content: "第 " counter(page) " / " counter(pages) " 页"; font: 8px "Helvetica Neue", Arial, "PingFang SC", "Noto Sans CJK SC", sans-serif; color: #6B7680; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Helvetica Neue", Helvetica, Arial, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif; color: ${PALETTE.navy}; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  h1 { margin: 0; padding-top: 4mm; border-top: 5px solid ${PALETTE.navy}; font-size: 22px; line-height: 1.2; font-weight: 800; }
  .asof { margin: 1mm 0 3mm; font-size: 10.5px; color: ${PALETTE.grey}; }
  .daily { position: relative; margin: 0 0 2mm; break-inside: avoid; }
  .daily h2 { margin: 0; font-size: 11px; line-height: 1.3; font-weight: 700; }
  .daily h2 small { margin-left: 6px; font-size: 8px; font-weight: 400; color: ${PALETTE.grey}; }
  .daily .legend { position: absolute; top: 1px; right: 0; font-size: 9px; }
  .daily .legend span { margin-left: 12px; }
  .daily .legend i { display: inline-block; width: 12px; height: 2px; margin-right: 4px; vertical-align: middle; }
  .daily svg { display: block; }
  .daily .axis { font-size: 8px; fill: ${PALETTE.grey}; }
  .daily .endlabel { font-size: 9px; font-weight: 600; fill: ${PALETTE.navy}; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; font-variant-numeric: tabular-nums; }
  col.name { width: 24%; }
  thead { display: table-header-group; }
  thead th { background: ${PALETTE.navy}; color: #fff; font-size: 9px; font-weight: 600; text-align: right; padding: 2px 5px 5px; }
  thead tr:first-child th { font-size: 10.5px; font-weight: 700; text-align: center; padding: 5px 4px 2px; }
  thead tr:first-child th small { display: block; margin-top: 1px; font-size: 8px; font-weight: 400; color: #C9D6E2; }
  thead tr:first-child th:first-child { text-align: left; vertical-align: middle; padding-left: 7px; }
  /* 同色边框盖住 PDF 中相邻单元格之间的细缝 */
  thead th { border: 1px solid ${PALETTE.navy}; }
  thead th.g { border-left-color: #4A6684; }
  tr { break-inside: avoid; }
  tr.head { break-after: avoid; }
  tbody th { text-align: left; font-size: 9px; font-weight: 500; line-height: 1.2; padding: 1.5px 5px 1.5px 18px; overflow-wrap: anywhere; }
  tbody th small { display: block; font-size: 7px; font-weight: 400; color: #8A949C; }
  tbody td { text-align: right; padding: 1.5px 5px; vertical-align: middle; }
  tbody th, tbody td { border-bottom: 1px solid ${PALETTE.line}; }
  tbody td.g { border-left: 1px solid ${PALETTE.line}; }
  td b { display: block; font-size: 9px; font-weight: 500; line-height: 1.2; }
  .d { display: block; font-size: 7.5px; font-weight: 600; line-height: 1.25; white-space: nowrap; }
  .d.up { color: ${PALETTE.upFg}; } .d.down { color: ${PALETTE.downFg}; } .d.none { color: #7A868F; }
  /* 第一层：Paid / Organic / GP包-Organic / Total */
  tr.head th, tr.head td { background: #C9DAE7; border-top: 1.5px solid ${PALETTE.navy}; }
  tr.head th { font-size: 12px; font-weight: 800; padding: 5px 5px 5px 7px; }
  tr.head td b { font-size: 9.5px; font-weight: 800; }
  /* 第二层：Paid 下的七个渠道 */
  .sub tr.head th, .sub tr.head td { background: #EDF3F7; border-top: 1px solid ${PALETTE.line}; }
  .sub tr.head th { font-size: 10px; font-weight: 700; padding: 3px 5px 3px 18px; }
  .sub tr.head td b { font-size: 9px; font-weight: 700; }
  /* 第三层：第二层分类的子项再缩进一级 */
  .sub tr.item th { padding-left: 30px; }
  .total tr.head th, .total tr.head td { border-top: 2px solid ${PALETTE.navy}; border-bottom: 2px solid ${PALETTE.navy}; }
</style></head>
<body>
  <h1>${o.project} 渠道详细数据</h1>
  <p class="asof">数据截至 ${o.endDate}（UTC+8）</p>
  ${dailyChart(o)}
  <table>
    <colgroup><col class="name"><col span="9"></colgroup>
    ${overviewTableHead(o.windows)}
    ${blocks}
  </table>
</body></html>`;
}
