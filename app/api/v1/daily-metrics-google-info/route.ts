import { z } from "zod";
import { prisma } from "@/lib/db";
import { ApiError, handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { cachedRestRequest } from "@/lib/server/connectors/api-cache";
import {
  GoogleAdsCustomerIdSchema, googleAdsConversionInfoScopeSchema, googleAdsManagerIds, googleAdsSourceConfig,
} from "@/lib/server/connectors/google-ads";

/**
 * POST /api/v1/daily-metrics-google-info — 内网机对机，无会话鉴权。
 * 入参：{ campaign_id: "23666557148", from?: "YYYY-MM-DD", to?: "YYYY-MM-DD" }。
 * 用本地日报定位客户账户，再通过 ADC 查询转化动作；不写业务数据、不触发同步。
 * 复用 PostgreSQL 查询缓存：相同数据源、账户及规范化入参的成功结果缓存 24 小时。
 * 多经理账户：按配置顺序逐个经理尝试，经理对该客户无权限（401/403）时换下一个。
 * 默认查询账户时区最近 30 个完整日。解释实际报表组成，不以无数据推断未配置目标。
 * 和 daily-metrics-google 一样，仅供可信集成使用，部署层须限制访问。
 */
const BodySchema = z.object({
  campaign_id: z.union([z.string(), z.number().int().positive().max(Number.MAX_SAFE_INTEGER)]).transform(String),
  from: z.string().optional(),
  to: z.string().optional(),
}).strict().transform((v) => ({
  campaignId: v.campaign_id,
  ...(v.from !== undefined ? { startDate: v.from } : {}),
  ...(v.to !== undefined ? { endDate: v.to } : {}),
})).pipe(googleAdsConversionInfoScopeSchema);

const ConfigSchema = z.object({
  protocol: z.literal("google_ads").optional(),
  customerId: GoogleAdsCustomerIdSchema.optional(),
  loginCustomerId: GoogleAdsCustomerIdSchema.optional(),
  loginCustomerIds: z.array(GoogleAdsCustomerIdSchema).optional(),
  directCustomerIds: z.array(GoogleAdsCustomerIdSchema).optional(),
}).refine((v) => Boolean(v.customerId || v.loginCustomerId));

export async function POST(request: Request) {
  try {
    const input = BodySchema.parse(await readJson<unknown>(request));
    const sources = await prisma.$queryRawUnsafe<Array<{ id: string; config: unknown }>>(
      "SELECT id, config FROM cause.data_sources WHERE name = $1 AND type = $2 LIMIT 1", "Google Ads", "api",
    );
    let rawConfig = sources[0]?.config;
    if (typeof rawConfig === "string") {
      try { rawConfig = JSON.parse(rawConfig); } catch { rawConfig = null; }
    }
    const parsed = ConfigSchema.safeParse(rawConfig);
    if (!parsed.success) throw new ApiError(503, "GOOGLE_ADS_NOT_CONFIGURED", "Google Ads 数据源未配置或账户配置无效");
    const config = parsed.data;
    const accounts = await prisma.$queryRawUnsafe<Array<{ customer_id: string }>>(
      "SELECT DISTINCT customer_id FROM data.google_ads_daily_metrics WHERE campaign_id = $1 ORDER BY customer_id LIMIT 2",
      input.campaignId,
    );
    if (accounts.length > 1) throw new ApiError(409, "AMBIGUOUS_CAMPAIGN", "该 campaign_id 对应多个客户账户，无法唯一确定查询范围");
    // 只有明确的单账户配置允许未同步计划直查；经理模式不猜测计划归属。
    const customerId = accounts[0]?.customer_id ?? (!config.loginCustomerId ? config.customerId : undefined);
    if (!customerId) throw new ApiError(404, "CAMPAIGN_ACCOUNT_NOT_FOUND", "尚未同步该 Campaign，无法定位客户账户，请先同步 Google Ads 日报");
    if (!GoogleAdsCustomerIdSchema.safeParse(customerId).success) throw new ApiError(503, "INVALID_CAMPAIGN_ACCOUNT", "Campaign 的客户账户记录无效");
    // 客户账号可能挂在任一经理下：逐个经理尝试，无权限时换下一个（单账户配置、直接授权的账号不带经理）
    const managers = config.directCustomerIds?.includes(customerId) ? [] : googleAdsManagerIds(config);
    let response!: Awaited<ReturnType<typeof cachedRestRequest>>;
    for (const manager of managers.length ? managers : [undefined]) {
      response = await cachedRestRequest(googleAdsSourceConfig(customerId, manager), {
        method: "POST", path: "conversionInfo", body: input,
      }, { sourceId: sources[0]!.id, signal: request.signal });
      if (![401, 403].includes(response.status)) break;
    }
    if (response.status !== 200) {
      const failure = response.body as { error?: string; code?: string; codes?: string[] };
      if (response.status === 404 && failure.code === "CAMPAIGN_NOT_FOUND") {
        throw new ApiError(404, "CAMPAIGN_NOT_FOUND", "Google Ads 中未找到该 Campaign");
      }
      const status = response.status === 504 ? 504 : [401, 403, 429].includes(response.status) ? 503 : 502;
      // 连接器已经脱敏；不返回凭证、原始 SDK 错误或完整数据源配置。
      throw new ApiError(status, "GOOGLE_ADS_QUERY_FAILED", failure.error ?? "Google Ads 转化说明查询失败", status !== 503 || response.status === 429,
        { codes: failure.codes ?? [] });
    }
    return ok((response.body as { rows: Array<{ metric: string; category: string; metric_zh: string }> }).rows);
  } catch (error) {
    return handleApiError(error);
  }
}
