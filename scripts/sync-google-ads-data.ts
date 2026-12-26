/**
 * Google Ads 投放数据同步脚本（CLI 入口）
 *
 * 核心逻辑在 lib/server/integrations/google-ads-sync.ts（与
 * `POST /api/v1/syncs/google-ads` 服务内触发共用），本脚本仅负责
 * 环境变量加载、--days / --from+--to 参数解析与控制台输出。
 *
 * 运行：npx tsx scripts/sync-google-ads-data.ts [--days N | --from YYYY-MM-DD --to YYYY-MM-DD]
 *   不带日期参数    每日同步（cron 用）：全部表拉昨日，日报表与事件表重拉前七天（按各账户时区），覆盖转化延迟回传与花费修正
 *   --days N       回补近 N 天，对全部所选表生效（--days 1 即只拉昨日、不重拉前七天）
 *   --from / --to  回补绝对日期区间（含端点，YYYY-MM-DD，账户时区）；同时提供时优先于 --days
 *   --tables       只同步部分表（逗号分隔，缺省全部）：daily,event,keyword,asset,searchkey,tcpa,budget
 *                  例：单独回补搜索词 --from 2026-10-01 --to 2026-12-07 --tables searchkey（省 API 配额）
 *   --accounts     只同步指定客户账号（逗号分隔 10 位 ID，缺省全部）：新增账号回补历史时用，不重拉其他账号
 *                  例：--from 2026-10-01 --to 2026-12-14 --accounts 2496010497
 * 账户范围：数据源配置了经理账户（loginCustomerId / 多经理 loginCustomerIds）时，逐个经理自动枚举其下
 *          全部启用客户账号同步；经理下新增客户账号无需改配置
 * 前置：.env GOOGLE_APPLICATION_CREDENTIALS（ADC）+ 已注册 Google Ads 数据源默认账户
 *      （npx tsx scripts/init-google-ads-source.ts --customer-id ... [--login-customer-id ...]）
 * 预算表：Google 只返回当前预算，历史预算由近 30 天变更记录还原；更早日期为估计值（budget_amount_source=estimated）。
 * 幂等：重复执行为 upsert（PK stat_date×customer_id×campaign_id），可安全重跑。
 */
import type { SyncTableKey } from "../lib/server/integrations/google-ads-sync"; // 仅类型，编译期擦除，不影响 .env 先加载

process.loadEnvFile?.();

// --days N 解析（缺省为 undefined：每日同步，日报与事件表重拉前七天）
const daysArgIdx = process.argv.indexOf("--days");
const days = daysArgIdx >= 0 ? Math.max(1, Number(process.argv[daysArgIdx + 1]) || 1) : undefined;
// --from / --to 解析（绝对日期区间 YYYY-MM-DD，回补历史中段；同时提供时优先于 --days）
const fromIdx = process.argv.indexOf("--from");
const toIdx = process.argv.indexOf("--to");
const from = fromIdx >= 0 ? process.argv[fromIdx + 1] : undefined;
const to = toIdx >= 0 ? process.argv[toIdx + 1] : undefined;
// --tables 解析（逗号分隔；非法表名由 runGoogleAdsSync 校验报错）
const tablesIdx = process.argv.indexOf("--tables");
const tables = tablesIdx >= 0 ? (process.argv[tablesIdx + 1] ?? "").split(",").map((t) => t.trim()).filter(Boolean) : undefined;
// --accounts 解析（逗号分隔客户账号 ID；不在发现范围内由 runGoogleAdsSync 报错）
const accountsIdx = process.argv.indexOf("--accounts");
const accounts = accountsIdx >= 0 ? (process.argv[accountsIdx + 1] ?? "").split(",").map((t) => t.trim()).filter(Boolean) : undefined;

// 动态导入：确保 .env 先于 env 校验加载（静态 import 会提升先于 loadEnvFile 执行）
const { runGoogleAdsSync } = await import("../lib/server/integrations/google-ads-sync");

runGoogleAdsSync({ days, from, to, tables: tables as SyncTableKey[] | undefined, accounts, onLog: console.log })
  .then((result) => {
    if (result.skipped) console.log(`（本次跳过：${result.skipped}）`);
    process.exit(result.ok ? 0 : 1);
  })
  .catch((err) => {
    console.error("Google Ads 数据同步失败:", err instanceof Error ? err.message : err);
    process.exit(1);
  });