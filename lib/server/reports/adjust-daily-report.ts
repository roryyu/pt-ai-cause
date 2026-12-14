/**
 * Adjust 每日 PDF 报表（与 Google Ads 日报同一分析维度与版式，见 daily-report-core.ts）
 *
 * 数据范围：data.adjust_daily_metrics（全量 network 同步）中，剔除所有名称包含「google」的渠道
 * （Google Ads H5 / Search / Performance Max / Video / Local…、Google Organic Search、Googledsp 等，
 * 忽略大小写）——Google 投放由 Google Ads 日报单独覆盖；其余渠道按 network 汇总。
 *
 * 口径：
 *   - 运行中渠道：Adjust 无投放状态字段，近 14 天内有 Adjust 数据即视为运行中
 *   - 安装 installs / 注册 register_cnt / 首充 first_deposit_cnt（Adjust 归因口径）
 *   - Adjust 未接入成本数据（cost 基本为 0），报表不展示花费与单个首充花费（costMetrics: false），
 *     第 1 页为安装 / 注册 / 首充三张独立折线图
 *   - 一个渠道一行（合并该渠道下所有计划、国家、系统），副标题为计划数；渠道过多时明细取前若干行，其余合并为一行
 */
import { prisma } from "@/lib/db";
import {
  assembleDailyReport,
  buildOverview,
  computeWindows,
  renderDailyReportHtml,
  type DailyReport,
  type ReportCampaign,
  type ReportFact,
} from "./daily-report-core";

/** 排除 Google 渠道：network 名称包含 google（忽略大小写） */
export const NOT_GOOGLE_NETWORK = `a.network NOT ILIKE '%google%'`;

interface RunningNetworkRaw {
  network: string;
  campaigns: number;
}

/** 渠道行副标题：计划数（自然量等无计划时留空） */
export function networkSubtitle(campaigns: number): string {
  return campaigns > 0 ? `${campaigns} 个计划` : "";
}

/** 从库中取数并组装报表 */
export async function loadAdjustDailyReport(endDate: string): Promise<DailyReport> {
  const { current, previous } = computeWindows(endDate);

  // 运行中：当前窗口内有 Adjust 数据的非 Google 渠道
  const networks = await prisma.$queryRawUnsafe<RunningNetworkRaw[]>(
    `SELECT a.network,
            COUNT(DISTINCT NULLIF(a.campaign_network, ''))::int AS campaigns
       FROM data.adjust_daily_metrics a
      WHERE a.stat_date BETWEEN $1::date AND $2::date
        AND ${NOT_GOOGLE_NETWORK}
      GROUP BY a.network`,
    current.from,
    current.to,
  );

  const facts = await prisma.$queryRawUnsafe<ReportFact[]>(
    `SELECT to_char(a.stat_date, 'YYYY-MM-DD') AS "statDate",
            a.network AS key,
            SUM(a.installs)::float8 AS installs,
            SUM(a.register_cnt)::float8 AS registers,
            SUM(a.first_deposit_cnt)::float8 AS "firstDeposits",
            SUM(a.cost)::float8 AS cost
       FROM data.adjust_daily_metrics a
      WHERE a.stat_date BETWEEN $1::date AND $2::date
        AND ${NOT_GOOGLE_NETWORK}
      GROUP BY a.stat_date, a.network`,
    previous.from,
    current.to,
  );

  const rows: ReportCampaign[] = networks.map((n) => ({
    key: n.network,
    name: n.network,
    subtitle: networkSubtitle(n.campaigns),
  }));
  return assembleDailyReport(endDate, rows, facts);
}

/** 综述与版式共用的口径：按渠道、无花费 */
const ADJUST_LAYOUT = { unitLabel: "渠道", costMetrics: false } as const;

/** 报告综述（PDF 第 1 页与 Lark 文字消息共用） */
export function adjustOverview(r: DailyReport): string[] {
  return buildOverview(r, ADJUST_LAYOUT);
}

/** 渲染 Adjust 报表 HTML */
export function renderAdjustDailyReportHtml(r: DailyReport): string {
  return renderDailyReportHtml(r, {
    title: "Adjust 投放日报",
    scopeLabel: "运行中渠道",
    ...ADJUST_LAYOUT,
    currency: "USD",
    source: "Adjust Report Service API（归因口径，已排除 Google 渠道）",
    notesHtml:
      "数据范围：Adjust 全渠道归因数据，<b>排除所有名称包含「Google」的渠道</b>（Google Ads 各类型、Google Organic Search、Googledsp 等，由 Google Ads 日报覆盖），其余按渠道（network）汇总，含 web、Organic 等非付费来源。<br>" +
      "运行中渠道：Adjust 无投放状态，近 14 天有 Adjust 数据即视为运行中；一个渠道一行，合并其下所有计划、国家与系统；明细按首充数取前 15 个渠道，其余合并为一行（合计含全部渠道）。<br>" +
      "安装 = installs；注册 = Register 事件数；首充 = FirstDeposit 事件数。Adjust 未接入成本数据，本报表不含花费与单个首充花费（见 Google Ads 日报）。<br>" +
      "Adjust 数据为 T+1，最近 1–3 天会有小幅修正。",
  });
}
