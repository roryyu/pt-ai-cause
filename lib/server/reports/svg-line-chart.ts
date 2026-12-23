/**
 * 服务端 SVG 折线图（纯函数，零依赖）
 *
 * 供 PDF 日报使用：直接输出静态 SVG 字符串嵌入 HTML，再由无头浏览器打印成 PDF，
 * 不依赖前端图表库与浏览器端 JS，渲染结果确定、可单测。
 */

/** 单条折线：values 与 labels 等长，null 表示该日无值（折线断开） */
export interface LineSeries {
  name: string;
  color: string;
  values: Array<number | null>;
  /** 线宽（默认 2） */
  width?: number;
  /** 是否在折线下方填充浅色面积 */
  area?: boolean;
}

export interface LineChartOptions {
  labels: string[];
  series: LineSeries[];
  width?: number;
  height?: number;
  /** 数值格式化（坐标轴与末点标注），默认千分位整数 */
  format?: (v: number) => string;
  /** 是否在每条线末点标注数值（默认 true） */
  endLabels?: boolean;
  /** 末点标注是否带线名（默认 false） */
  endNames?: boolean;
  /** 纵轴用对数刻度：各线量级相差很大时仍能同图看清变化；非正数按无值处理 */
  log?: boolean;
}

/** XML 转义（Campaign 名等外部文本进入 SVG 前必须转义） */
export function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 计算「好看」的坐标轴刻度：上界取 1/2/2.5/5×10^n 的整倍数，下界固定 0
 * 返回递增刻度数组（含 0 与上界）
 */
export function niceTicks(max: number, count = 5): number[] {
  if (!Number.isFinite(max) || max <= 0) return [0, 1];
  const rawStep = max / count;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= rawStep) ?? 10 * mag;
  const top = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 1e6; v += step) ticks.push(Number(v.toFixed(10)));
  return ticks;
}

/** 对数轴刻度：1/2/5×10^n，首尾刚好包住数据范围 */
export function logTicks(min: number, max: number): number[] {
  if (!(min > 0) || !Number.isFinite(max) || max < min) return [1, 10];
  const all: number[] = [];
  for (let e = Math.floor(Math.log10(min)); e <= Math.ceil(Math.log10(max)); e++) for (const m of [1, 2, 5]) all.push(Number((m * 10 ** e).toPrecision(1)));
  const from = all.findLastIndex((t) => t <= min);
  const to = all.findIndex((t) => t >= max);
  // 全部数据恰为同一刻度时多留一格，避免上下界相同
  return all.slice(from, Math.max(to, from + 1) + 1);
}

const defaultFormat = (v: number) => Math.round(v).toLocaleString("en-US");

/** 渲染折线图 SVG 字符串 */
export function renderLineChart(opts: LineChartOptions): string {
  const W = opts.width ?? 720;
  const H = opts.height ?? 260;
  const fmt = opts.format ?? defaultFormat;
  const pad = { top: 16, right: opts.endNames ? 84 : 64, bottom: 30, left: 56 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const n = opts.labels.length;

  const valid = (v: number | null): v is number => v !== null && Number.isFinite(v) && (!opts.log || v > 0);
  const all = opts.series.flatMap((s) => s.values.filter(valid));
  const ticks = opts.log ? logTicks(Math.min(...all), Math.max(...all)) : niceTicks(all.length ? Math.max(...all) : 0);
  const yMin = ticks[0]!;
  const yMax = ticks.at(-1) ?? 1;
  const x = (i: number) => pad.left + (n <= 1 ? plotW / 2 : (plotW * i) / (n - 1));
  const ratio = (v: number) => (opts.log ? Math.log(v / yMin) / Math.log(yMax / yMin) : v / yMax);
  const y = (v: number) => pad.top + plotH - plotH * ratio(v);

  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" class="chart">`);

  // 水平网格线 + Y 轴刻度
  for (const t of ticks) {
    const yy = y(t).toFixed(1);
    parts.push(`<line x1="${pad.left}" x2="${W - pad.right}" y1="${yy}" y2="${yy}" stroke="${t === yMin ? "#9AA5B1" : "#E3E8EE"}" stroke-width="1"/>`);
    parts.push(`<text x="${pad.left - 8}" y="${yy}" dy="3.5" text-anchor="end" class="axis">${escapeXml(fmt(t))}</text>`);
  }
  // X 轴标签（日期较多时隔天显示，首尾必显）
  const every = n > 16 ? 3 : n > 8 ? 2 : 1;
  opts.labels.forEach((label, i) => {
    if (i % every !== 0 && i !== n - 1) return;
    // 点很密时，紧挨末尾的日期让位给末日，避免重叠
    if (every === 3 && i !== n - 1 && n - 1 - i < every) return;
    parts.push(`<text x="${x(i).toFixed(1)}" y="${H - pad.bottom + 18}" text-anchor="middle" class="axis">${escapeXml(label)}</text>`);
  });

  for (const s of opts.series) {
    // 按 null 断开为多段
    const segments: Array<Array<[number, number]>> = [];
    let cur: Array<[number, number]> = [];
    s.values.forEach((v, i) => {
      if (!valid(v)) {
        if (cur.length) segments.push(cur);
        cur = [];
      } else cur.push([x(i), y(v)]);
    });
    if (cur.length) segments.push(cur);

    for (const seg of segments) {
      const d = seg.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join(" ");
      if (s.area && seg.length > 1) {
        const base = y(0).toFixed(1);
        const [firstX] = seg[0]!;
        const [lastX] = seg.at(-1)!;
        parts.push(`<path d="${d} L${lastX.toFixed(1)},${base} L${firstX.toFixed(1)},${base} Z" fill="${s.color}" fill-opacity="0.08"/>`);
      }
      parts.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 2}" stroke-linejoin="round" stroke-linecap="round"/>`);
      for (const [px, py] of seg) parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.6" fill="#fff" stroke="${s.color}" stroke-width="1.6"/>`);
    }
  }

  // 末点数值标注：自下而上排序，相邻标签至少间隔 12px，重叠时向上让位（避免压到 X 轴日期）
  if (opts.endLabels !== false) {
    const labels = opts.series
      .map((s) => {
        const lastIdx = s.values.map((v, i) => (valid(v) ? i : -1)).filter((i) => i >= 0).pop();
        return lastIdx === undefined ? null : { s, lastIdx, v: s.values[lastIdx] as number, ly: y(s.values[lastIdx] as number) };
      })
      .filter((l): l is NonNullable<typeof l> => l !== null)
      .sort((a, b) => b.ly - a.ly);
    labels.forEach((l, i) => {
      const prev = labels[i - 1];
      if (prev) l.ly = Math.min(l.ly, prev.ly - 12);
    });
    for (const l of labels) {
      parts.push(`<text x="${(x(l.lastIdx) + 8).toFixed(1)}" y="${l.ly.toFixed(1)}" dy="3.5" class="endlabel" fill="${l.s.color}">${escapeXml(`${opts.endNames ? `${l.s.name} ` : ""}${fmt(l.v)}`)}</text>`);
    }
  }

  parts.push(`</svg>`);
  return parts.join("");
}
