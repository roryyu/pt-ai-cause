# deploy_20261208_tcpa.md — Google Ads Campaign 目标 CPA（tCPA）日表：部署引导（2026-12-08）

本次在 [deploy_20261208.md](./deploy_20261208.md)（搜索词表）基础上**纯新增**一张 Campaign tCPA 日表和对应同步，不改任何已有表结构与接口。常规发版流程沿用 [deploy.md](./deploy.md) §4.1，本文只列增量步骤。两份可以同一次发版一起上，也可以分开上。

> 本次迁移只有 `CREATE TABLE / INDEX IF NOT EXISTS`，**无破坏性**，可直接回滚代码。

## 1. 变更摘要

| 面 | 变更 |
| --- | --- |
| 新表 `data.google_ads_daily_campaign_tcpa_metrics` | 日×客户账户×Campaign（3 维主键，与日报表 `data.google_ads_daily_metrics` 相同，可直接 JOIN）。核心列 `average_target_cpa`（当日平均目标 CPA，账户币种）+ `average_target_cpa_micros`（原值）；附当日 `cost` / `conversions` / `cost_per_conversion`（实际 CPA）等，便于目标与实际对比 |
| 同步管道 | 每日顺序：日报表 → 事件表 → 关键词表 → 素材表 → 搜索词表 → **tCPA 表**；每账户每天多 1 次 API 请求 |
| 同步选项 `tables` | 新增可选值 `tcpa`（`daily,event,keyword,asset,searchkey,tcpa`）。CLI `--tables tcpa`，API `{"tables":["tcpa"]}` |
| 导出脚本 | `scripts/export-google-ads-sql.ts` 新增 `tcpa` 表与迁移 |
| 新接口 | `POST /api/v1/daily-metrics-google-tcpa-detail`：机对机无鉴权 tCPA 日明细直查，入参与 `daily-metrics-google-detail` / `daily-metrics-google-keyword-detail` 一致（`campaigns` 按计划名 / Campaign ID + `from`/`to`）；每行含当日平均目标 CPA 与实际 CPA；行数上限 20000，超限回 `truncated: true`。契约见 [api-daily-metrics-google-public-campaigns.md](./api-daily-metrics-google-public-campaigns.md) §9 |
| 语义层 | **不变**（新表暂不挂语义模型，见 §6） |

### tCPA 口径（消费前必读）

- **层级：tCPA 是 Campaign 级设置。** 在 Google Ads 里有两个设置位置，本表都覆盖，不用区分：
  - 出价策略 `TARGET_CPA`（旧式 / Demand Gen 等）→ `campaign.target_cpa.target_cpa_micros`
  - 「尽可能提高转化次数」+ 设定目标 CPA（Search / PMax 常用，`bidding_strategy_type = MAXIMIZE_CONVERSIONS`）→ `campaign.maximize_conversions.target_cpa_micros`
  - Ad group 可以单独覆盖 Campaign 的目标（`ad_group.target_cpa_micros`），实测 115 个 ad group 只有 2 个用了，且 API 不给 ad group 级的历史值，**本表不含**。
- **数据来源**：`FROM campaign` 的 `metrics.average_target_cpa_micros`，按天分段。这是唯一能回补历史的来源：
  - `campaign.*.target_cpa_micros` 只是查询时的当前设置，回补历史会把今天的值套到过去；
  - `change_event`（变更记录）只保留 30 天。
  - 本指标回溯深度与报表一致（实测到 2025-04 仍有值）；按 ad group 查会被 API 拒绝（`PROHIBITED_METRIC_IN_SELECT_OR_WHERE_CLAUSE`）。
- **当天改过目标时是加权平均**：例如 XC_Search_Product 11-09 13:55 由 19 调到 19.5，当日记 19.337；改目标当天偶尔会记成无值（如 XC-PMAX-Xmas-CP 12-05 21:19 设 20，12-05 无行，12-06 起为 20）。
- **只落当日实际有 tCPA 的行**（GAQL 过滤 `average_target_cpa_micros > 0`）：CPM / 点击出价、或只开「尽可能提高转化次数」但没设目标的 Campaign 不入表。所以「出价类型是 MAXIMIZE_CONVERSIONS 但当天不在本表」= 当天没设目标 CPA。
- `campaign_status` / `bidding_strategy_type` 是**同步当时的快照**，不是当日值（与日报表同口径）。
- 实际 CPA 按区间算时用 `SUM(cost) / SUM(conversions)`，不要对 `cost_per_conversion` 求平均：

  ```sql
  SELECT campaign_name,
         SUM(cost) / NULLIF(SUM(conversions), 0)          AS actual_cpa,
         SUM(average_target_cpa * conversions) / NULLIF(SUM(conversions), 0) AS target_cpa_weighted
  FROM data.google_ads_daily_campaign_tcpa_metrics
  WHERE stat_date BETWEEN '2026-11-01' AND '2026-11-30'
  GROUP BY 1 ORDER BY 1;
  ```

