/**
 * Google Ads 两表数据导出为线上发布 SQL（幂等 upsert 包）
 *
 * 前置：本地已跑 scripts/sync-google-ads-data.ts 回补目标区间（两表均为最新数据）。
 * 运行：npx tsx scripts/export-google-ads-sql.ts --from 2026-10-01 --to 2026-12-04 [--out 路径]
 *
 * 产物结构（单文件，psql 直接执行）：
 * 1. DDL：按序内嵌 prisma/migrations 的 google_ads 三个迁移（全部 IF NOT EXISTS / IF EXISTS，
 *    与线上 db:deploy 幂等共存：先走迁移再执行本文件、或直接执行本文件均安全）
 * 2. 数据：data.google_ads_daily_metrics / data.google_ads_daily_event_metrics 区间内全行，
 *    批量 INSERT ... ON CONFLICT (主键) DO UPDATE（重跑覆盖为最新值，synced_at 保留本地同步时间）
 * 3. 单事务包裹（BEGIN/COMMIT），失败整体回滚不留半截数据
 *
 * 列清单运行时读 information_schema（按 ordinal_position），改列无需改本脚本；
 * 全部列 ::text 出口保精度（numeric/bigint 原样落字面量，文本/日期/时间戳标准转义）。
 */
import { writeFileSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

process.loadEnvFile?.();

const argOf = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const from = argOf("--from");
const to = argOf("--to");
if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
  console.error("用法：npx tsx scripts/export-google-ads-sql.ts --from YYYY-MM-DD --to YYYY-MM-DD [--out 路径]");
  process.exit(1);
}
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = argOf("--out") ?? resolve(repoRoot, `doc/google-ads-data-${from.replaceAll("-", "")}-${to.replaceAll("-", "")}.sql`);

const { prisma } = await import("../lib/db");

/** 文本类（需引号转义）；numeric/bigint/integer 原样输出字面量 */
const QUOTED_TYPES = new Set(["text", "date", "timestamp with time zone", "character varying"]);
const sqlQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;

const TABLES = [
  { table: "data.google_ads_daily_metrics", pk: ["stat_date", "customer_id", "campaign_id"] },
  { table: "data.google_ads_daily_event_metrics", pk: ["stat_date", "customer_id", "campaign_id", "action"] },
] as const;

const MIGRATIONS = [
  "20261201105000_google_ads_daily_metrics",
  "20261202110000_google_ads_event_conversions",
  "20261204100000_google_ads_daily_event_metrics",
];

const BATCH = 200;
const parts: string[] = [];
parts.push(`-- Google Ads 投放数据发布包（${from} ~ ${to}，导出于 ${new Date().toISOString()}）`);
parts.push(`-- 生成：npx tsx scripts/export-google-ads-sql.ts --from ${from} --to ${to}`);
parts.push(`-- 幂等：DDL 全部 IF NOT EXISTS / IF EXISTS；数据 ON CONFLICT DO UPDATE，可安全重跑`);
parts.push("BEGIN;");
parts.push("");
parts.push("-- ─── 1. DDL（与 prisma/migrations 同构，已走 db:deploy 的库为空操作） ───");
for (const m of MIGRATIONS) {
  parts.push(`-- migration: ${m}`);
  parts.push(readFileSync(resolve(repoRoot, `prisma/migrations/${m}/migration.sql`), "utf8").trim());
  parts.push("");
}

const counts: Record<string, number> = {};
for (const { table, pk } of TABLES) {
  const cols = await prisma.$queryRawUnsafe<Array<{ column_name: string; data_type: string }>>(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
    ...table.split("."),
  );
  if (cols.length === 0) throw new Error(`表不存在或无列：${table}`);
  const names = cols.map((c) => c.column_name);
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, string>>>(
    `SELECT ${names.map((c) => `"${c}"::text AS "${c}"`).join(", ")}
     FROM ${table} WHERE stat_date BETWEEN $1::date AND $2::date
     ORDER BY ${pk.map((c) => `"${c}"`).join(", ")}`,
    from, to,
  );
  counts[table] = rows.length;
  parts.push(`-- ─── 2. 数据：${table}（${rows.length} 行） ───`);
  const updateSet = names.filter((c) => !(pk as readonly string[]).includes(c)).map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const values = chunk.map((r) => `(${cols.map((c) => {
      const v = r[c.column_name];
      if (v === null || v === undefined) return "NULL";
      return QUOTED_TYPES.has(c.data_type) ? sqlQuote(v) : v;
    }).join(", ")})`);
    parts.push(`INSERT INTO ${table} (${names.map((c) => `"${c}"`).join(", ")})\nVALUES\n${values.join(",\n")}\nON CONFLICT (${pk.map((c) => `"${c}"`).join(", ")}) DO UPDATE SET ${updateSet};`);
  }
  parts.push("");
}
parts.push("COMMIT;");
parts.push(`-- 导出行数：${Object.entries(counts).map(([t, n]) => `${t}=${n}`).join("，")}`);

writeFileSync(out, parts.join("\n") + "\n", "utf8");
console.log(`✅ 已导出 ${out}`);
for (const [t, n] of Object.entries(counts)) console.log(`   ${t}：${n} 行`);
process.exit(0);