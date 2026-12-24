/**
 * Google Ads 每日 PDF 报表（给 CEO 的日报，Gartner 风格版式）
 *
 * 分析维度与渲染见 daily-report-core.ts；本模块只负责 Google Ads 取数与文案。
 *
 * 口径：
 *   - 运行中 Campaign：近 14 天内有投放数据，且窗口内最后一条快照状态为 ENABLED
 *   - 花费：data.google_ads_daily_metrics.cost（账户币种 USD）
 *   - 安装 / 注册 / 首充：data.google_ads_daily_event_metrics.all_conversions（所有转化，
 *     与项目既有 Register-s2s / Firstdeposit-s2s 口径一致），动作映射见 REPORT_EVENT_MAP
 */
import { prisma } from "@/lib/db";
import { PT_GAMING } from "@/lib/server/integrations/adjust-projects";
import { GOOGLE_ADS_PROJECTS } from "@/lib/server/integrations/google-ads-projects";
import {
  assembleDailyReport,
  computeWindows,
  renderDailyReportHtml,
  type DailyReport,
  type ReportCampaign,
  type ReportFact,
} from "./daily-report-core";

export { computeWindows, yesterdayUtc8 } from "./daily-report-core";

/**
 * 业务指标 → 转化动作映射
 * - 安装：Google 类别为「下载」的动作（GP_Install / iOS first_open / Google Play 应用下载），各 Campaign 只挂其一
 * - 注册 / 首充：S2S 动作 + iOS 计划的 GA4 动作；iOS 计划另有一组 Firebase 同义动作
 *   （event_register 等），与 GA4 动作重复计数，故不纳入
 */
export const REPORT_EVENT_MAP = GOOGLE_ADS_PROJECTS[PT_GAMING];

/** 渠道类型简称（明细表副标题） */
const CHANNEL_LABELS: Record<string, string> = {
  SEARCH: "Search",
  PERFORMANCE_MAX: "PMax",
  VIDEO: "Video",
  DEMAND_GEN: "Demand Gen",
  MULTI_CHANNEL: "App",
};

export interface GoogleAdsDailyReport extends DailyReport {
  currency: string;
}

interface RunningCampaignRaw {
  customerId: string;
  campaignId: string;
  campaignName: string;
  channelType: string;
  currencyCode: string;
}
type FactRaw = Omit<ReportFact, "key"> & { customerId: string; campaignId: string };

/** 账户 + Campaign ID 组成报表内唯一键（不同账户可能同名） */
export const campaignKey = (customerId: string, campaignId: string) => `${customerId}|${campaignId}`;

/** 从库中取数并组装报表（只含 PT Gaming 的客户账号） */
export async function loadGoogleAdsDailyReport(endDate: string): Promise<GoogleAdsDailyReport> {
  const { current, previous } = computeWindows(endDate);

  // 运行中 Campaign：当前窗口内有数据，且窗口内最后一条快照为 ENABLED
  const campaigns = await prisma.$queryRawUnsafe<RunningCampaignRaw[]>(
    `SELECT "customerId", "campaignId", "campaignName", "channelType", "currencyCode"
       FROM (
         SELECT DISTINCT ON (customer_id, campaign_id)
                customer_id AS "customerId", campaign_id AS "campaignId", campaign_name AS "campaignName",
                advertising_channel_type AS "channelType", currency_code AS "currencyCode", campaign_status
           FROM data.google_ads_daily_metrics
          WHERE stat_date BETWEEN $1::date AND $2::date AND customer_id = ANY($3::text[])
          ORDER BY customer_id, campaign_id, stat_date DESC
       ) latest
      WHERE campaign_status = 'ENABLED'`,
    current.from,
    current.to,
    [...REPORT_EVENT_MAP.customerIds],
  );

  // 两个窗口的逐日花费 + 事件（按 Campaign×日）
  const facts = await prisma.$queryRawUnsafe<FactRaw[]>(
    `WITH cost AS (
       SELECT stat_date, customer_id, campaign_id, SUM(cost)::float8 AS cost
         FROM data.google_ads_daily_metrics
        WHERE stat_date BETWEEN $1::date AND $2::date AND customer_id = ANY($6::text[])
        GROUP BY 1, 2, 3
     ), ev AS (
       SELECT stat_date, customer_id, campaign_id,
              COALESCE(SUM(all_conversions) FILTER (WHERE action_aliasname = ANY($3::text[])), 0)::float8 AS installs,
              COALESCE(SUM(all_conversions) FILTER (WHERE action_name = ANY($4::text[])), 0)::float8 AS registers,
              COALESCE(SUM(all_conversions) FILTER (WHERE action_name = ANY($5::text[])), 0)::float8 AS "firstDeposits"
         FROM data.google_ads_daily_event_metrics
        WHERE stat_date BETWEEN $1::date AND $2::date AND customer_id = ANY($6::text[])
        GROUP BY 1, 2, 3
     )
     SELECT to_char(COALESCE(c.stat_date, e.stat_date), 'YYYY-MM-DD') AS "statDate",
            COALESCE(c.customer_id, e.customer_id) AS "customerId",
            COALESCE(c.campaign_id, e.campaign_id) AS "campaignId",
            COALESCE(c.cost, 0) AS cost,
            COALESCE(e.installs, 0) AS installs,
            COALESCE(e.registers, 0) AS registers,
            COALESCE(e."firstDeposits", 0) AS "firstDeposits"
       FROM cost c
       FULL JOIN ev e USING (stat_date, customer_id, campaign_id)`,
    previous.from,
    current.to,
    [...REPORT_EVENT_MAP.installAliases],
    [...REPORT_EVENT_MAP.registerActions],
    [...REPORT_EVENT_MAP.firstDepositActions],
    [...REPORT_EVENT_MAP.customerIds],
  );

  const reportCampaigns: ReportCampaign[] = campaigns.map((c) => ({
    key: campaignKey(c.customerId, c.campaignId),
    name: c.campaignName,
    subtitle: `${CHANNEL_LABELS[c.channelType] ?? c.channelType} · ${c.campaignId}`,
  }));
  const reportFacts: ReportFact[] = facts.map(({ customerId, campaignId, ...m }) => ({ ...m, key: campaignKey(customerId, campaignId) }));

  return { ...assembleDailyReport(endDate, reportCampaigns, reportFacts), currency: campaigns[0]?.currencyCode || "USD" };
}

/** 版式：含花费指标，明细单位为 Campaign（综述生成与渲染共用） */
export const GOOGLE_ADS_LAYOUT = {} as const;

/** 渲染 Google Ads 报表 HTML；summary 为报告综述（缺省用规则综述） */
export function renderGoogleAdsDailyReportHtml(r: GoogleAdsDailyReport, summary?: string): string {
  return renderDailyReportHtml(r, {
    ...GOOGLE_ADS_LAYOUT,
    summary,
    title: "Google Ads 投放日报",
    scopeLabel: "运行中 Campaign",
    currency: r.currency,
    source: "Google Ads API（所有转化口径）",
    notesHtml:
      "运行中 Campaign：近 14 天有投放数据且最新状态为 ENABLED。花费为账户币种。<br>" +
      "安装 = Google 类别「下载」的转化动作（GP_Install、iOS first_open、Google Play 应用下载）；注册 = Register-s2s、iOS sign_up；首充 = Firstdeposit-s2s、iOS FirstDeposit。均为「所有转化」口径，与 Adjust 归因数据不一定一致。<br>" +
      "单个首充花费 = 总花费 ÷ 总首充数；花费与单个首充花费下降显示为绿色。最近 1–3 天的转化存在回传延迟，数值会小幅上调。",
  });
}
