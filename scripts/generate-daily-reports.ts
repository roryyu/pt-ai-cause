/**
 * 生成投放日报到本地（CLI 入口，不发送）
 *
 * 运行：npx tsx scripts/generate-daily-reports.ts [--date YYYY-MM-DD] [--project 项目] [--out 目录] [--google]
 *   --date    统计截止日（默认 UTC+8 的昨天）
 *   --project 只生成该项目（默认六个项目都生成）
 *   --out     输出目录（默认 .reports/，已被 gitignore 忽略）
 *   --google  改为生成 Google Ads 近 14 天日报 PDF（2026-12-23 起不再随 Lark 发送，仅供本地查看）
 * 产物：每个项目的详细数据 <项目>-channel-detail-<date>.pdf 与总体情况图 <项目>-channel-overview-<date>.png；
 *      --google 时为 google-ads-daily-<date>.pdf
 * 发送到 Lark 见 scripts/send-daily-reports.ts。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

process.loadEnvFile?.();

const argOf = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

// 动态导入：确保 .env 先于 env 校验加载
const { yesterdayUtc8 } = await import("../lib/server/reports/daily-report-core");
const endDate = argOf("--date") ?? yesterdayUtc8();
const outDir = resolve(argOf("--out") ?? ".reports");

async function save(file: { fileName: string; data: Uint8Array }) {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, file.fileName), file.data);
  console.log(`✅ 已生成：${join(outDir, file.fileName)}`);
}

try {
  console.log(`→ 取数并渲染（截止 ${endDate}）...`);
  if (process.argv.includes("--google")) {
    const { GOOGLE_ADS_LAYOUT, loadGoogleAdsDailyReport, renderGoogleAdsDailyReportHtml } = await import("../lib/server/reports/google-ads-daily-report");
    const { summarizeReport } = await import("../lib/server/reports/report-summary");
    const { renderPdfs } = await import("../lib/server/reports/pdf");
    const report = await loadGoogleAdsDailyReport(endDate);
    const summary = await summarizeReport("Google Ads 投放日报", report, GOOGLE_ADS_LAYOUT);
    const [data] = await renderPdfs([renderGoogleAdsDailyReportHtml(report, summary.text)]);
    await save({ fileName: `google-ads-daily-${endDate}.pdf`, data: data! });
  } else {
    const { buildDailyReport } = await import("../lib/server/reports/daily-report-delivery");
    const { ADJUST_PROJECTS } = await import("../lib/server/integrations/adjust-projects");
    const only = argOf("--project");
    const projects = ADJUST_PROJECTS.filter((p) => !only || p === only);
    if (!projects.length) throw new Error(`--project 无效：${only}，可选 ${ADJUST_PROJECTS.join("、")}`);
    for (const project of projects) {
      const report = await buildDailyReport(endDate, project, { log: console.log });
      await save(report.pdf);
      if (report.image) await save(report.image);
      console.log(`【${project}】${report.summary}\n`);
    }
  }
  process.exit(0);
} catch (err) {
  console.error("生成日报失败:", err instanceof Error ? err.message : err);
  process.exit(1);
}
