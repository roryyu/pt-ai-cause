# 数据同步说明：Google Ads 与 Adjust

> 更新：2026-12-16。说明两条同步链路的实现逻辑、设计原因、数据结构和代码位置。上线步骤见各次 `doc/deploy*.md`。

## 1. 总览

| | Google Ads | Adjust |
| --- | --- | --- |
| 数据是什么 | Google 广告投放数据：花费、展示、点击、转化，细到关键词、素材、搜索词、tCPA、预算 | 全渠道归因数据：各渠道（network）的安装、注册、首充、复充、日活等 |
| 上游接口 | Google Ads API v26（GAQL 查询，`googleAds:search`） | Adjust 报告服务 API（`/csv_report`、`/events`） |
| 认证 | 服务账号 ADC：`.env` 的 `GOOGLE_APPLICATION_CREDENTIALS` | `.env` 的 `ADJUST_API_TOKEN`（Bearer） |
| 账户范围 | 数据源 config 里的经理账户，自动发现其下全部启用的客户账号 | 一个 Adjust 账号，全部 network |
| 时区 | 各客户账号自己的时区（目前都是 UTC+8） | `ADJUST_RS_UTC_OFFSET`，默认 `+08:00` |
| 落地表 | `data.google_ads_daily_*` 共 7 张 | `data.adjust_daily_metrics`、`data.adjust_daily_app_metrics` 2 张 |
| 粒度 | 日 × 客户账号 × Campaign（明细表再往下拆） | 日 × network × 国家 × 系统 × 计划 |
| 默认同步范围 | 全部 7 张表拉昨天；日报表、转化事件表重拉前七天（按账户时区） | 近 3 天（`--days 3`，覆盖 Adjust 的数据修正） |
| 核心代码 | `lib/server/integrations/google-ads-sync.ts` | `lib/server/integrations/adjust-sync.ts` |
| CLI | `scripts/sync-google-ads-data.ts` | `scripts/sync-adjust-data.ts` |
| HTTP 触发 | `POST /api/v1/syncs/google-ads` | `POST /api/v1/syncs/adjust` |

## 2. 共同的设计原则与原因

两条链路结构相同：**拉 API → 落本地 PostgreSQL（`data` schema）→ 挂载语义层**。

| 做法 | 原因 |
| --- | --- |
| **数据落本地表**，查询读本地，不实时打 API | 上游 API 慢（Adjust 单日 5 维报告约 24 秒）、有配额。报告、/ask、MCP 需要跨天、跨表 JOIN 和聚合，本地 SQL 才能做。数据本来就是 T+1，没必要实时 |
| **按天分块**：一天（一个账户）一次请求 | 多天合并请求会超时（Adjust 单日约 8.6k 行）。按天拆开后，单天失败只影响那一天，可以单独重跑 |
| **幂等 upsert**：`INSERT … ON CONFLICT (主键) DO UPDATE` | 重复跑结果一样，可以放心回补或重跑。上游会修正近几天的数据（转化回传有延迟），重拉会覆盖成最新值 |
| **单块失败不阻断整批**：重试后仍失败记入 `failedDays` 和告警，继续下一块 | 长时间回补不会因为一天出错而前功尽弃。日志会列出失败的日期，单独重跑即可 |
| **重试**：429、5xx、网络异常按指数退避，最多 3 次，遵循 `Retry-After` | 上游偶发限流和抖动 |
| **建表两条路**：Prisma 迁移建表，同步代码里还有同构的 `ensureTable`（`CREATE TABLE IF NOT EXISTS`） | 线上走迁移，表结构有记录。本地或 CLI 直接跑时不用先迁移。Google Ads 的列规格和迁移由测试逐列核对，防止两边不一致 |
| **同步后挂载语义层**（`cause.semantic_models` + `cause.metrics`） | 让 /ask 的算子和语义查询认识这些表：指标、维度、口径公式、表间关联都在语义层登记 |
| **没有常驻定时器**，由外部 cron 调 CLI 或 HTTP 接口 | 应用保持无状态，部署简单。同步耗时长，用 CLI 跑更合适 |
| 关键字段**双列**：金额同时存 `*_micros` 原值和换算后的币种单位 | micros 保精度，币种单位方便直接分析 |
| **快照字段**：Campaign 名称、状态等属性记录的是同步当时的值 | API 只返回当前属性，没有历史。真正按天的历史只在指标里（tCPA、预算例外，见下文） |

## 3. Google Ads 同步

### 3.1 流程

