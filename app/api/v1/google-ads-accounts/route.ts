import { handleApiError, ok } from "@/lib/server/api-runtime";
import { listGoogleAdsAccounts } from "@/lib/server/integrations/google-ads-accounts";

/**
 * GET /api/v1/google-ads-accounts — Google Ads 可用经理账户与客户账号（内网机对机，无会话鉴权）
 *
 * 返回数据源已配置的经理账户下全部启用的客户账号（与每日同步覆盖范围一致），每个客户一行：
 * { customerId, customerName, managerId, managerName }，按 customerId 排序。
 * 经 Google Ads API 实时查询，结果在进程内缓存到当天结束（UTC+8 自然日）；
 * ?refresh=1 跳过缓存重新查询（经理下刚新增客户账号时用）。
 * 和 daily-metrics-google 系列一样，仅供可信集成使用，部署层须限制访问。
 */
export async function GET(request: Request) {
  try {
    const refresh = ["1", "true"].includes(new URL(request.url).searchParams.get("refresh") ?? "");
    const { data } = await listGoogleAdsAccounts({ refresh });
    return ok(data);
  } catch (error) {
    return handleApiError(error);
  }
}
