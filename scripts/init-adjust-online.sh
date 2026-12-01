#!/usr/bin/env bash
# Adjust 线上初始化：注册数据源 + 语义初始化 + 回补历史投放数据（幂等，可安全重跑）
#
# 用法（在已部署的应用目录内运行，如 /srv/cause/app；容器部署时在应用容器内执行）：
#   bash scripts/init-adjust-online.sh [--from YYYY-MM-DD] [--to YYYY-MM-DD]
#   --from / --to  回补区间（含端点，YYYY-MM-DD）；缺省 2026-10-01 ~ 昨天（UTC 计算）
#
# 前置：
#   1. prisma migrate deploy 已执行（cause schema 与业务表就绪；adjust 落库表由同步运行时幂等创建）
#   2. .env 已配置 DATABASE_URL 与 ADJUST_API_TOKEN（Adjust 控制面板 → 账户设置 → 个人档案）
#   3. npm ci 已安装依赖（tsx 可用）
#   4. 同库须有 decision.campaigns 且 name 非空——同步白名单取自该表，缺失/为空时本次跳过同步
#
# 行为：
#   - 数据源「Adjust 报告服务」按 name+type 幂等注册/刷新（bearer 凭证取 ADJUST_API_TOKEN，token 轮换后重跑即可）
#   - 只拉 decision.campaigns 白名单内的 campaign（上游 campaign_network__in 过滤 + 落库前二次校验）
#   - 同步为 upsert（PK stat_date×network×country_code×os_name×campaign_network），单日失败不阻断整批
#   - 同步完成自动挂载语义模型（5 维 / 17 指标）并补录指标定义，结尾输出库内汇总供核对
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

echo "→ [1/2] 注册/刷新 Adjust 数据源 + 语义初始化（含昨日 1 天探活）..."
npx tsx scripts/init-adjust-source.ts --days 1

echo "→ [2/2] 回补 ${FROM} ~ ${TO} 投放数据（decision.campaigns 白名单，幂等 upsert）..."
npx tsx scripts/sync-adjust-data.ts --from "$FROM" --to "$TO"

echo "✓ Adjust 初始化完成。核对上方「库内 N 天 / N 行」汇总；如需每日增量，在应用容器内 cron 跑 npx tsx scripts/sync-adjust-data.ts --days 3（HTTP 接口需登录态，不适合裸 cron）"