### 变更文件清单

- 新迁移：`prisma/migrations/20261208110000_google_ads_campaign_tcpa_metrics/`
- 同步模块：`lib/server/integrations/google-ads-sync.ts`（`TCPA_COLUMNS` 列规格为唯一来源；新增 `buildTcpaQuery` / `tcpaRowToValues` / `ensureTcpaTable`，结果新增 `tcpaUpserted` 字段）
- 接口：`app/api/v1/syncs/google-ads/route.ts`（`tables` 可选值新增 `tcpa`，注释更新）
- 脚本：`scripts/sync-google-ads-data.ts`（`--tables` 说明）、`scripts/export-google-ads-sql.ts`（新增 `tcpa` 表与迁移）
- 测试：`tests/google-ads-sync.test.ts`（新增 4 例：列规格与迁移逐列一致、GAQL、行转换、无目标/缺主键剔除）
- 新接口：`app/api/v1/daily-metrics-google-tcpa-detail/route.ts`（只读直查，复用 `TCPA_COLUMNS`，无新依赖）；单测 `tests/daily-metrics-google-tcpa-detail-api.test.ts`（4 例）
- 文档：`doc/api-daily-metrics-google-public-campaigns.md`（新增 §9，接口总表扩为九个）
- **数据发布包**：`doc/google-ads-campaign-tcpa-20261001-20261207.sql.gz`（33 KB；DDL + tCPA 表 2026-10-01 ~ 2026-12-07 全量 645 行，单事务幂等 upsert；**doc/ 不入 release 包，需单独上传**）

## 2. 发版步骤

```bash
# ── 本地 Mac ──
bash scripts/pack-release.sh
# JumpServer 上传到 /home/ec2-user/：
#   dist/cause-release-<版本>.tar.gz
#   doc/google-ads-campaign-tcpa-20261001-20261207.sql.gz   ← 必须单独传（33 KB）

# ── 服务器：同 deploy.md §4.1 ──
cd /srv/cause/app
docker tag cause-app:latest cause-app:backup-$(date +%Y%m%d-%H%M)
find . -mindepth 1 -maxdepth 1 ! -name '.env' ! -name 'docker-compose.override.yml' -exec rm -rf {} +
tar -xzf ~/cause-release-<版本>.tar.gz -C /srv/cause/app
docker compose --profile app build 2>&1 | tee /tmp/cause-build.log | tail -5
docker compose --profile app run --rm app npx prisma migrate deploy
# 预期新增应用：20261208110000_google_ads_campaign_tcpa_metrics（若搜索词版本未上，还会一并应用 20261208100000）
docker compose --profile app up -d
docker compose --profile app ps
```

## 3. 线上数据就位

```bash
cd /srv/cause/app
# ① 导入数据包（DDL 幂等；数据 ON CONFLICT DO UPDATE，可重跑；自带 BEGIN/COMMIT，失败整体回滚；数秒完成）
gunzip -c ~/google-ads-campaign-tcpa-20261001-20261207.sql.gz | \
  docker compose --profile app exec -T postgres psql -U cause -d cause -v ON_ERROR_STOP=1

# ② 只补 tCPA 的昨日数据，顺带线上 ADC 活体验证 GAQL（不重拉其余表）
docker compose --profile app exec app npx tsx scripts/sync-google-ads-data.ts --days 1 --tables tcpa
# 预期：「tCPA n 行 upsert n」
```

## 4. 验收清单

```bash
# ① 行数 / 花费 / 目标值合计（与 §7 本地基准一致；先跑了 --days 1 会略多）
docker compose --profile app exec postgres psql -U cause -d cause -Atc \
  "SELECT COUNT(*), SUM(cost)::numeric(14,2), SUM(average_target_cpa_micros) FROM data.google_ads_daily_campaign_tcpa_metrics WHERE stat_date <= '2026-12-07';"
# 预期：645|1412970.72|9318992167

# ② 改目标当天为加权平均（对照变更记录）
docker compose --profile app exec postgres psql -U cause -d cause -c \
  "SELECT stat_date, campaign_name, average_target_cpa FROM data.google_ads_daily_campaign_tcpa_metrics
   WHERE campaign_name = 'XC_Search_Product' AND stat_date BETWEEN '2026-11-08' AND '2026-11-10' ORDER BY 1;"
# 预期：19.000000 / 19.337337 / 19.500000

# ③ tCPA 明细直查接口冒烟（容器内应用监听 3100）
docker compose --profile app exec app node -e '
  fetch("http://localhost:3100/api/v1/daily-metrics-google-tcpa-detail", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ campaigns: [{ externalId: "23892143177" }], from: "2026-11-08", to: "2026-11-10" }) })
    .then(async (r) => { const j = await r.json(); console.log(r.status, j.data?.rows.length, j.data?.truncated, j.data?.rows.map((x) => x.average_target_cpa).join(" / ")); });'
# 预期：200 3 false 19 / 19.337337 / 19.5
```

