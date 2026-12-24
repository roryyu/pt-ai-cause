import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { prisma } from "@/lib/db";
import { PT_GAMING } from "@/lib/server/integrations/adjust-projects";

/**
 * POST /api/v1/daily-metrics — Google Ads 投放日指标直查（内网机对机，无鉴权）
 *
 * 供 pt-ai-decision 实时盯盘取效果数据：绕开 MCP ask 的 LLM 抽取链路（分钟级），
 * 直接 SQL 聚合 data.google_ads_daily_metrics（秒级）。行契约与 decision 侧
 * causeRowSchema 同形（statDate/campaignNetwork/cost/impressions/clicks/installs/…）：
 * - campaignNetwork：计划名命中入参 name 时回 name，否则回 campaign_id（decision 按名/外部键匹配）；
 * - installs：SUM(conversions) 四舍五入（Google Ads 转化数作为 install/download 结果数，用户确认口径）；
 * - registerCnt：两表均无对应列，恒 null（不补零）。
 * - Firstdeposit-s2s / Register-s2s：Google Ads S2S 事件次数（自事件表
 *   data.google_ads_daily_event_metrics 按 action_name 取 all_conversions，
 *   可含小数归因信用，不取整；无事件行补 0，行契约不变）。
 * 再查 data.adjust_daily_metrics（只取 PT Gaming 项目，避免其他项目的同名计划混入）按计划×日聚合 installs/first_deposit_cnt/recall_deposit_cnt，
 * null 安全相加拼回 google 行（adjust 表无 campaign_id，仅按计划名匹配；adjust 独有的计划×日不新增行）。
 * 按 campaign_network × stat_date 聚合（跨客户账户同计划求 SUM）；窗口上限 366 天、行数上限 20000。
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
    to: dayString,
  })
  .refine((b) => b.from <= b.to, "from 不能晚于 to")
  .refine((b) => (Date.parse(b.to) - Date.parse(b.from)) / 86_400_000 <= 366, "窗口不能超过 366 天");

interface RawRow {
  statDate: string;
  campaignNetwork: string;
  cost: number | null;
  impressions: number | null;
  clicks: number | null;
  conversions: number | null;
}

interface EventRow {
  statDate: string;
  campaignNetwork: string;
  actionName: string;
  allConversions: number | null;
}

interface AdjustRow {
  statDate: string;
  campaignNetwork: string;
  installs: number | null;
  firstDepositCnt: number | null;
  recallDepositCnt: number | null;
}

export async function POST(request: Request) {
  try {
    const input = BodySchema.parse(await readJson<unknown>(request));
    const names = [...new Set(input.campaigns.map((c) => c.name).filter((n): n is string => Boolean(n)))];
    const ids = [...new Set(input.campaigns.map((c) => c.externalId).filter((n): n is string => Boolean(n)))];
    // 列全部 ::float8 出口：避免 pg numeric/int8 以 string/bigint 返回导致 JSON 序列化问题
    const raw = await prisma.$queryRawUnsafe<RawRow[]>(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate",
              CASE WHEN campaign_name = ANY($1::text[]) THEN campaign_name ELSE campaign_id END AS "campaignNetwork",
              SUM(cost)::float8 AS cost,
              SUM(impressions)::float8 AS impressions,
              SUM(clicks)::float8 AS clicks,
              SUM(conversions)::float8 AS conversions
       FROM data.google_ads_daily_metrics
       WHERE stat_date BETWEEN $2::date AND $3::date
         AND (campaign_name = ANY($1::text[]) OR campaign_id = ANY($4::text[]))
       GROUP BY 1, 2
       ORDER BY 1, 2
       LIMIT 20000`,
      names,
      input.from,
      input.to,
      ids,
    );
    // S2S 事件次数：事件表按 action_name 取 all_conversions（口径与旧事件列一致），无事件行补 0
    const events = await prisma.$queryRawUnsafe<EventRow[]>(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate",
              CASE WHEN campaign_name = ANY($1::text[]) THEN campaign_name ELSE campaign_id END AS "campaignNetwork",
              action_name AS "actionName",
              SUM(all_conversions)::float8 AS "allConversions"
       FROM data.google_ads_daily_event_metrics
       WHERE stat_date BETWEEN $2::date AND $3::date
         AND (campaign_name = ANY($1::text[]) OR campaign_id = ANY($4::text[]))
         AND action_name IN ('Firstdeposit-s2s', 'Register-s2s')
       GROUP BY 1, 2, 3`,
      names,
      input.from,
      input.to,
      ids,
    );
    const eventByKey = new Map(events.map((e) => [`${e.campaignNetwork}|${e.statDate}|${e.actionName}`, e.allConversions]));
    // Adjust 侧补安装/首存/复存结果：表无 campaign_id，仅按计划名匹配；无 name 入参时跳过
    const adjust = names.length
      ? await prisma.$queryRawUnsafe<AdjustRow[]>(
          `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate",
                  campaign_network AS "campaignNetwork",
                  SUM(installs)::float8 AS installs,
                  SUM(first_deposit_cnt)::float8 AS "firstDepositCnt",
                  SUM(recall_deposit_cnt)::float8 AS "recallDepositCnt"
           FROM data.adjust_daily_metrics
           WHERE stat_date BETWEEN $2::date AND $3::date
             AND campaign_network = ANY($1::text[])
             AND project = $4
           GROUP BY 1, 2`,
          names,
          input.from,
          input.to,
          PT_GAMING,
        )
      : [];
    const adjustByKey = new Map(adjust.map((r) => [`${r.campaignNetwork}|${r.statDate}`, r]));
    // null 安全相加：两侧都缺保持 null，单侧缺按 0 计
    const sum = (a: number | null, b: number | null | undefined): number | null =>
      a === null && (b === null || b === undefined) ? null : (a ?? 0) + (b ?? 0);
    const rows = raw.map((r) => {
      const adj = adjustByKey.get(`${r.campaignNetwork}|${r.statDate}`);
      const installs = sum(r.conversions === null ? null : Math.round(r.conversions), adj?.installs);
      return {
        statDate: r.statDate,
        campaignNetwork: r.campaignNetwork,
        cost: r.cost,
        impressions: r.impressions,
        clicks: r.clicks,
        installs: installs === null ? null : Math.round(installs),
        registerCnt: null,
        firstDepositCnt: sum(null, adj?.firstDepositCnt),
        recallDepositCnt: sum(null, adj?.recallDepositCnt),
        // Google Ads S2S 事件次数（事件表 all_conversions 口径，可含小数归因信用，不取整；无事件行补 0）
        "Firstdeposit-s2s": eventByKey.get(`${r.campaignNetwork}|${r.statDate}|Firstdeposit-s2s`) ?? 0,
        "Register-s2s": eventByKey.get(`${r.campaignNetwork}|${r.statDate}|Register-s2s`) ?? 0,
      };
    });
    return ok({ rows, window: { from: input.from, to: input.to } });
  } catch (error) {
    return handleApiError(error);
  }
}