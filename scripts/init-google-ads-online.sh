#!/usr/bin/env bash
# Google Ads 线上初始化：注册数据源 + 回补历史投放数据（幂等，可安全重跑）
#
# 用法（在已部署的应用目录内运行，如 /srv/cause/app；容器部署时在应用容器内执行）：
#   bash scripts/init-google-ads-online.sh [--from YYYY-MM-DD] [--to YYYY-MM-DD]
#                                          [--customer-id 1234567890] [--login-customer-id 9876543210]
#   --from / --to        回补区间（含端点，账户时区）；缺省 2026-10-01 ~ 昨天（UTC 计算）
#   --customer-id        默认投放账户（10 位数字，可选）
#   --login-customer-id  经理账户（可选；配置后自动枚举其下全部启用客户账号逐个同步）
#
# 前置：
#   1. prisma migrate deploy 已执行（含 20261201105000_google_ads_daily_metrics 建表
#      与 20261202110000_google_ads_event_conversions 事件次数列迁移）
#   2. .env 已配置 DATABASE_URL 与 GOOGLE_APPLICATION_CREDENTIALS（服务端 ADC 凭据文件）
#   3. npm ci 已安装依赖（tsx 可用）
#
# 行为：
#   - 数据源按 name+type 幂等注册/刷新，不存任何凭证
#   - 同步为 upsert（PK stat_date×customer_id×campaign_id），单日失败不阻断整批
#   - 每日先落日报表，再按转化动作分段拉全部事件落 data.google_ads_daily_event_metrics
#     （PK stat_date×customer_id×campaign_id×action，conversions / all_conversions 双口径）
#   - 同步完成自动挂载语义模型并补录指标定义，结尾输出库内汇总供核对
set -euo pipefail
cd "$(dirname "$0")/.."

FROM=2026-10-01
# 昨天（UTC）：GNU date 优先，macOS BSD date 兜底
TO=$(date -u -d 'yesterday' +%F 2>/dev/null || date -u -v-1d +%F)
CUSTOMER_ID=""
LOGIN_CUSTOMER_ID=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM=$2; shift 2 ;;
    --to) TO=$2; shift 2 ;;
    --customer-id) CUSTOMER_ID=$2; shift 2 ;;
    --login-customer-id) LOGIN_CUSTOMER_ID=$2; shift 2 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
done

echo "→ [1/2] 注册/刷新 Google Ads 数据源 ..."
if [ -n "$CUSTOMER_ID" ]; then
  npx tsx scripts/init-google-ads-source.ts --customer-id "$CUSTOMER_ID" ${LOGIN_CUSTOMER_ID:+--login-customer-id "$LOGIN_CUSTOMER_ID"}
else
  npx tsx scripts/init-google-ads-source.ts ${LOGIN_CUSTOMER_ID:+--login-customer-id "$LOGIN_CUSTOMER_ID"}
fi

echo "→ [2/2] 回补 ${FROM} ~ ${TO} 投放数据（账户时区，幂等 upsert）..."
npx tsx scripts/sync-google-ads-data.ts --from "$FROM" --to "$TO"

echo "✓ Google Ads 初始化完成。核对上方「库内 N 天 / N 行」汇总；如需每日增量，配置 cron 触发 POST /api/v1/syncs/google-ads"