`runGoogleAdsSync(options)`，[lib/server/integrations/google-ads-sync.ts](../lib/server/integrations/google-ads-sync.ts)：

1. **读取数据源配置**：`cause.data_sources` 里名为 `Google Ads` 的 API 数据源。config 含：
   - `customerId`：默认查询账户，给实时查询用；
   - `loginCustomerId`：默认经理账户；
   - `loginCustomerIds`：同步的全部经理账户，目前是 `3352470562`、`8447782295`、`6788930033`、`6333038982`；
   - `directCustomerIds`：直接授权给服务账号、不在经理账户下的客户账号，目前是 `8842728584`、`6395770141`、`4174904100`、`8319458309`。

   由 `scripts/init-google-ads-source.ts` 登记，**不在 `.env`**。
2. **发现账户**：对每个经理查询 `customer_client`，留下非经理、启用、10 位 ID 的客户账号。
   - 每个客户账号经它所属的经理查询（请求头 `login-customer-id`）。同一客户在多个经理下时，取第一个经理。
   - 某个经理枚举失败只记告警，不影响其他经理。
   - 经理下新增的客户账号，下次同步自动纳入，**不用改配置**。
   - 直接授权的客户账号逐个读取，查询时不带 `login-customer-id`。这类账号**不会自动发现**，新增时要改配置。某个读取失败只记告警。
   - 目前 9 个客户账号，与项目的对应关系在 [google-ads-projects.ts](../lib/server/integrations/google-ads-projects.ts)：

     | 项目 | 客户账号 | 名称 | 来源 | 注册动作 | 首充动作 |
     | --- | --- | --- | --- | --- | --- |
     | PT Gaming | `9418580384` | playtime-brand-001 | 经理 `3352470562` | `Register-s2s` | `Firstdeposit-s2s` |
     | PT Gaming | `5815843411` | playtime-Entertainment-001 | 经理 `3352470562` | 同上 | 同上 |
     | PT Gaming | `2496010497` | PT Gaming | 经理 `8447782295` | 同上 | 同上 |
     | Nustar | `3858134141` | Nustar | 经理 `6333038982` | `Regist` | `Firstdeposit` |
     | Okada | `4174904100` | Okada Play | 直接授权 | `API_Register` | `API_FirstDeposit` |
     | FBM | `6395770141` | FBM Play | 直接授权 | `Register-s2s` | `FirstDeposit` |
     | Hann | `8842728584` | Hann Online | 直接授权 | `Register-s2s` | `FirstDeposit` |
     | NWR | `8319458309` | NWR Play | 直接授权 | `API_Register` | `API_FirstDeposit` |
     | 不归项目 | `4163155701` | okplay-001 | 经理 `6788930033` | — | — |

   - **直接写 SQL 查这些表时，要按 `customer_id` 限定项目**，否则是全部项目的合计。
3. **建表**（幂等）：7 张表都执行 `ensure*Table`。
4. **按账户 × 天拉取并落库**：日期按各账户时区计算。每个账户每天依次处理：
   1. 日报
   2. 转化事件
   3. 关键词
   4. 素材（3 个来源）
   5. 搜索词（2 个来源）
   6. tCPA
   7. 预算（每个账户先拉一次近 30 天的预算变更记录）

   每张表一条或几条 GAQL，自动翻页（每页固定 10000 行），批内先查主键是否重复（`assertUniqueKeys`），再批量 upsert（每批 200 行）。
5. **挂载语义层**：`mountGoogleAdsSemanticLayer`，[google-ads-semantic.ts](../lib/server/integrations/google-ads-semantic.ts)，7 个语义模型加口径指标定义。
6. **验证**：打印库内汇总（天数、行数、Campaign 数、花费、转化）和本次各表 upsert 行数。

参数（CLI 与 HTTP 相同）：

| 参数 | 说明 |
| --- | --- |
| 不带日期参数 | **每日同步**，cron 用的就是这个。全部表拉昨天，日报表和转化事件表重拉前七天，见下文 |
| `--days N` | 近 N 天，对所选的全部表生效。`--days 1` 只拉昨天，不重拉前七天 |
| `--from / --to` | 绝对日期区间（含两端），单次最多 400 天 |
| `--tables` | 只同步部分表：`daily,event,keyword,asset,searchkey,tcpa,budget`，回补单表时省 API 配额 |
| `--accounts` | 只同步指定客户账号，新账号回补历史时用 |

**每日同步为什么重拉前七天**：Google 会在之后几天补回转化、修正花费。只在次日早上拉一次，数字会停在当时的旧值，单日转化可能少两三成。

