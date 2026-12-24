import { prisma } from "@/lib/db";
import { ApiError } from "@/lib/server/api-error";
import { GoogleAdsCustomerIdSchema, googleAdsDirectIds, googleAdsManagerIds } from "@/lib/server/connectors/google-ads";
import { GoogleAdsSyncConfigError, fetchDirectAccount, googleAdsSearch, mergeManagerAccounts, selectSyncAccounts } from "./google-ads-sync";

/**
 * Google Ads 可用经理账户 / 客户账号列表（GET /api/v1/google-ads-accounts 的数据来源）。
 *
 * 与同步（runGoogleAdsSync）的账户发现同一口径：
 * - 经理来自数据源「Google Ads」config 的 loginCustomerIds / loginCustomerId；
 * - 每个经理查 customer_client：level 0 行是经理自身（取经理名称），其余行经 selectSyncAccounts
 *   只留非经理、启用、合法 10 位 ID 的客户账号；
 * - 同一客户挂在多个经理下时只保留首个经理（mergeManagerAccounts，与同步实际使用的经理一致）；
 * - 直接授权的客户账号（directCustomerIds）一并列出，managerId / managerName 为 null；
 * - 未配置经理、只配了单个 customerId 时，返回该账户，managerId / managerName 为 null。
 * 结果即「下次同步会覆盖的客户账号」。
 *
 * 缓存：进程内缓存到当天结束（按 UTC+8 自然日，与账户时区及日报口径一致），次日首次请求重新查询；
 * 并发请求共用同一次上游查询。任一经理查询失败整体报错且不写缓存，避免残缺列表被缓存一整天。
 * 进程重启或多实例时各自重新查询一次（每天每实例一次，API 开销可忽略）。
 */

export interface GoogleAdsAccountItem {
  customerId: string;
  customerName: string;
  managerId: string | null;
  managerName: string | null;
}

/** 经理账户下全部层级的 customer_client（level 0 为经理自身） */
export const ACCOUNT_LIST_QUERY =
  "SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, customer_client.status, " +
  "customer_client.level, customer_client.currency_code, customer_client.time_zone FROM customer_client";

/** 缓存日界时区：UTC+8（无夏令时，固定偏移） */
const CACHE_DAY_OFFSET_MS = 8 * 3_600_000;

/** 当前时刻所在的 UTC+8 自然日（YYYY-MM-DD），作为缓存键（纯函数） */
export function cacheDay(now: Date = new Date()): string {
  return new Date(now.getTime() + CACHE_DAY_OFFSET_MS).toISOString().slice(0, 10);
}

/** 单个经理的 customer_client 行 → 经理名称 + 客户账号（纯函数） */
export function parseManagerAccounts(rows: Array<Record<string, unknown>>, managerId: string): {
  managerName: string; accounts: ReturnType<typeof selectSyncAccounts>;
} {
  const self = rows.find((row) => {
    const c = row.customerClient as { id?: string; level?: string | number } | undefined;
    return String(c?.id ?? "") === managerId || Number(c?.level ?? -1) === 0;
  })?.customerClient as { descriptiveName?: string } | undefined;
  return { managerName: self?.descriptiveName ?? "", accounts: selectSyncAccounts(rows, managerId) };
}

/** 直接查询上游（不经缓存） */
export async function fetchGoogleAdsAccounts(): Promise<GoogleAdsAccountItem[]> {
  const sources = await prisma.$queryRawUnsafe<Array<{ config: unknown }>>(
    "SELECT config FROM cause.data_sources WHERE name = $1 AND type = $2 LIMIT 1",
    "Google Ads", "api",
  );
  const config = (typeof sources[0]?.config === "string" ? JSON.parse(sources[0].config) : sources[0]?.config ?? {}) as {
    customerId?: string; loginCustomerId?: string; loginCustomerIds?: string[]; directCustomerIds?: string[];
  };
  const managerIds = googleAdsManagerIds(config);
  const directIds = googleAdsDirectIds(config);
  const customerId = config.customerId ? GoogleAdsCustomerIdSchema.parse(config.customerId) : undefined;
  if (!customerId && managerIds.length === 0 && directIds.length === 0) {
    throw new ApiError(503, "GOOGLE_ADS_NOT_CONFIGURED", "Google Ads 数据源未配置账户，请先运行 scripts/init-google-ads-source.ts");
  }

  try {
    if (managerIds.length === 0 && directIds.length === 0) {
      // 单账户模式：没有经理，返回配置的客户账号本身
      const rows = await googleAdsSearch(customerId!, undefined, "SELECT customer.id, customer.descriptive_name FROM customer LIMIT 1");
      const c = rows[0]?.customer as { id?: string; descriptiveName?: string } | undefined;
      return [{ customerId: customerId!, customerName: c?.descriptiveName ?? "", managerId: null, managerName: null }];
    }
    const managerNames = new Map<string, string>();
    const groups = [];
    for (const managerId of managerIds) {
      const parsed = parseManagerAccounts(await googleAdsSearch(managerId, managerId, ACCOUNT_LIST_QUERY), managerId);
      managerNames.set(managerId, parsed.managerName);
      groups.push(parsed.accounts);
    }
    groups.push(await Promise.all(directIds.map((id) => fetchDirectAccount(id, googleAdsSearch))));
    return mergeManagerAccounts(groups).map((account) => ({
      customerId: account.id,
      customerName: account.name,
      managerId: account.loginCustomerId ?? null,
      managerName: account.loginCustomerId ? managerNames.get(account.loginCustomerId) ?? "" : null,
    }));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    // 上游错误信息已由 googleAdsSearch 脱敏（不含凭证）
    if (error instanceof GoogleAdsSyncConfigError) throw new ApiError(503, "GOOGLE_ADS_NOT_CONFIGURED", message);
    throw new ApiError(502, "GOOGLE_ADS_QUERY_FAILED", `Google Ads 账户列表查询失败：${message}`, true);
  }
}

let cache: { day: string; data: GoogleAdsAccountItem[] } | undefined;
let inflight: { day: string; promise: Promise<GoogleAdsAccountItem[]> } | undefined;

/** 带当天缓存的账户列表；refresh=true 跳过缓存重新查询并刷新缓存 */
export async function listGoogleAdsAccounts(options: { refresh?: boolean; now?: Date } = {}): Promise<{
  data: GoogleAdsAccountItem[]; cachedDay: string; fromCache: boolean;
}> {
  const day = cacheDay(options.now);
  if (!options.refresh && cache?.day === day) return { data: cache.data, cachedDay: day, fromCache: true };
  if (!options.refresh && inflight?.day === day) return { data: await inflight.promise, cachedDay: day, fromCache: false };
  const promise = fetchGoogleAdsAccounts();
  inflight = { day, promise };
  try {
    const data = await promise;
    cache = { day, data };
    return { data, cachedDay: day, fromCache: false };
  } finally {
    if (inflight?.promise === promise) inflight = undefined;
  }
}

/** 测试用：清空缓存 */
export function resetGoogleAdsAccountsCache(): void {
  cache = undefined;
  inflight = undefined;
}
