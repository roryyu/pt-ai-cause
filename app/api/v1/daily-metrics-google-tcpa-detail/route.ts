import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { prisma } from "@/lib/db";
import { TCPA_COLUMNS, TCPA_TABLE } from "@/lib/server/integrations/google-ads-sync";

/**
 * POST /api/v1/daily-metrics-google-tcpa-detail — Google Ads Campaign 目标 CPA（tCPA）日明细直查（内网机对机，无鉴权）
 *
 * 读 data.google_ads_daily_campaign_tcpa_metrics（FROM campaign 的 metrics.average_target_cpa_micros），**不聚合**：
 * 按源表主键（stat_date × customer_id × campaign_id）逐行返回从 from 起的每日明细。
 * - 入参与 daily-metrics-google-detail / daily-metrics-google-keyword-detail 一致（campaigns 按计划名 / Campaign ID 匹配 + from/to）；
 * - 口径：tCPA 是 Campaign 级设置，average_target_cpa 为当日平均目标 CPA（账户币种；当天改过目标时为流量加权平均）；
 *   表内只有当日实际设了 tCPA 的行，未设目标的日期不返回（不补零行）；
 *   附当日 cost / conversions / cost_per_conversion（实际 CPA），可直接与目标对比；
 * - 主键与日报表一致，可与 daily-metrics-google-detail 的行按 statDate + customerId + campaignId 对齐；
 * - 列规格复用同步模块 TCPA_COLUMNS（唯一来源）：dim/text 列转 camelCase 维度键，
 *   int/micros/num 列按原列名（snake_case）::float8 直出原值；
 * - campaignNetwork：计划名命中入参 name 时回 name，否则回 campaign_id（与其余明细接口同规则）；
 * - to 可省略，默认今天（UTC）；窗口上限 366 天。每个 Campaign 每天至多一行，
 *   行数上限 20000（50 个 Campaign × 366 天以内正常不会触达），超限时 truncated=true。
 */

/** 返回行数上限（多查 1 行判断是否截断） */
const ROW_LIMIT = 20_000;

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

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
// stat_date 单独 to_char 出口；其余 dim/text 为维度，int/micros/num 为数值（原值直出）
const DIM_COLS = TCPA_COLUMNS.filter((c) => (c.kind === "dim" || c.kind === "text") && c.col !== "stat_date");
const NUM_COLS = TCPA_COLUMNS.filter((c) => c.kind === "int" || c.kind === "micros" || c.kind === "num");

// 列名来自模块内常量（非用户输入），拼接安全；::float8 出口避免 pg numeric/int8 序列化问题
const DIM_SELECT = DIM_COLS.map((c) => `${c.col} AS "${camel(c.col)}"`).join(",\n              ");
const METRIC_SELECT = NUM_COLS.map((c) => `${c.col}::float8 AS "${c.col}"`).join(",\n              ");

export async function POST(request: Request) {
  try {
    const input = BodySchema.parse(await readJson<unknown>(request));
    const names = [...new Set(input.campaigns.map((c) => c.name).filter((n): n is string => Boolean(n)))];
    const ids = [...new Set(input.campaigns.map((c) => c.externalId).filter((n): n is string => Boolean(n)))];
    const raw = await prisma.$queryRawUnsafe<Array<Record<string, string | number | null>>>(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate",
              ${DIM_SELECT},
              CASE WHEN campaign_name = ANY($1::text[]) THEN campaign_name ELSE campaign_id END AS "campaignNetwork",
              ${METRIC_SELECT}
       FROM ${TCPA_TABLE}
       WHERE stat_date BETWEEN $2::date AND $3::date
         AND (campaign_name = ANY($1::text[]) OR campaign_id = ANY($4::text[]))
       ORDER BY stat_date, campaign_id, customer_id
       LIMIT ${ROW_LIMIT + 1}`,
      names,
      input.from,
      input.to,
      ids,
    );
    const truncated = raw.length > ROW_LIMIT;
    const rows = raw.slice(0, ROW_LIMIT).map((r) => {
      const row: Record<string, unknown> = { statDate: r.statDate, campaignNetwork: r.campaignNetwork };
      for (const c of DIM_COLS) row[camel(c.col)] = r[camel(c.col)];
      for (const c of NUM_COLS) row[c.col] = r[c.col] ?? null;
      return row;
    });
    return ok({ rows, truncated, window: { from: input.from, to: input.to } });
  } catch (error) {
    return handleApiError(error);
  }
}