- 只重拉 `google_ads_daily_metrics` 和 `google_ads_daily_event_metrics`，其余五张表仍只拉昨天，节省配额。
- 前七天指昨天和它之前的六天，按各账户时区计算。规则在 `buildSyncPasses`，天数和表是常量 `REFRESH_DAYS`、`REFRESH_TABLES`。
- 分两轮：先拉完所有账户的昨天，再重拉更早的六天。配额不足或中断时，优先保证昨天的数据完整。
- 这两张表每次拉取后，会删掉该账户该日不在 Google 返回结果里的旧行，避免多算。Google 返回空或请求失败时不删。
- 请求数：每个账户每天多 12 次，9 个账户约多 108 次，合计约 220 次。
- 超过七天才回传的转化不会自动更新，需要时用 `--from / --to --tables daily,event` 重拉。

### 3.2 各表的来源与设计原因

| 表 | 粒度（主键） | 上游 | 为什么这样设计 |
| --- | --- | --- | --- |
| `google_ads_daily_metrics` 日报 | 日、客户、Campaign | `FROM campaign`，约 50 个字段 | 主表，其他表都可按 `stat_date + customer_id + campaign_id` 关联。字段尽量全量保留：花费、两种转化口径、互动、视频、可见性、无效点击、展示份额 |
| `google_ads_daily_event_metrics` 转化事件 | 日、客户、Campaign、`action` | `FROM campaign` 按 `segments.conversion_action` 分段 | 按转化动作拆分，例如注册、首充。**不枚举固定动作**：上游新增动作会自动入表。`action_aliasname` 是转化类别的中文别称 |
| `google_ads_daily_keyword_metrics` 关键词 | 日、客户、Campaign、广告组、`criterion_id` | `keyword_view` | 质量得分、出价、搜索份额。只存当天有展示的关键词 |
| `google_ads_daily_asset_metrics` 素材 | 日、客户、Campaign、`source`、广告组、资产组、广告、素材、位置（9 维） | 3 个来源合一张表，`source` 区分 | `AD_ASSET` 来自 `ad_group_ad_asset_view`（搜索文案、Demand Gen、App、展示广告）；`ASSET_GROUP` 来自 `asset_group_asset`（PMax，没有广告组）；`VIDEO` 来自 `video`，只查 VIDEO 广告系列，因为它也会返回 Demand Gen，与 AD_ASSET 重复 |
| `google_ads_daily_searchkey_metrics` 搜索词 | 日、客户、Campaign、`source`、广告组、`criterion_id`、搜索词、匹配方式、匹配来源（9 维） | 2 个来源 | `KEYWORD` 来自 `search_term_view`：搜索词 × 触发关键词，`criterion_id` 可关联关键词表。`PMAX` 来自 `campaign_search_term_view`：只到 Campaign 级，只查 PMax，因为它也会返回搜索广告系列。**最大的表（本地约 215 万行）**，查询必须限定日期并聚合 |
| `google_ads_daily_campaign_tcpa_metrics` tCPA | 日、客户、Campaign | `FROM campaign` 的 `metrics.average_target_cpa_micros > 0` | 历史目标 CPA 唯一可靠来源是这个按天指标（当天改过目标时为流量加权平均），能回溯一年多。`campaign.target_cpa` 只是当前值，变更记录又只有 30 天，都不能用于历史。只存当天设有目标 CPA 的行 |
| `google_ads_daily_campaign_budget_metrics` 预算 | 日、客户、Campaign | `FROM campaign` 的 `campaign_budget.*`，加 `change_event` | 见 3.3 |

### 3.3 预算表：从变更记录还原历史预算

**问题**：API 的 `campaign_budget.amount_micros` 只有**当前值**。按过去日期查询，返回的也是今天的预算。

**做法**：每个账户每次同步，先拉近 30 天的预算变更记录：

```
FROM change_event
WHERE change_resource_type = 'CAMPAIGN_BUDGET'
  AND change_date_time 在近 30 天内
LIMIT 10000
```

然后从当前值往回撤销该日之后的变更：

- 某天 D 的预算 = D 之后第一次变更的「变更前金额」；D 之后没有变更，就是当前值。
- 一天内多次调整，取当天结束时的值。`budget_change_count` 记当天调整次数。

| `budget_amount_source` | 含义 |
| --- | --- |
| `change_history` | 近 30 天内，精确值。每日同步写入的都是这一类 |
| `estimated` | 早于 30 天（Google 只保留 30 天变更记录），或 30 天内新建的预算在新建之前的日期，或变更记录拉取失败。可能不准 |