## 5. 每日增量（cron）

**无需改 cron**：`sync-google-ads-data.ts` / `POST /api/v1/syncs/google-ads` 默认同步全部六张表，已自动带上 tCPA 表。每天每账户的 API 请求从 8 次增至 9 次。

⚠️ API 配额（Explorer 访问级别）的注意事项同 [deploy_20261208.md](./deploy_20261208.md) §5。

## 6. 后续（未在本次范围）

- 新表尚未挂语义模型，`/ask` 暂时问不到 tCPA（机对机消费走 §1 新接口）。
- 未存「当前设置」快照（`campaign.maximize_conversions.target_cpa_micros` 等）和 ad group 级覆盖值；如要做「今天刚改的目标」实时展示，需另加快照表或实时查询。

## 7. 本地实测基线（2026-12-08）

- `tsc --noEmit` 零错误；ESLint 无告警；vitest 40 文件 **584 用例全过**（`tests/google-ads-sync.test.ts` 41 例，tCPA 明细接口 4 例）。
- 接口活体（直接调用路由，本地真实数据）：XC_Search_Product 11-08 ~ 11-10 返回 3 行，目标 19 / 19.337 / 19.5；全部 14 个 Campaign 10-01 ~ 12-07 返回 645 行，12 ms；未设目标的 XC-PMAX-Xmas 返回 0 行。
- 活体回补 2026-10-01 ~ 2026-12-07（`--tables tcpa`）：2 账户 × 68 天 = **136 分块 0 失败**，约 4 分钟；写入 **645 行 / 14 个 Campaign**，表体积 256 KB。
- 数据包在**全新空库**执行成功，再次执行行数与合计不变（幂等）。
- **对照变更记录**（`change_event`）：XC_Pmax_KV3 11-25 17→17.5（当日 17.408）、XC_Pmax_KV4 11-25 18→18.5（当日 18.39）、XC_Search_Product 11-09 19→19.5（当日 19.337），前后日均为新旧值。
- **对照日报表**：同主键 JOIN，10-01 ~ 11-30 花费逐行完全一致；12 月初的差异来自日报表最后同步于 12-04（当时 12-03/12-04 尚未结算完），转化差异来自转化回传延迟，均非本表问题。
- 10-01 ~ 12-04 日报表里出价类型为 TARGET_CPA / MAXIMIZE_CONVERSIONS 且有展示、但本表无行的有 67 个 Campaign-日（如 XC-PMAX-Xmas 全程未设目标、Demand Gen - PT SABADO 前期目标为 0），符合「只落有 tCPA 的行」的口径。

| 账户 | Campaign | 渠道 | 天数 | 目标 CPA 范围 | 花费 | 实际 CPA |
| --- | --- | --- | --- | --- | --- | --- |
| 9418580384 | XC_SearchPlaytime | SEARCH | 66 | 16 ~ 24 | 529,408.66 | 24.16 |
| 9418580384 | XC_Search_Product | SEARCH | 61 | 18 ~ 23 | 147,090.07 | 25.50 |
| 9418580384 | XC_Search_Competitor | SEARCH | 64 | 18 ~ 25 | 117,127.70 | 23.68 |
| 9418580384 | XC_Search-PTG | SEARCH | 16 | 18 ~ 26 | 70,132.80 | 27.61 |
| 9418580384 | XC_Pmax_KV4 | PMAX | 58 | 18 ~ 21 | 53,309.07 | 22.77 |
| 9418580384 | XC_Pmax_KV3 | PMAX | 60 | 17 ~ 21 | 19,337.22 | 22.71 |
| 9418580384 | XC_Pmax_KV1 | PMAX | 60 | 17 ~ 20 | 13,290.88 | 21.68 |
| 9418580384 | XC_iOS | MULTI_CHANNEL（App） | 63 | 5 | 63,532.99 | 3.01 |
| 5815843411 | PTE_FOLLOWERS_JULY_2_2026_MONICA | DEMAND_GEN | 49 | 0.3 | 172,774.13 | 0.26 |

（全部 14 个 Campaign 见验收 SQL；金额为账户币种 USD。）

## 8. 回滚

本次无破坏性变更：按 deploy.md §4.2 回滚代码即可。新表旧代码不读，可留置；如需清理：

```sql
DROP TABLE IF EXISTS data.google_ads_daily_campaign_tcpa_metrics;
-- 并从 _prisma_migrations 删除 20261208110000_google_ads_campaign_tcpa_metrics 记录，以便重新发布时再次应用
```
