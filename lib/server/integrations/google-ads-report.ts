import { prisma } from "@/lib/db";
import type { GoogleAdsReport, GoogleAdsReportScope, ReportDay } from "@/lib/server/connectors/google-ads";

/**
 * Google Ads 明确日期报表：本地落地表读取器（MCP ask 的 googleAdsReport 路径）。
 *
 * 数据来自 data.google_ads_daily_metrics（定时同步 T+1，见 google-ads-sync.ts），
 * 不再直连 Google Ads API；返回形状与原 readGoogleAdsReport 完全一致
 * （GoogleAdsReport + ReportDay[]，只含 spendMicros/impressions/clicks），调用方零改动。
 *
 * 完整性口径（诚实边界，不用局部数据冒充完整区间）：
 * - 客户账户从未同步 → 抛「未开通」（同原 API 版对未授权客户的拒绝口径）；
 * - 请求区间完整落在该账户已同步日期覆盖内 → complete（有行）/ empty（无行，Google 省略无指标日）；
 * - 区间任一端超出已同步覆盖 → incomplete（无法核实，建议补同步）。
 */
export async function readGoogleAdsLocalReport(scope: GoogleAdsReportScope): Promise<{ report: GoogleAdsReport; days: ReportDay[] }> {
  // 账户同步覆盖与币种/时区（stat_date 按账户时区，与同步口径一致）
  const [coverage] = await prisma.$queryRawUnsafe<Array<{ min_date: string | null; max_date: string | null; currency_code: string; time_zone: string }>>(
    `SELECT MIN(stat_date)::text AS min_date, MAX(stat_date)::text AS max_date,
            COALESCE(MAX(currency_code), '') AS currency_code, COALESCE(MAX(time_zone), '') AS time_zone
     FROM data.google_ads_daily_metrics WHERE customer_id = $1`,
    scope.customerId,
  );
  if (!coverage?.min_date || !coverage.max_date) {
    throw new Error("当前服务未开通该 Google Ads 报表范围");
  }
  const base = { scope, currency: coverage.currency_code, timeZone: coverage.time_zone };
  if (scope.startDate < coverage.min_date || scope.endDate > coverage.max_date) {
    // 超出已同步覆盖（T+1 或尚未补同步）：不返回空/局部数据冒充完整结论
    return { report: { ...base, status: "incomplete" }, days: [] };
  }
  const rows = await prisma.$queryRawUnsafe<Array<{ date: string; cost_micros: bigint; impressions: bigint; clicks: bigint }>>(
    `SELECT stat_date::text AS date, cost_micros, impressions, clicks
     FROM data.google_ads_daily_metrics
     WHERE customer_id = $1 AND campaign_id = $2 AND stat_date >= $3::date AND stat_date <= $4::date
     ORDER BY stat_date`,
    scope.customerId, scope.campaignId, scope.startDate, scope.endDate,
  );
  if (!rows.length) return { report: { ...base, status: "empty" }, days: [] };
  const days: ReportDay[] = rows.map((r) => ({
    date: r.date, spendMicros: String(r.cost_micros), impressions: String(r.impressions), clicks: String(r.clicks),
  }));
  let spend = 0n, impressions = 0n, clicks = 0n;
  for (const r of rows) { spend += BigInt(r.cost_micros); impressions += BigInt(r.impressions); clicks += BigInt(r.clicks); }
  return {
    report: { ...base, status: "complete", totals: { spendMicros: String(spend), impressions: String(impressions), clicks: String(clicks) } },
    days,
  };
}