纯函数 `parseBudgetChanges`、`budgetOnDate`、`budgetRowToValues` 有单测。已用 XC-PMAX-Xmas 的 10 次真实变更核对，结果一致。

注意：

- `budget_utilization` = 当天花费 / 当天预算，只算 DAILY 预算，可超过 1（Google 允许单日最多花到预算的 2 倍）。
- 共享预算由多个 Campaign 共用，汇总时按 `budget_id` 去重。
- 日报表的 `budget_amount` 只是同步当时的快照，查历史预算以预算表为准。

### 3.4 口径约定

- 金额是**账户币种**，见 `currency_code`。目前 3 个账户都是 USD；不同币种不能相加。
- `ctr`、`*_share`、`*_rate`、`*_percentage` 是 0～1 的比例。跨行汇总要用基础列重算，例如 CTR = SUM(clicks) / SUM(impressions)，不能平均每天的比率。
- `conversions` 可以带小数（归因信用分配），并且会延迟回传。
- Google 不返回没有指标的日子，所以没有行就是当天没投放，同步不会补零行。

## 4. Adjust 同步

### 4.1 流程

`runAdjustSync(options)`，[lib/server/integrations/adjust-sync.ts](../lib/server/integrations/adjust-sync.ts)：

每次都同步三个账户、六个项目（见 4.4），最多 4 个请求并行。

1. **校验事件 slug**：逐账户请求 `/events`，确认 `register`、`firstdeposit`、`recalldeposit`、`firstbet` 和首充且投注（各账户 id 不同，见 4.4）五个自定义事件还在（PhilWeb 另查 `注册`、`首充`）。
   - 报告里的指标名是「事件 id + `_events`」。如果上游把事件改了名，对应指标会变成 0，所以这里先发告警。
   - 校验失败不阻断同步。
2. **建表**：`ensureTable`。`--reset` 会先 DROP 再重建，用于主键变更或全量重新同步。
   - 兼容旧表：旧列名 `downloads` 会自动改名为 `reinstalls`。
3. **按账户、按天拉 `/csv_report`**：5 个维度 `day, network, country_code, os_name, campaign_network`，19 个可加指标，`attribution_source=first`，`sort=-installs`。PhilWeb 账户另加 `app` 维度，用来区分项目，落库前按项目汇总。
   - 单次请求超时 90 秒；429、5xx 和网络异常会退避重试。
   - 返回 204 表示那天没有数据，跳过。
   - CSV 解析用 `connectors/csv.ts`，会去掉 BOM 并推断数值；`day`、`network`、`country_code` 为空的行会被剔除。
   - 按「项目 × 日」整体替换：同一事务内先删后插，每批 400 行。只覆盖写会残留上游修正后已消失的行。请求失败或没有数据时不删除旧数据。
   - 随后另拉一份 `day, app, network`（安装、注册、首存、首投，每次请求最多 30 天），写入 `data.adjust_daily_app_metrics`，供投放日报与「pt options」文字日报按包名归类；失败只告警，不影响主表。
4. **挂载语义模型**：「Adjust 投放日指标」（`semantic_model_adjust_daily`，19 指标、6 维，含 `project`），先删后插。不按 `project` 筛选时是六个项目的合计。
   - 关联已登记的 API 数据源「Adjust 报告服务」，用于血缘追溯。
5. **登记口径指标**：写入 `cause.metrics`，包括基础指标和派生率目录（FD 转化率、CTR、eCPI 等，公式仅作口径说明）。
6. **验证**：打印库内天数、行数、总安装、总首充、总花费。

参数：`--days N`（默认 3）、`--from / --to`、`--reset`、`--app-only`（只同步 `data.adjust_daily_app_metrics`）。HTTP 接口 `POST /api/v1/syncs/adjust` 参数相同（`appOnly`）。

### 4.2 设计原因

