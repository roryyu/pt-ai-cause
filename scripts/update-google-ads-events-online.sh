#!/usr/bin/env bash
# Google Ads 事件转化次数 · 线上发布更新脚本（2026-12-02，幂等，可安全重跑）
#
# 本次变更内容：
#   1. 迁移 20261202110000_google_ads_event_conversions：
#      data.google_ads_daily_metrics 新增 firstdeposit_s2s / register_s2s 两列
#   2. 同步纳入 Firstdeposit-s2s(7350359503) / Register-s2s(7336832633) 两个 S2S 事件次数
#      （all_conversions 口径：匹配到广告互动的回传事件全量，可含小数归因信用）
#   3. 语义模型「Google Ads 投放日指标」扩至 37 指标 / 13 维度（表内全部数值列可查），
#      指标目录补 3 个派生口径（单次注册成本 / 单次首充成本 / 注册首充率）
#   4. POST /api/v1/daily-metrics 每行新增 "Firstdeposit-s2s" / "Register-s2s" 字段
#
# 用法（在已部署的应用目录内运行；容器部署时在 app 容器内执行）：
#   bash scripts/update-google-ads-events-online.sh [--from YYYY-MM-DD] [--to YYYY-MM-DD]
#   --from / --to  回补区间（含端点，账户时区）；缺省 2026-10-01 ~ 昨天（UTC 计算）
#
# 前置：
#   1. 新代码已部署（含本次迁移与同步模块变更），npm ci 已安装依赖（tsx 可用）
#   2. .env 已配置 DATABASE_URL 与 GOOGLE_APPLICATION_CREDENTIALS（服务端 ADC 凭据文件）
#   3. Google Ads 数据源已注册（未注册先跑 scripts/init-google-ads-online.sh）
#
# 行为：
#   - prisma migrate deploy 仅应用已提交迁移（生产安全，幂等）
#   - 回补为 upsert（PK stat_date×customer_id×campaign_id），全指标列一并刷新到
#     Google 最新口径；单日失败不阻断整批（记 warning 续跑，可单独重跑）
#   - 同步完成自动重建语义模型与指标目录；结尾校验事件列落库与模型指标数
set -euo pipefail
cd "$(dirname "$0")/.."

FROM=2026-10-01
# 昨天（UTC）：GNU date 优先，macOS BSD date 兜底
TO=$(date -u -d 'yesterday' +%F 2>/dev/null || date -u -v-1d +%F)
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM=$2; shift 2 ;;
    --to) TO=$2; shift 2 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
done

echo "→ [1/3] 应用数据库迁移（含 20261202110000_google_ads_event_conversions 事件列）..."
npx prisma migrate deploy

echo "→ [2/3] 回补 ${FROM} ~ ${TO} 投放数据（含事件次数，幂等 upsert；同步后自动重建语义模型）..."
npx tsx scripts/sync-google-ads-data.ts --from "$FROM" --to "$TO"

echo "→ [3/3] 校验事件列与语义模型 ..."
npx tsx -e "
process.loadEnvFile?.();
(async () => {
  const { prisma } = await import('./lib/db');
  const [model] = await prisma.\$queryRawUnsafe(
    \"SELECT jsonb_array_length(fields->'metrics') AS metrics, jsonb_array_length(fields->'dimensions') AS dims FROM cause.semantic_models WHERE id='semantic_model_google_ads_daily'\"
  );
  const [ev] = await prisma.\$queryRawUnsafe(
    \"SELECT COUNT(*) FILTER (WHERE firstdeposit_s2s>0 OR register_s2s>0)::int AS event_rows, SUM(firstdeposit_s2s)::float8 AS firstdeposit, SUM(register_s2s)::float8 AS register FROM data.google_ads_daily_metrics\"
  );
  console.log('  语义模型：' + (model?.metrics ?? 0) + ' 指标 / ' + (model?.dims ?? 0) + ' 维度（预期 37 / 13）');
  console.log('  事件列：有事件行 ' + (ev?.event_rows ?? 0) + ' | 首充合计 ' + (ev?.firstdeposit ?? 0) + ' | 注册合计 ' + (ev?.register ?? 0));
  if (!model || Number(model.metrics) < 37) { console.error('✗ 语义模型指标数低于预期，请检查上方同步日志'); process.exit(1); }
  console.log('✓ 更新完成。/api/v1/daily-metrics 已可返回 Firstdeposit-s2s / Register-s2s 字段');
  process.exit(0);
})().catch((e) => { console.error('✗ 校验失败：', e?.message ?? e); process.exit(1); });
"