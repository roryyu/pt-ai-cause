import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { prisma } from "@/lib/db";
import { SEARCHKEY_COLUMNS, SEARCHKEY_SOURCES, SEARCHKEY_TABLE } from "@/lib/server/integrations/google-ads-sync";

/**
 * POST /api/v1/daily-metrics-google-searchkey-detail — Google Ads 搜索词日指标明细直查（内网机对机，无鉴权）
 *
 * 读 data.google_ads_daily_searchkey_metrics（KEYWORD：search_term_view 搜索词×触发关键词；
 * PMAX：campaign_search_term_view，无关键词），**不聚合**：按源表主键
 * （stat_date × customer_id × campaign_id × source × ad_group_id × criterion_id × search_term × search_term_match_type × search_term_match_source）
 * 逐行返回从 from 起的每日明细。
 * - 入参与 daily-metrics-google-keyword-detail 一致（campaigns 按计划名 / Campaign ID 匹配 + from/to），
 *   另有可选过滤：source（KEYWORD / PMAX）、criterionIds（只看指定关键词带来的搜索词）、minClicks（过滤零点击长尾）；
 * - 关键词关系：KEYWORD 行的 adGroupId + criterionId 即关键词表主键，可与关键词明细接口按
 *   statDate + customerId + campaignId + adGroupId + criterionId 对齐；PMAX 行这些键为空串；
 * - 列规格复用同步模块 SEARCHKEY_COLUMNS（唯一来源）：dim/text 列转 camelCase 维度键，
 *   int/micros/num 列按原列名（snake_case）::float8 直出原值；
 * - campaignNetwork：计划名命中入参 name 时回 name，否则回 campaign_id（与其余明细接口同规则）；
 * - to 可省略，默认今天（UTC）；窗口上限 366 天。搜索词粒度很细（实测单账户 5k~2.5 万行/日，约 86% 为零点击），
 *   行数上限 100000，超限时 truncated=true（按排序截断，调用方应缩小窗口或加过滤条件）。
 */

/** 返回行数上限（多查 1 行判断是否截断） */
const ROW_LIMIT = 100_000;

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
    /** 只看某一来源（缺省两者都返回） */
    source: z.enum(SEARCHKEY_SOURCES).optional(),
    /** 只看这些关键词（criterion_id）带来的搜索词；仅 KEYWORD 行有关键词 */
    criterionIds: z.array(z.string().regex(/^\d+$/, "criterionId 必须为数字字符串")).min(1).max(500).optional(),
    /** 点击数下限（缺省 0 = 全部；传 1 可去掉零点击长尾，花费与转化不受影响） */
    minClicks: z.number().int().min(0).optional(),
  })
  .transform((b) => ({ ...b, to: b.to ?? new Date().toISOString().slice(0, 10) }))
  .refine((b) => b.from <= b.to, "from 不能晚于 to")
  .refine((b) => (Date.parse(b.to) - Date.parse(b.from)) / 86_400_000 <= 366, "窗口不能超过 366 天");

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
// stat_date 单独 to_char 出口；其余 dim/text/criterion 为维度，int/micros/num 为数值（原值直出）
const DIM_COLS = SEARCHKEY_COLUMNS.filter((c) => (c.kind === "dim" || c.kind === "text" || c.kind === "criterion") && c.col !== "stat_date");
const NUM_COLS = SEARCHKEY_COLUMNS.filter((c) => c.kind === "int" || c.kind === "micros" || c.kind === "num");

// 列名来自模块内常量（非用户输入），拼接安全；::float8 出口避免 pg numeric/int8 序列化问题
const DIM_SELECT = DIM_COLS.map((c) => `${c.col} AS "${camel(c.col)}"`).join(",\n              ");
const METRIC_SELECT = NUM_COLS.map((c) => `${c.col}::float8 AS "${c.col}"`).join(",\n              ");

export async function POST(request: Request) {
  try {
    const input = BodySchema.parse(await readJson<unknown>(request));
    const names = [...new Set(input.campaigns.map((c) => c.name).filter((n): n is string => Boolean(n)))];
    const ids = [...new Set(input.campaigns.map((c) => c.externalId).filter((n): n is string => Boolean(n)))];
    // 可选过滤以 NULL 表示「不过滤」，参数位置固定，SQL 文本不随入参变化
    const raw = await prisma.$queryRawUnsafe<Array<Record<string, string | number | null>>>(
      `SELECT to_char(stat_date, 'YYYY-MM-DD') AS "statDate",
              ${DIM_SELECT},
              CASE WHEN campaign_name = ANY($1::text[]) THEN campaign_name ELSE campaign_id END AS "campaignNetwork",
              ${METRIC_SELECT}
       FROM ${SEARCHKEY_TABLE}
       WHERE stat_date BETWEEN $2::date AND $3::date
         AND (campaign_name = ANY($1::text[]) OR campaign_id = ANY($4::text[]))
         AND ($5::text IS NULL OR source = $5::text)
         AND ($6::text[] IS NULL OR criterion_id = ANY($6::text[]))
         AND clicks >= $7::bigint
       ORDER BY stat_date, campaign_id, source, ad_group_id, criterion_id, search_term, search_term_match_type, search_term_match_source, customer_id
       LIMIT ${ROW_LIMIT + 1}`,
      names,
      input.from,
      input.to,
      ids,
      input.source ?? null,
      input.criterionIds ?? null,
      input.minClicks ?? 0,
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