| 做法 | 原因 |
| --- | --- |
| **同步全部 network**，不按计划名过滤 | Adjust 是全渠道归因平台，厂商商店、程序化、自然量、web 等都要落库。2026-12-14 起取消了按 `decision.campaigns` 过滤的白名单；之前只同步了 Google 相关渠道，导致报告数据不连续 |
| 5 维粒度：日 × network × 国家 × 系统 × 计划 | 能按渠道、国家、系统、计划下钻。这已经是单日请求能稳定返回的最大粒度（约 8.6k 行、24 秒） |
| 首次归因 `attribution_source=first` | 与 Adjust 管理端报表一致，便于直接核对。上游缺省是动态归因（dynamic），会把再归因用户的注册、首充等算到再归因来源；安装数两种口径相同。2026-12-24 起统一改为首次归因 |
| 默认回补 3 天 | Adjust 是 T+1，并且会修正最近几天的数据，每次重拉 3 天来覆盖 |
| 相对日期 `-Nd:-Nd` 由上游按 `utc_offset` 解释 | 避免本地时区换算出错。`--from/--to` 用绝对日期，用于补历史中段 |
| 本地列名对齐上游：`reinstalls`，不用 `downloads` | 上游没有 `downloads` 指标（请求会返回 400）。「重新下载安装」就是 `reinstalls`，与首次归因安装 `installs` 是不同口径 |
| 没有收入、ROAS、eCPI 原始列 | 这些指标需要额外权限，本账号拿不到 |
| `network_cost` 恒为 0 但保留 | 该账号没对接渠道成本 API。保留这一列是为了对齐官方的三种花费口径，接入后自动有数 |
| 主表由 `ensureTable` 建，迁移只负责加 `project` 列 | 历史原因：主表比迁移体系更早。改列时须同步修改 `ensureTable` 与迁移 |

### 4.3 口径约定

- `cost` 是广告总花费（点击、展示、安装、事件费用合计），单位美元。Adjust 日报（PDF）**不展示花费**。
- `daus` 跨天相加得到的是「人日」，要算平均日活需除以天数。
- `os_name`、`campaign_network` 可能是空串，例如自然量没有计划名。
- Google 渠道的数据同时出现在 Adjust（network 名带 Google 字样）和 Google Ads 表里。为避免重复计算，Adjust 日报排除 Google 的 network，按其他渠道汇总。

### 4.4 账户与项目

定义在 [adjust-projects.ts](../lib/server/integrations/adjust-projects.ts)。同一个 `ADJUST_API_TOKEN` 可访问三个账户，请求头 `X-Account-ID` 指定账户，不带时只返回 PlayMate。

| 账户 | `project` | 区分方式 |
| --- | --- | --- |
| PlayMate（31801） | `PT Gaming` | 整个账户 |
| Premier Online（36048） | `Nustar` | 整个账户 |
| PhilWeb（37300） | `Okada` / `FBM` / `Hann` / `NWR` | 应用名前缀 `ok-` / `fbmplay` / `hannonline-` / `NWR-` |

- **查询时必须带 `project` 条件**，否则是六个项目的合计；不同项目有同名的 network 和应用（如 `Organic`、`Googleplay`）。
- Hann 的事件用中文命名（`注册`、`首充`），同步时对应到 `register_cnt`、`first_deposit_cnt`。
- 首充且投注事件的 id，PlayMate 是 `firstdepositbet`，另两个账户是带空格的 `firstdeposit bet`。请求账户内不存在的事件会使整个请求返回 400，所以指标名按账户分别取（`accountSlugs`）。
- `first_bet_cnt` 是事件数，Okada、FBM、NWR 多于注册数（2026-12 实测），原因待埋点方确认，不能当作新增用户数。Hann 没有 FirstBet 数据；FBM、Hann 没有首充且投注数据。
- 接入时 Okada、FBM、Hann 没有复充事件数据，`recall_deposit_cnt` 为 0。
- PhilWeb 新建应用的前缀对不上时，数据不落库并告警，在 `adjust-projects.ts` 补上前缀后重跑。
- `/api/v1/daily-metrics` 只取 `PT Gaming`，投放日报按项目各出一份。

## 5. 数据结构

所有表都在 `data` schema 下，每张表末尾都有 `synced_at`（最后同步时间）。下面「主键」指 ON CONFLICT 的目标列。行数和日期范围是 2026-12-16 本地库的数据。

### 5.1 Google Ads

**`data.google_ads_daily_metrics`**：日报，50 列，本地 1,609 行
- 主键：`stat_date, customer_id, campaign_id`
- 迁移：`20261201105000_google_ads_daily_metrics`
- 列分组：
  - 账户和 Campaign 属性：`customer_name, currency_code, time_zone, campaign_name, campaign_status, advertising_channel_type, advertising_channel_sub_type, bidding_strategy_type, campaign_start_date_time, campaign_end_date_time`
  - 预算快照：`budget_amount_micros, budget_amount`
  - 基础指标：`impressions, clicks, cost_micros, cost, ctr, average_cpc, average_cpm, interactions, interaction_rate, engagements`
  - 转化：`conversions, conversions_value, all_conversions, all_conversions_value, cross_device_conversions, view_through_conversions, cost_per_conversion, cost_per_all_conversions, value_per_conversion, value_per_all_conversions`
  - 视频和无效点击：`video_trueview_views, invalid_clicks, invalid_click_rate`
  - 可见性：`active_view_impressions, active_view_measurable_impressions, active_view_measurability`
  - 份额：`absolute_top_impression_percentage, top_impression_percentage, search_impression_share, search_budget_lost_impression_share, search_rank_lost_impression_share, search_click_share, content_impression_share, content_budget_lost_impression_share, content_rank_lost_impression_share`

