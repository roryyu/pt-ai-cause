/**
 * 「pt options」文字日报：PT Gaming 的 Organic / Paid 两大类昨日注册、首投、首存及环比，只发一条 Lark 文字消息
 *
 * 口径：
 *   - 数值为昨日总量；WoW = 昨日 对比 上个自然周（周一至周日）日均；MoM = 昨日 对比 上个自然月日均
 *   - 渠道归类与首存门槛同投放日报（channel-overview.ts）。Paid 为七个付费渠道；
 *     Organic 含 GP包-Organic（投放日报里单列），两类相加即投放日报的 Total
 *   - 首投取 Adjust 的 FirstBet 事件。Google Ads-H5 的数据来自 Google Ads 后台，没有回传 FirstBet，
 *     因此 Paid 首投不含 H5（昨日与基期同口径），会低于含 H5 的首存
 * 任一所需日期缺数据时抛 ChannelOverviewDataError，由投递侧判为发送失败。
 */
import { PT_GAMING } from "@/lib/server/integrations/adjust-projects";
import { normalizeName } from "./adjust-channel-rules";
import {
  LOOKBACK_DAYS, assertComplete, depositingNetworks, loadAdjustAppFacts, loadGoogleH5Facts,
  type AdjustAppFact, type GoogleH5Fact,
} from "./channel-overview";
import { addDays, changeRate, listDates, type DateWindow } from "./daily-report-core";
import { classifyForProject } from "./project-channel-rules";

/** 在订阅与命令行中的名称，与六个项目并列 */
export const PT_OPTIONS = "pt options";

export interface PtOptionsWindows {
  yesterday: DateWindow;
  lastWeek: DateWindow;
  lastMonth: DateWindow;
}

/** 昨日、上个自然周、上个自然月，均以统计截止日（昨日）为锚点 */
export function computePtOptionsWindows(endDate: string): PtOptionsWindows {
  // 周一为 0 … 周日为 6
  const weekday = (new Date(`${endDate}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = addDays(endDate, -weekday);
  const lastMonthEnd = addDays(`${endDate.slice(0, 7)}-01`, -1);
  return {
    yesterday: { from: endDate, to: endDate },
    lastWeek: { from: addDays(monday, -7), to: addDays(monday, -1) },
    lastMonth: { from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd },
  };
}

const METRICS = [["registers", "注册"], ["firstBets", "首投"], ["firstDeposits", "首存"]] as const;
type Metric = (typeof METRICS)[number][0];
type Totals = Record<keyof PtOptionsWindows, Record<Metric, number>>;

export interface PtOptions {
  endDate: string;
  organic: Totals;
  paid: Totals;
}

type BetFact = AdjustAppFact & { firstBets: number };

const zero = (): Totals => {
  const m = () => ({ registers: 0, firstBets: 0, firstDeposits: 0 });
  return { yesterday: m(), lastWeek: m(), lastMonth: m() };
};

/** 归到 Organic / Paid 并按周期汇总（纯函数，便于单测） */
export function assemblePtOptions(endDate: string, adjust: BetFact[], googleH5: GoogleH5Fact[]): PtOptions {
  const windows = computePtOptionsWindows(endDate);
  const out: PtOptions = { endDate, organic: zero(), paid: zero() };
  const add = (t: Totals, f: Pick<BetFact, "statDate" | Metric>) => {
    for (const k of Object.keys(windows) as Array<keyof PtOptionsWindows>) {
      if (f.statDate < windows[k].from || f.statDate > windows[k].to) continue;
      for (const [m] of METRICS) t[k][m] += f[m];
    }
  };
  const depositors = depositingNetworks(adjust, endDate);
  for (const f of adjust) {
    if (!depositors.has(normalizeName(f.network))) continue;
    const channel = classifyForProject(PT_GAMING, f.network, f.app);
    // 排除项、未匹配来源与 Adjust 自统计的 H5 不计入，与投放日报一致
    if (channel === "excluded" || channel === "pending" || channel === "adjust-h5") continue;
    add(channel === "free" || channel === "gp-organic" ? out.organic : out.paid, f);
  }
  for (const f of googleH5) add(out.paid, { ...f, firstBets: 0 });
  return out;
}

/** 从库中取数并组装 */
export async function loadPtOptions(endDate: string): Promise<PtOptions> {
  const w = computePtOptionsWindows(endDate);
  const need = [...new Set([w.lastMonth, w.lastWeek, w.yesterday].flatMap(listDates))].sort();
  const lookbackFrom = addDays(endDate, -(LOOKBACK_DAYS - 1));
  const from = need[0]! < lookbackFrom ? need[0]! : lookbackFrom;
  const [adjust, google] = await Promise.all([
    loadAdjustAppFacts(PT_GAMING, from, endDate),
    loadGoogleH5Facts(PT_GAMING, need[0]!, endDate),
  ]);
  const adjustHint = `npx tsx scripts/sync-adjust-data.ts --from ${from} --to ${endDate} --app-only`;
  assertComplete("Adjust 应用包日表", adjust.map((r) => r.statDate), need, adjustHint);
  // first_bet_cnt 是后加的列，未重拉的历史全为 0，不能当成真实的 0 参与环比
  assertComplete("Adjust 应用包日表的首投（FirstBet）", adjust.filter((r) => r.firstBets > 0).map((r) => r.statDate), need, adjustHint);
  assertComplete("Google Ads 事件表", google.map((r) => r.statDate), need,
    `npx tsx scripts/sync-google-ads-data.ts --from ${need[0]} --to ${endDate} --tables daily,event`);
  return assemblePtOptions(endDate, adjust, google);
}

/** 带正负号的两位小数百分比；基期为 0 无法比较显示 — */
function percent(cur: number, base: number): string {
  const rate = changeRate(cur, base);
  if (rate === null) return "—";
  const v = (Math.abs(rate) * 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v === "0.00" ? "0.00%" : `${rate > 0 ? "+" : "-"}${v}%`;
}

/** Lark 文字消息正文 */
export function renderPtOptionsText(o: PtOptions): string {
  const w = computePtOptionsWindows(o.endDate);
  const weekDays = listDates(w.lastWeek).length;
  const monthDays = listDates(w.lastMonth).length;
  const lines = (t: Totals) => METRICS.map(([m, label]) => {
    const v = t.yesterday[m];
    return `${label}：${Math.round(v).toLocaleString("en-US")}（WoW ${percent(v, t.lastWeek[m] / weekDays)} / MoM ${percent(v, t.lastMonth[m] / monthDays)}）`;
  });
  const [y, m, d] = o.endDate.split("-");
  return [`【${y}年${m}月${d}日】`, "Organic Traffic", ...lines(o.organic), "Paid Traffic", ...lines(o.paid)].join("\n");
}
