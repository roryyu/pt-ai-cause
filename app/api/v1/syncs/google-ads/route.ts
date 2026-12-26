import { z } from "zod";
import {
  ApiError,
  handleApiError,
  ok,
  readJson,
  requireActor,
} from "@/lib/server/api-runtime";
import {
  GoogleAdsSyncConfigError,
  SYNC_TABLE_KEYS,
  runGoogleAdsSync,
} from "@/lib/server/integrations/google-ads-sync";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SyncGoogleAdsSchema = z
  .object({
    /** 回补天数，对全部所选表生效；与 from/to 都不传时为每日同步：全部表拉昨日，日报与事件表重拉前七天（按账户时区） */
    days: z.number().int().min(1).max(400).optional(),
    /** 绝对区间起（YYYY-MM-DD，含端点，账户时区）；与 to 同时提供时按绝对日期回补历史中段，优先于 days */
    from: z.string().regex(ISO_DATE).optional(),
    /** 绝对区间止（YYYY-MM-DD，含端点）；须与 from 同时提供 */
    to: z.string().regex(ISO_DATE).optional(),
    /** 只同步部分表（缺省全部）：daily / event / keyword / asset / searchkey / tcpa / budget */
    tables: z.array(z.enum(SYNC_TABLE_KEYS)).min(1).optional(),
    /** 只同步指定客户账号（10 位 ID，缺省全部）：新增账号回补历史时用 */
    accounts: z.array(z.string().regex(/^\d{10}$/)).min(1).optional(),
  })
  .refine((d) => Boolean(d.from) === Boolean(d.to), {
    message: "from 与 to 必须同时提供",
    path: ["from"],
  });

/**
 * POST /api/v1/syncs/google-ads — 触发 Google Ads 投放数据同步（API → 本地 PG → 语义层）
 *
 * 粒度：日×客户账户×Campaign（每天每个 Campaign 一条），落 data.google_ads_daily_metrics；
 * 同批落事件表（×转化动作）、关键词表（data.google_ads_daily_keyword_metrics）与
 * 素材表（data.google_ads_daily_asset_metrics，含图片/视频/文案）与
 * 搜索词表（data.google_ads_daily_searchkey_metrics，搜索词×触发关键词 / PMax 搜索词）与
 * Campaign 目标 CPA 日表（data.google_ads_daily_campaign_tcpa_metrics，当日平均 tCPA + 实际 CPA）与
 * Campaign 预算日表（data.google_ads_daily_campaign_budget_metrics，当日预算由近 30 天变更记录还原 + 花费/利用率）。
 * 账户范围：数据源配置了经理账户（loginCustomerId / 多经理 loginCustomerIds）时，逐个经理自动枚举其下
 * 全部启用投放客户账号同步（经理下新增客户账号无需改配置）；「昨日」按各账户自己的时区计算。
 * 只回补新增账号：-d '{"from":"2026-10-01","to":"2026-12-14","accounts":["2496010497"]}' 
 * 定时驱动方式（项目无常驻定时器，与 /api/v1/syncs/adjust 同一约定）：
 * 外部 cron 每日调用，如：
 *   0 10 * * * curl -X POST http://localhost:3100/api/v1/syncs/google-ads
 * （全部表拉账户时区的昨日，日报与事件表重拉前七天以覆盖转化延迟回传；幂等可重跑。只拉昨日用 -d '{"days":1}'）
 * 回补历史中段用绝对区间：-d '{"from":"2026-05-01","to":"2026-05-30"}'
 * 只回补部分表（省 API 配额）：-d '{"from":"2026-10-01","to":"2026-12-07","tables":["searchkey"]}'
 */
export async function POST(request: Request) {
  try {
    await requireActor(request);
    const input = SyncGoogleAdsSchema.parse(await readJson<unknown>(request).catch(() => ({})));

    const result = await runGoogleAdsSync(input);
    return ok(result);
  } catch (error) {
    if (error instanceof GoogleAdsSyncConfigError) {
      return handleApiError(new ApiError(503, "GOOGLE_ADS_NOT_CONFIGURED", error.message));
    }
    return handleApiError(error);
  }
}