**`data.google_ads_daily_event_metrics`**：转化事件，本地 8,141 行
- 主键：`stat_date, customer_id, campaign_id, action`
- 迁移：`20261204100000_google_ads_daily_event_metrics`
- 列：`campaign_name, action_name, action_aliasname, conversions, all_conversions`

**`data.google_ads_daily_keyword_metrics`**：关键词，本地 30,042 行
- 主键：`stat_date, customer_id, campaign_id, ad_group_id, criterion_id`
- 迁移：`20261205100000_google_ads_keyword_asset_metrics`
- 列：
  - 属性：`currency_code, campaign_name, advertising_channel_type, ad_group_name, ad_group_status, keyword_text, match_type, criterion_status`
  - 质量得分：`quality_score, creative_quality_score, post_click_quality_score, search_predicted_ctr, historical_quality_score`（0 表示无值）
  - 出价：`effective_cpc_bid`
  - 指标：`impressions, clicks, cost_micros, cost, ctr, average_cpc, interactions, conversions, conversions_value, all_conversions, all_conversions_value, view_through_conversions, cost_per_conversion`
  - 份额：`search_impression_share, search_rank_lost_impression_share, absolute_top_impression_percentage, top_impression_percentage`

**`data.google_ads_daily_asset_metrics`**：素材，本地 118,330 行
- 主键：`stat_date, customer_id, campaign_id, source, ad_group_id, asset_group_id, ad_id, asset_id, field_type`
- 迁移：同上
- 列：
  - 属性：`currency_code, campaign_name, advertising_channel_type, ad_group_name, asset_group_name, ad_type, ad_name`
  - 素材内容：`asset_type, asset_name, asset_text, image_url, image_width, image_height, youtube_video_id, youtube_video_title, video_duration_millis, asset_source, pinned_field`
  - 素材表现：`performance_label, primary_status`
  - 指标：`impressions, clicks, cost_micros, cost, ctr, interactions, engagements, conversions, conversions_value, all_conversions, all_conversions_value, view_through_conversions, video_trueview_views`
  - 视频完播率：`video_quartile_p25_rate` 到 `video_quartile_p100_rate`

**`data.google_ads_daily_searchkey_metrics`**：搜索词，本地约 2,148,612 行
- 主键：`stat_date, customer_id, campaign_id, source, ad_group_id, criterion_id, search_term, search_term_match_type, search_term_match_source`
- 迁移：`20261208100000_google_ads_searchkey_metrics`
- 列：
  - 属性：`currency_code, campaign_name, advertising_channel_type, ad_group_name, keyword_text, keyword_match_type, search_term_status`
  - 指标：`impressions, clicks, cost_micros, cost, ctr, average_cpc, interactions, conversions, conversions_value, all_conversions, all_conversions_value, view_through_conversions`

**`data.google_ads_daily_campaign_tcpa_metrics`**：tCPA，本地 1,054 行
- 主键：`stat_date, customer_id, campaign_id`
- 迁移：`20261208110000_google_ads_campaign_tcpa_metrics`
- 列：
  - 属性：`currency_code, campaign_name, campaign_status, advertising_channel_type, bidding_strategy_type`
  - 目标 CPA：`average_target_cpa_micros, average_target_cpa`
  - 指标：`impressions, clicks, cost_micros, cost, conversions, conversions_value, all_conversions, cost_per_conversion`

**`data.google_ads_daily_campaign_budget_metrics`**：预算，本地 1,605 行
- 主键：`stat_date, customer_id, campaign_id`
- 迁移：`20261216100000_google_ads_campaign_budget_metrics`
- 列：
  - 属性：`currency_code, campaign_name, campaign_status, advertising_channel_type, bidding_strategy_type`
  - 预算属性：`budget_id, budget_name, budget_status, budget_period, budget_type, budget_delivery_method, budget_explicitly_shared, budget_reference_count`
  - 当天预算：`budget_amount_micros, budget_amount, budget_amount_source, budget_change_count`
  - 其他预算：`total_budget_amount(_micros)`（自定义周期总预算）、`recommended_budget_amount(_micros)`（Google 推荐预算）
  - 指标：`impressions, clicks, cost_micros, cost, conversions, budget_utilization`
  - 因预算错失的份额：`search_budget_lost_impression_share, search_budget_lost_top_impression_share, content_budget_lost_impression_share`

