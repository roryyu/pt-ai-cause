/**
 * Google Ads 语义层初始化脚本（/semantic 数据初始化 · 幂等，可重复执行）
 *
 * 不调用 Google Ads API、不同步数据：只把已落地的 6 张 Google Ads 本地表挂载为语义模型
 * （cause.semantic_models）并补录口径指标定义（cause.metrics），随后核对各表行数与日期范围。
 * 定义唯一来源：lib/server/integrations/google-ads-semantic.ts（runGoogleAdsSync 同步后也会自动挂载）。
 *
 * 运行：npx tsx scripts/init-google-ads-semantic.ts
 * 前置：DATABASE_URL 指向的库已执行 prisma migrate deploy；建议先运行 init-google-ads-source.ts
 *       注册数据源（未注册时模型不关联数据源血缘，/ask 仍按本地表查询）
 */
export {}; // 标记为模块（顶层 await 需要）

process.loadEnvFile?.();

// 动态导入：确保 .env 先于 env 校验加载（静态 import 会提升先于 loadEnvFile 执行）
const { prisma } = await import("../lib/db");
const { mountGoogleAdsSemanticLayer, findGoogleAdsSourceId, GOOGLE_ADS_SEMANTIC_MODELS } = await import("../lib/server/integrations/google-ads-semantic");

try {
  const dataSourceId = await findGoogleAdsSourceId();
  if (!dataSourceId) console.warn("⚠️ 未找到已注册的「Google Ads」数据源，模型将不关联数据源（可先运行 scripts/init-google-ads-source.ts 后重跑）");
  const result = await mountGoogleAdsSemanticLayer({ dataSourceId, onLog: (line) => console.log(line) });

  console.log("→ 核对本地表数据 ...");
  for (const model of GOOGLE_ADS_SEMANTIC_MODELS) {
    const [exists] = await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>("SELECT to_regclass($1) IS NOT NULL AS ok", model.tableRef);
    if (!exists?.ok) {
      console.warn(`   ⚠️ ${model.tableRef} 不存在（先执行 prisma migrate deploy 或同步一次）`);
      continue;
    }
    const [stat] = await prisma.$queryRawUnsafe<Array<{ n: bigint; lo: string | null; hi: string | null }>>(
      `SELECT COUNT(*) AS n, MIN(stat_date)::text AS lo, MAX(stat_date)::text AS hi FROM ${model.tableRef}`,
    );
    console.log(`   ${model.tableRef}：${Number(stat?.n ?? 0)} 行（${stat?.lo ?? "-"} ~ ${stat?.hi ?? "-"}）`);
  }
  console.log(`✅ Google Ads 语义层初始化完成：${result.models.length} 个模型 / ${result.metrics} 条口径指标`);
} catch (error) {
  console.error("Google Ads 语义层初始化失败:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
