import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { prisma } from "@/lib/db";
import { GOOGLE_ADS_METRICS } from "@/lib/server/integrations/google-ads-sync";

/**
 * POST /api/v1/daily-metrics-google-detail — Google Ads 投放日指标明细直查（内网机对机，无鉴权）
 *
 * 与 /api/v1/daily-metrics-google 同一张表 data.google_ads_daily_metrics，但**不聚合**：
 * 按源表主键（stat_date × customer_id × campaign_id）逐行返回从 from 起的每日明细，
 * 附带全部维度列（账户/币种/时区/计划状态/渠道/出价策略/起止时间）。
 * 再查 data.google_ads_daily_event_metrics 按同主键拼接事件转化：
 * key 为 action_name(action_aliasname)（转化动作名+类别中文别称；别称空时仅 action_name），
 * 值为当日当账户当计划的 all_conversions 原值（匹配广告互动的回传全量）。
 * - 指标列名与 35 个指标口径同 GOOGLE_ADS_METRICS（原值直出，率值即当日当账户当计划的原值）；
 * - campaignNetwork：计划名命中入参 name 时回 name，否则回 campaign_id（decision 按名/外部键匹配）；
 * - to 可省略，默认今天（UTC）；窗口上限 366 天、行数上限 20000。
 */

const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期必须为 YYYY-MM-DD");
const BodySchema = z
  .object({
    campaigns: z
      .array(
        z
          .object({ name: z.string().min(1).optional(), externalId: z.string().min(1).optional() })
          .refine((c) => Boolean(c.name || c.externalId), "name 与 externalId 至少提供一个"),
      )
      .min(1)
      .max(50),
    from: dayString,
    to: dayString.optional(),
  })
  .transform((b) => ({ ...b, to: b.to ?? new Date().toISOString().slice(0, 10) }))
  .refine((b) => b.from <= b.to, "from 不能晚于 to")
  .refine((b) => (Date.parse(b.to) - Date.parse(b.from)) / 86_400_000 <= 366, "窗口不能超过 366 天");

type RawRow = {
  statDate: string;
  customerId: string;
  customerName: string;
  currencyCode: string;
  timeZone: string;
  campaignId: string;
  campaignName: string;
  campaignNetwork: string;
  campaignStatus: string;
  advertisingChannelType: string;
  advertisingChannelSubType: string;
  biddingStrategyType: string;
  campaignStartDateTime: string;
  campaignEndDateTime: string;
} & Record<string, number | null>;

// 指标列来自模块内常量（非用户输入），拼接安全；::float8 出口避免 pg numeric/int8 序列化问题
const METRIC_SELECT = GOOGLE_ADS_METRICS.map((m) => `${m.column}::float8 AS "${m.column}"`).join(",\n              ");

export async function POST(request: Request) {
  try {
    const input = BodySchema.parse(await readJson<unknown>(request));
    const names = [...new Set(input.campaigns.map((c) => c.name).filter((n): n is string => Boolean(n)))];
    const ids = [...new Set(input.campaigns.map((c) => c.externalId).filter((n): n is string => Boolean(n)))];
    const raw = await prisma.$queryRawUnsafe<RawRow[]>(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate",
              customer_id AS "customerId",
              customer_name AS "customerName",
              currency_code AS "currencyCode",
              time_zone AS "timeZone",
              campaign_id AS "campaignId",
              campaign_name AS "campaignName",
              CASE WHEN campaign_name = ANY($1::text[]) THEN campaign_name ELSE campaign_id END AS "campaignNetwork",
              campaign_status AS "campaignStatus",
              advertising_channel_type AS "advertisingChannelType",
              advertising_channel_sub_type AS "advertisingChannelSubType",
              bidding_strategy_type AS "biddingStrategyType",
              campaign_start_date_time AS "campaignStartDateTime",
              campaign_end_date_time AS "campaignEndDateTime",
              ${METRIC_SELECT}
       FROM data.google_ads_daily_metrics
       WHERE stat_date BETWEEN $2::date AND $3::date
         AND (campaign_name = ANY($1::text[]) OR campaign_id = ANY($4::text[]))
       ORDER BY stat_date, campaign_id, customer_id
       LIMIT 20000`,
      names,
      input.from,
      input.to,
      ids,
    );
    const rows = raw.map((r) => {
      const row: Record<string, unknown> = {
        statDate: r.statDate,
        customerId: r.customerId,
        customerName: r.customerName,
        currencyCode: r.currencyCode,
        timeZone: r.timeZone,
        campaignId: r.campaignId,
        campaignName: r.campaignName,
        campaignNetwork: r.campaignNetwork,
        campaignStatus: r.campaignStatus,
        advertisingChannelType: r.advertisingChannelType,
        advertisingChannelSubType: r.advertisingChannelSubType,
        biddingStrategyType: r.biddingStrategyType,
        campaignStartDateTime: r.campaignStartDateTime,
        campaignEndDateTime: r.campaignEndDateTime,
      };
      for (const m of GOOGLE_ADS_METRICS) row[m.column] = r[m.column] ?? null;
      return row;
    });
    // 事件转化拼接：key = action_name(action_aliasname)，值 = all_conversions 原值（主键含 action，逐行无需聚合）
    const events = await prisma.$queryRawUnsafe<Array<{ statDate: string; customerId: string; campaignId: string; actionName: string; actionAliasname: string; allConversions: number | null }>>(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate",
              customer_id AS "customerId",
              campaign_id AS "campaignId",
              action_name AS "actionName",
              action_aliasname AS "actionAliasname",
              all_conversions::float8 AS "allConversions"
       FROM data.google_ads_daily_event_metrics
       WHERE stat_date BETWEEN $2::date AND $3::date
         AND (campaign_name = ANY($1::text[]) OR campaign_id = ANY($4::text[]))`,
      names,
      input.from,
      input.to,
      ids,
    );
    const rowByKey = new Map(rows.map((r) => [`${r.statDate}|${r.customerId}|${r.campaignId}`, r]));
    for (const e of events) {
      if (!e.actionName) continue;
      const key = e.actionAliasname ? `${e.actionName}(${e.actionAliasname})` : e.actionName;
      const row = rowByKey.get(`${e.statDate}|${e.customerId}|${e.campaignId}`);
      if (row) row[key] = e.allConversions ?? null;
    }
    return ok({ rows, window: { from: input.from, to: input.to } });
  } catch (error) {
    return handleApiError(error);
  }
}