表间关系：6 张明细表都可以按 `stat_date + customer_id + campaign_id` 关联日报表。搜索词表 `source = 'KEYWORD'` 的行，还可以按 `ad_group_id + criterion_id` 关联关键词表。

### 5.2 Adjust

**`data.adjust_daily_metrics`**：本地 675,468 行，2026-10-01 至 2026-12-13，264 个 network
- 主键：`project, stat_date, network, country_code, os_name, campaign_network`
- 索引：`idx_adm_date`、`idx_adm_network`
- 由 `ensureTable` 建表；`project` 列由迁移 `20261224100000_adjust_tables_project` 加入，`first_bet_cnt`、`first_deposit_bet_cnt` 由 `20261224120000_adjust_first_bet` 加入

| 列 | 上游 slug | 类型 | 含义 |
| --- | --- | --- | --- |
| `project` | — | TEXT | 项目，见 4.4 |
| `stat_date` | `day` | DATE | 统计日（UTC+8） |
| `network` | `network` | TEXT | 渠道 |
| `country_code` | `country_code` | TEXT | 小写 ISO 国家码 |
| `os_name` | `os_name` | TEXT | 操作系统，未知为空串 |
| `campaign_network` | `campaign_network` | TEXT | 渠道内的计划名，没有计划时为空串 |
| `impressions` / `clicks` | 同名 | BIGINT | 展示 / 点击（部分渠道不回传） |
| `installs` | `installs` | BIGINT | 首次归因安装 |
| `reinstalls` | `reinstalls` | BIGINT | 重新下载安装 |
| `sessions` / `base_sessions` | 同名 | BIGINT | 会话 / 基础会话（不含安装和再归因会话） |
| `organic_installs` / `non_organic_installs` | 同名 | BIGINT | 自然安装 / 付费安装 |
| `reattributions` | 同名 | BIGINT | 再归因次数 |
| `register_cnt` | `register_events` | BIGINT | 注册 |
| `first_deposit_cnt` | `firstdeposit_events` | BIGINT | 首充（FD） |
| `recall_deposit_cnt` | `recalldeposit_events` | BIGINT | 复充（RD） |
| `first_bet_cnt` | `firstbet_events` | BIGINT | 首次投注（FirstBet），口径注意见 4.4 |
| `first_deposit_bet_cnt` | `firstdepositbet_events` / `firstdeposit bet_events` | BIGINT | 首充且投注 |
| `daus` | `daus` | BIGINT | 日活 |
| `rejected_installs` | 同名 | BIGINT | 反欺诈拒绝的安装 |
| `cost` / `adjust_cost` / `network_cost` | 同名 | NUMERIC(18,4) | 总花费 / Adjust 归因花费 / 渠道上报花费（恒为 0） |

## 6. 谁在用这些表

| 使用方 | Google Ads | Adjust |
| --- | --- | --- |
| 语义层（`cause.semantic_models`、`cause.metrics`） | 7 个模型，[google-ads-semantic.ts](../lib/server/integrations/google-ads-semantic.ts) | 1 个模型，在 `adjust-sync.ts` 第 4、5 步 |
| /ask 本地 SQL 白名单 | `GOOGLE_ADS_LOCAL_TABLES`，[data-operators.ts](../lib/server/operators/data-operators.ts)。总开关 `ASK_LOCAL_SQL_ENABLED` 关闭时，这些表仍可查 | Adjust API 源的查询缓存与分解落库受 `ADJUST_QUERY_CACHE_ENABLED` 控制（默认关闭）；定时同步本身不受它影响。`/ask` 不查任何 Adjust 数据：`adjust_daily_*` 表与 `cause.api_query_cache` 一律拦截（`agent-api/service.ts`），与总开关无关 |
| /ask 提示词与工具说明 | [prompts.ts](../lib/server/agents/prompts.ts) `GOOGLE_ADS_LOCAL_GUIDE`、[tools.ts](../lib/server/agents/tools.ts) | 同上两个文件 |
| MCP 明细直查 | `googleAdsDetail`（[google-ads-detail.ts](../lib/server/integrations/google-ads-detail.ts)、[google-ads-detail-scope.ts](../lib/server/integrations/google-ads-detail-scope.ts)、[mcp/protocol.ts](../mcp/protocol.ts)） | — |
| 直查 API | `app/api/v1/daily-metrics-google*`（日报、明细、关键词、素材、搜索词、tCPA、转化说明） | `app/api/v1/daily-metrics` |
| 每日报告（PDF + Lark） | [google-ads-daily-report.ts](../lib/server/reports/google-ads-daily-report.ts) | [adjust-daily-report.ts](../lib/server/reports/adjust-daily-report.ts)（排除 Google network，不展示花费） |
| 导出 SQL 包 | [scripts/export-google-ads-sql.ts](../scripts/export-google-ads-sql.ts) | — |

