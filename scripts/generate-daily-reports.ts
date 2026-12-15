/**
 * 生成每日 PDF 报表到本地（CLI 入口，不发送）：Google Ads 与 Adjust 各一份
 *
 * 运行：npx tsx scripts/generate-daily-reports.ts [--date YYYY-MM-DD] [--out 目录] [--only google|adjust]
 *   --date  统计截止日（默认 UTC+8 的昨天），报表覆盖截止日向前 14 天并对比再往前 14 天
 *   --out   输出目录（默认 .reports/，已被 gitignore 忽略）
 *   --only  只生成其中一份（缺省两份都生成）
 * 产物：google-ads-daily-<date>.pdf / adjust-daily-<date>.pdf 与同名 .html（便于浏览器预览排版）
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
const { buildDailyReports } = await import("../lib/server/reports/daily-report-delivery");
const { renderPdfs } = await import("../lib/server/reports/pdf");

const endDate = argOf("--date") ?? yesterdayUtc8();
const outDir = resolve(argOf("--out") ?? ".reports");
const only = argOf("--only");
if (only && only !== "google" && only !== "adjust") {
  console.error("--only 只能是 google 或 adjust");
  process.exit(1);
}

try {
  console.log(`→ 取数并渲染（截止 ${endDate}，近 14 天 + 对比前 14 天）...`);
  const built = await buildDailyReports(endDate, only ? [only as "google" | "adjust"] : undefined);
  const pdfs = await renderPdfs(built.map((b) => b.html));
  await mkdir(outDir, { recursive: true });
  for (const [i, b] of built.entries()) {
    const pdfPath = join(outDir, b.fileName);
    await writeFile(pdfPath.replace(/\.pdf$/, ".html"), b.html, "utf8");
    await writeFile(pdfPath, pdfs[i]!);
    console.log(`✅ 已生成：${pdfPath}`);
    console.log(`   综述（${b.summary.source === "ai" ? "大模型生成" : `规则兜底：${b.summary.reason}`}）：${b.summary.text}`);
  }
  process.exit(0);
} catch (err) {
  console.error("生成每日报表失败:", err instanceof Error ? err.message : err);
  process.exit(1);
}
