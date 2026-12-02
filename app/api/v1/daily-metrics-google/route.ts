import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { prisma } from "@/lib/db";
import { GOOGLE_ADS_METRICS } from "@/lib/server/integrations/google-ads-sync";

/**
 * POST /api/v1/daily-metrics-google — Google Ads 投放日指标直查（内网机对机，无鉴权）
 *
 * 纯 Google Ads 数据（不拼 Adjust）：直接 SQL 聚合 data.google_ads_daily_metrics（秒级），
 * 返回语义模型「Google Ads 投放日指标」的全部 37 个指标（GOOGLE_ADS_METRICS 唯一来源，
 * 与 /ask 语义层同口径）：计数/金额类 SUM，率值/单价/预算类 AVG（行均值近似，
 * 精确率值可用返回的基列自行相除，如 ctr = clicks/impressions）。
 * - 行键：statDate / campaignNetwork + 37 个指标列名（snake_case，与表列一致）；
 * - campaignNetwork：计划名命中入参 name 时回 name，否则回 campaign_id（decision 按名/外部键匹配）；
 * - firstdeposit_s2s / register_s2s：S2S 事件次数（all_conversions 口径，可含小数归因信用，不取整）；
 * - 按 campaign_network × stat_date 聚合（跨客户账户同计划求 SUM/AVG）；窗口上限 366 天、行数上限 20000。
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

type RawRow = { statDate: string; campaignNetwork: string } & Record<string, number | null>;

// 指标列来自模块内常量（非用户输入），拼接安全；::float8 出口避免 pg numeric/int8 序列化问题
const METRIC_SELECT = GOOGLE_ADS_METRICS.map((m) => `${m.agg === "sum" ? "SUM" : "AVG"}(${m.column})::float8 AS "${m.column}"`).join(",\n              ");

export async function POST(request: Request) {
  try {
    const input = BodySchema.parse(await readJson<unknown>(request));
    const names = [...new Set(input.campaigns.map((c) => c.name).filter((n): n is string => Boolean(n)))];
    const ids = [...new Set(input.campaigns.map((c) => c.externalId).filter((n): n is string => Boolean(n)))];
    const raw = await prisma.$queryRawUnsafe<RawRow[]>(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate",
              CASE WHEN campaign_name = ANY($1::text[]) THEN campaign_name ELSE campaign_id END AS "campaignNetwork",
              ${METRIC_SELECT}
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
    const rows = raw.map((r) => {
      const row: Record<string, unknown> = { statDate: r.statDate, campaignNetwork: r.campaignNetwork };
      for (const m of GOOGLE_ADS_METRICS) row[m.column] = r[m.column] ?? null;
      return row;
    });
    return ok({ rows, window: { from: input.from, to: input.to } });
  } catch (error) {
    return handleApiError(error);
  }
}