## 7. 代码位置

| 用途 | Google Ads | Adjust |
| --- | --- | --- |
| 同步核心 | [lib/server/integrations/google-ads-sync.ts](../lib/server/integrations/google-ads-sync.ts) | [lib/server/integrations/adjust-sync.ts](../lib/server/integrations/adjust-sync.ts) |
| CLI | [scripts/sync-google-ads-data.ts](../scripts/sync-google-ads-data.ts) | [scripts/sync-adjust-data.ts](../scripts/sync-adjust-data.ts) |
| HTTP 触发 | [app/api/v1/syncs/google-ads/route.ts](../app/api/v1/syncs/google-ads/route.ts) | [app/api/v1/syncs/adjust/route.ts](../app/api/v1/syncs/adjust/route.ts) |
| 数据源登记（一次性） | [scripts/init-google-ads-source.ts](../scripts/init-google-ads-source.ts)（`--customer-id`、`--login-customer-id` 逗号列表） | [scripts/init-adjust-source.ts](../scripts/init-adjust-source.ts) |
| 连接器 / 配置 | [lib/server/connectors/google-ads.ts](../lib/server/connectors/google-ads.ts)（`googleAdsManagerIds`） | [lib/server/connectors/csv.ts](../lib/server/connectors/csv.ts)、`api-cache.ts` |
| 语义层 | [google-ads-semantic.ts](../lib/server/integrations/google-ads-semantic.ts)、[scripts/init-google-ads-semantic.ts](../scripts/init-google-ads-semantic.ts)（只刷新语义层，不调 API） | 在 `adjust-sync.ts` 内 |
| 建表迁移 | `prisma/migrations/2026120*_google_ads_*`、`20261216100000_google_ads_campaign_budget_metrics` | 无（`ensureTable`） |
| 测试 | `tests/google-ads-sync.test.ts`（列规格与迁移逐列核对、GAQL、行转换、多经理、预算还原）、`tests/google-ads-semantic.test.ts`、`tests/google-ads-detail.test.ts` | `tests/adjust-sync.test.ts`、`tests/adjust-reporting-api.test.ts`、`tests/ask-adjust-exclusion.test.ts` |

## 8. 常用命令

```bash
# Google Ads：每日同步（默认：全部表昨天，日报与事件表前七天）/ 近 3 天 / 指定区间 / 只补某张表 / 只补某个账号
npx tsx scripts/sync-google-ads-data.ts
npx tsx scripts/sync-google-ads-data.ts --days 3
npx tsx scripts/sync-google-ads-data.ts --from 2026-12-12 --to 2026-12-15
npx tsx scripts/sync-google-ads-data.ts --from 2026-10-01 --to 2026-12-15 --tables budget
npx tsx scripts/sync-google-ads-data.ts --from 2026-10-01 --to 2026-12-14 --accounts 2496010497

# Adjust：近 3 天（默认）/ 指定区间 / 清空重建
npx tsx scripts/sync-adjust-data.ts
npx tsx scripts/sync-adjust-data.ts --from 2026-12-01 --to 2026-12-15
npx tsx scripts/sync-adjust-data.ts --from 2026-10-01 --to 2026-12-15 --reset
```

线上在容器里跑：`docker compose --profile app exec -T app npx tsx scripts/…`。长时间回补用 `nohup … > /srv/cause/logs/xxx.log 2>&1 &`。

日志里的「失败 N 块」或「失败 N 天」不为 0 时，把 `--from/--to` 改成失败的那一天单独重跑。

耗时参考（本地实测）：

| 任务 | 耗时 |
| --- | --- |
| Google Ads 全表，3 个账户 × 4 天 | 约 2 分钟 |
| PT Gaming 单账户全表 75 天 | 约 20 分钟，搜索词占大头 |
| 预算表单表，3 个账户 × 76 天 | 约 4 分钟 |
| Adjust 单日 | 约 24 秒 |
