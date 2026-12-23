/**
 * 每日投放日报 Lark 定时发送（CLI 入口，外部 cron 每日调用）
 *
 * 收件人来自管理页「报告订阅」（cause.report_subscriptions，仅启用的订阅），每人依次收到
 * 综述文字、渠道总体情况图与详细数据 PDF。管理页「立即发送」与本脚本共用同一投递链路。
 * 职责：Cause 发数据分析日报；Decision 发转化率告警，两边 Lark 逻辑各自一份、互不依赖。
 *
 * 运行：npx tsx scripts/send-daily-reports.ts [--date YYYY-MM-DD] [--to a@x.com,b@y.com] [--force] [--dry-run]
 *   --date     统计截止日（默认 UTC+8 的昨天）
 *   --to       临时指定收件人（不读订阅表，联调发给自己用；不受 LARK_REPORT_ENABLED 开关限制）
 *   --force    忽略「当日已发送」标记强制重发
 *   --dry-run  只生成图与 PDF 到 .reports/ 并打印综述文字，不调用 Lark
 * 前置：.env LARK_REPORT_ENABLED=true + LARK_APP_ID / LARK_APP_SECRET；管理页已绑定收件邮箱；
 *      应用开通 im:message:send_as_bot、im:resource、contact:user.id:readonly，收件人在应用可用范围内。
 * cron 示例（排在 Google Ads / Adjust 同步之后）：
 *   30 10 * * * cd /app && npx tsx scripts/send-daily-reports.ts >> /var/log/cause-daily-report.log 2>&1
 * 幂等：同日已成功发送的收件人自动跳过（标记在 .deliveries/lark-reports/），可安全重跑。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

process.loadEnvFile?.();

const argOf = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const dryRun = process.argv.includes("--dry-run");
const force = process.argv.includes("--force");
const toArg = argOf("--to");

// 动态导入：确保 .env 先于 env 校验加载
const { env } = await import("../lib/env");
const { yesterdayUtc8 } = await import("../lib/server/reports/daily-report-core");
const delivery = await import("../lib/server/reports/daily-report-delivery");
const subscriptions = await import("../lib/server/reports/report-subscriptions");

const endDate = argOf("--date") ?? yesterdayUtc8();

try {
  if (dryRun) {
    const report = await delivery.buildDailyReport(endDate, { log: console.log });
    const outDir = resolve(".reports");
    await mkdir(outDir, { recursive: true });
    for (const f of [report.pdf, report.image]) if (f) await writeFile(join(outDir, f.fileName), f.data);
    console.log(`（dry-run，不发送）PDF 与渠道总体情况图已写入 ${outDir}\n`);
    console.log(delivery.buildReportText(report, Boolean(report.image)));
    process.exit(0);
  }

  let results: Array<{ status: string }>;
  if (toArg) {
    // 联调：直接发给指定收件人，不读写订阅表
    const recipients = delivery.parseRecipients(toArg);
    if (!recipients.length) throw new Error("--to 未提供有效邮箱");
    console.log(`→ 生成并发送日报（截止 ${endDate}，临时收件人 ${recipients.length} 个）...`);
    results = await delivery.runDailyReportDelivery({ endDate, recipients, client: subscriptions.larkClientFromEnv(), force, log: console.log });
  } else {
    if (!env.LARK_REPORT_ENABLED) {
      console.log("（LARK_REPORT_ENABLED 未开启，跳过定时发送；联调可用 --to 指定收件人或 --dry-run 预览）");
      process.exit(0);
    }
    console.log(`→ 生成并发送日报（截止 ${endDate}，收件人取管理页启用的订阅）...`);
    results = await subscriptions.deliverToSubscriptions({ endDate, force, log: console.log });
    if (!results.length) console.log("（没有启用的订阅，未发送）");
  }

  const count = (s: string) => results.filter((r) => r.status === s).length;
  console.log(`完成：发送 ${count("sent")}，跳过 ${count("skipped")}，失败 ${count("failed")}`);
  process.exit(count("failed") ? 1 : 0);
} catch (err) {
  console.error("每日报告发送失败:", err instanceof Error ? err.message : err);
  process.exit(1);
}
