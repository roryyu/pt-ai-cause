# 接口文档：Google Ads 日指标直查 & Public Campaign 读写

覆盖五个机对机（无鉴权）接口：

| # | 服务 | 方法与路径 | 用途 |
| --- | --- | --- | --- |
| 1 | pt-ai-cause | `POST /api/v1/daily-metrics-google` | Google Ads 投放日指标直查（纯 Google 数据，不拼 Adjust，按日聚合） |
| 2 | pt-ai-cause | `POST /api/v1/daily-metrics-google-detail` | Google Ads 投放日指标**明细**直查（从开始日期起逐日逐账户逐计划，不聚合） |
| 3 | pt-ai-decision | `GET /api/v1/public/campaigns` | 全量全字段 Campaign 导出 + 各自最新快照预算 |
| 4 | pt-ai-decision | `POST /api/v1/public/campaigns/:id` | 按 id 保存转化率目标 goal / 告警区域 gap |
| 5 | pt-ai-cause | `POST /api/v1/daily-metrics-google-info` | 按 campaign_id 查询 conversions 对应指标及中文名称 |

> ⚠️ 五个接口均**不做会话鉴权**。decision 的两个 public 接口刻意不按工作区过滤，跨租户暴露/可写 `decision.campaigns`，仅用于受信任的外部集成；如需收敛，请在部署层（网关 / IP 白名单）限制访问。

## 通用响应信封

两个服务共用同一套 `ok` / `handleApiError` 信封（`lib/server/api-runtime.ts`）。

成功（HTTP 200）：

```json
{ "ok": true, "data": <各接口的 data> }
```

失败（HTTP 4xx / 5xx）：

```json
{
  "ok": false,
  "error": {
    "code": "INVALID_REQUEST",
    "message": "请求参数校验失败",
    "retryable": false,
    "details": [ /* zod issues 或业务详情，可能省略 */ ]
  }
}
```

通用错误码：

| HTTP | code | 触发条件 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | 请求体 JSON 解析失败，或 zod 入参校验失败（`details` 为 zod issues 数组） |
| 500 | `INTERNAL_ERROR` | 未处理的服务端异常（隐藏内部细节） |

---

## 1. POST /api/v1/daily-metrics-google（pt-ai-cause）

源码：`pt-ai-cause/app/api/v1/daily-metrics-google/route.ts`

先 SQL 聚合 `data.google_ads_daily_metrics`（秒级），返回语义模型「Google Ads 投放日指标」的全部 **35 个指标**（唯一来源 `GOOGLE_ADS_METRICS`，与 `/ask` 语义层同口径）；再查事件表 `data.google_ads_daily_event_metrics` 按同键聚合拼接**动态事件列**（key 为 `action_name(action_aliasname)`，值为 `SUM(all_conversions)`，见下方「动态事件列」）。

聚合口径：
- 按 `campaign_network × stat_date` 分组（跨客户账户同计划求 SUM/AVG）；
- 计数/金额类指标 **SUM**；率值/单价/预算类指标 **AVG**（行均值近似）。需要精确率值时用返回的基列自行相除，如 `ctr = clicks / impressions`；
- 窗口上限 **366 天**，返回行数上限 **20000**（超限静默截断，按 statDate、campaignNetwork 升序）。

### 请求体（application/json）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `campaigns` | array | 是 | 1–50 个元素；每个元素 `name` 与 `externalId` 至少提供一个 |
| `campaigns[].name` | string | 否* | 非空；按计划名精确匹配 `campaign_name` |
| `campaigns[].externalId` | string | 否* | 非空；按 Google Campaign ID 精确匹配 `campaign_id` |
| `from` | string | 是 | `YYYY-MM-DD`，且不晚于 `to` |
| `to` | string | 是 | `YYYY-MM-DD`，`to - from ≤ 366` 天 |

\* 单个 campaign 元素内 `name` / `externalId` 二选一（可都传）。

示例（实测入参，2026-12-04 本地验证通过）：

```json
{
  "campaigns": [
    { "name": "XC_iOS", "externalId": "22485333261" }
  ],
  "from": "2026-11-04",
  "to": "2026-11-05"
}
```

### 成功响应 `data`

真实完整响应行（XC_iOS，2026-11-04；statDate/campaignNetwork + 35 指标 + 该日全部 9 个事件键，无省略）：

```json
{
  "rows": [
    {
      "statDate": "2026-11-04",
      "campaignNetwork": "XC_iOS",
      "impressions": 36195,
      "clicks": 2160,
      "cost": 766.563261,
      "conversions": 160,
      "conversions_value": 0,
      "all_conversions": 503,
      "all_conversions_value": 343,
      "cross_device_conversions": 0,
      "view_through_conversions": 0,
      "interactions": 11811,
      "engagements": 9680,
      "video_trueview_views": 9390,
      "invalid_clicks": 295,
      "active_view_impressions": 12378,
      "ctr": 0.05967675,
      "average_cpc": 0.35489,
      "average_cpm": 21.178706,
      "budget_amount": 1000,
      "interaction_rate": 0.32631579,
      "cost_per_conversion": 4.79102,
      "cost_per_all_conversions": 1.523983,
      "value_per_conversion": 0,
      "value_per_all_conversions": 0.681909,
      "invalid_click_rate": 0.12016293,
      "active_view_measurable_impressions": 17095,
      "active_view_measurability": 0.4723028,
      "absolute_top_impression_percentage": 0.32557454,
      "top_impression_percentage": 0.73325476,
      "search_impression_share": 0,
      "search_budget_lost_impression_share": 0,
      "search_rank_lost_impression_share": 0,
      "search_click_share": 0.15486274,
      "content_impression_share": 0.0999,
      "content_budget_lost_impression_share": 0.00002012,
      "content_rank_lost_impression_share": 0.9001,
      "PlayTime-All Your Gaming Needs (iOS) event_firstdepositbet(其他)": 36,
      "PlayTime-All Your Gaming Needs (iOS) first_open(下载)": 160,
      "PlayTime-All Your Gaming Needs (iOS) session_start(其他)": 41,
      "YouTube follow-on views(YouTube 后续观看)": 1,
      "com.playmate.playtime (iOS) event_firstbet(加入购物车)": 52,
      "com.playmate.playtime (iOS) event_register(注册)": 57,
      "iOS ecommerce_purchase <> FirstDeposit(购买)": 55,
      "iOS sign_up <>Register(注册)": 48,
      "iOS subscribe <> Recall deposit(付费订阅)": 53
    }
  ],
  "window": { "from": "2026-11-04", "to": "2026-11-05" }
}
```

行结构：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `statDate` | string | 统计日期 `YYYY-MM-DD`（按各账户时区） |
| `campaignNetwork` | string | 计划名命中入参 `name` 时回**计划名**，否则回 **campaign_id**（decision 侧按名/外部键匹配） |
| 其余 35 列 | number \| null | 指标列名 snake_case 与表列一致；无值为 `null` |
| 动态事件列 | number \| null | key 为 `action_name(action_aliasname)`（如 `Firstdeposit-s2s(购买)`），值为该键下 `SUM(all_conversions)`；仅有事件的行才出现对应键 |

### 35 个指标列

| 列名 | 中文名 | 聚合 | 单位 | 说明 |
| --- | --- | --- | --- | --- |
| `impressions` | 展示量 | SUM | 次 | 广告展示数 |
| `clicks` | 点击量 | SUM | 次 | 广告点击数 |
| `cost` | 广告花费 | SUM | 账户币种 | cost_micros ÷ 1e6 |
| `conversions` | 转化数 | SUM | 次 | 计入「转化」列的转化数（可含小数归因信用，回传有延迟） |
| `conversions_value` | 转化价值 | SUM | 账户币种 | 计入「转化」列的转化价值 |
| `all_conversions` | 全部转化数 | SUM | 次 | 全部转化（含未计入「转化」列的动作） |
| `all_conversions_value` | 全部转化价值 | SUM | 账户币种 | 全部转化价值 |
| `cross_device_conversions` | 跨设备转化 | SUM | 次 | 跨设备归因转化数 |
| `view_through_conversions` | 浏览转化 | SUM | 次 | 浏览归因转化数 |
| `interactions` | 互动数 | SUM | 次 | 主要用户互动数（点击/视频互动等） |
| `engagements` | 互动量（Engagements） | SUM | 次 | 互动广告互动数 |
| `video_trueview_views` | 视频观看数 | SUM | 次 | TrueView 视频观看数 |
| `invalid_clicks` | 无效点击 | SUM | 次 | Google 判定的无效点击数 |
| `active_view_impressions` | 可见展示 | SUM | 次 | Active View 可见展示数 |
| `active_view_measurable_impressions` | 可见可衡量展示 | SUM | 次 | Active View 可衡量展示数 |
| `ctr` | 点击率（CTR） | AVG | %（0~1） | 精确值用 SUM(clicks)/SUM(impressions) |
| `average_cpc` | 平均CPC | AVG | 账户币种 | 平均每次点击费用 |
| `average_cpm` | 平均CPM | AVG | 账户币种 | 精确值用 SUM(cost)/SUM(impressions)*1000 |
| `budget_amount` | Campaign 日预算 | AVG | 账户币种 | 日预算快照；跨日求和会重复计数，建议按单日查询或取 avg/max |
| `interaction_rate` | 互动率 | AVG | %（0~1） | 精确值用 SUM(interactions)/SUM(impressions) |
| `cost_per_conversion` | CPA（单次转化成本） | AVG | 账户币种 | Google 官方 CPA 口径，锚定「转化」列；精确值用 SUM(cost)/SUM(conversions) |
| `cost_per_all_conversions` | 单次全部转化成本 | AVG | 账户币种 | 所有转化口径，非官方 CPA |
| `value_per_conversion` | 单次转化价值 | AVG | 账户币种 | 精确值用 SUM(conversions_value)/SUM(conversions) |
| `value_per_all_conversions` | 单次全部转化价值 | AVG | 账户币种 | 全部转化价值/全部转化（行均值近似） |
| `invalid_click_rate` | 无效点击率 | AVG | %（0~1） | 精确值用 SUM(invalid_clicks)/SUM(clicks) |
| `active_view_measurability` | 展示可衡量率 | AVG | %（0~1） | 可衡量展示/展示（行均值近似） |
| `absolute_top_impression_percentage` | 绝对首位展示占比 | AVG | %（0~1） | 搜索广告系列适用 |
| `top_impression_percentage` | 首位展示占比 | AVG | %（0~1） | 搜索广告系列适用 |
| `search_impression_share` | 搜索展示份额 | AVG | %（0~1） | App 广告系列无值落 0 |
| `search_budget_lost_impression_share` | 搜索预算错失份额 | AVG | %（0~1） | 因预算错失的搜索展示份额 |
| `search_rank_lost_impression_share` | 搜索排名错失份额 | AVG | %（0~1） | 因广告排名错失的搜索展示份额 |
| `search_click_share` | 搜索点击份额 | AVG | %（0~1） | 实际点击/预估符合条件点击 |
| `content_impression_share` | 展示网络展示份额 | AVG | %（0~1） | 行均值近似 |
| `content_budget_lost_impression_share` | 展示网络预算错失份额 | AVG | %（0~1） | 行均值近似 |
| `content_rank_lost_impression_share` | 展示网络排名错失份额 | AVG | %（0~1） | 行均值近似 |

> 率值列虽标注单位 %，实际返回 **0~1 比例**（如 0.0267 表示 2.67%）。金额列为账户币种数值（本接口不返回币种列，币种以 decision Campaign 的 `currency` 或源表 `currency_code` 为准）。

### 动态事件列（转化动作）

固定 35 指标之外，每行按 `campaign_network × stat_date` 拼接事件表 `data.google_ads_daily_event_metrics` 的转化动作次数：

- **key = `action_name(action_aliasname)`**（转化动作名 + 类别中文别称，如 `Firstdeposit-s2s(购买)`、`Register-s2s(注册)`；别称为空时退化为纯 `action_name`，不带空括号。动作会持续新增，key 集合不固定）；
- **值 = `SUM(all_conversions)`**（匹配广告互动的回传全量口径，含未计入「转化」列的回传，可含小数归因信用，不取整；跨客户账户同计划求和）；
- 仅当该计划该日有事件数据时才出现对应 key（无事件不补零列）；事件不会新增行，只拼进已有日报行；
- `action_aliasname` 为事件表按 Google 类别翻译的中文别称（如 PURCHASE→购买、SIGNUP→注册），动作说明可经接口 5（`daily-metrics-google-info`）查询。

实测示例行（XC_iOS，2026-11-04，真实响应；该日 9 个事件动作值合计 503，与 `all_conversions` = 503 一致，可作口径对账依据）：

```json
{
  "statDate": "2026-11-04",
  "campaignNetwork": "XC_iOS",
  "cost": 766.563261,
  "conversions": 160,
  "all_conversions": 503,
  "PlayTime-All Your Gaming Needs (iOS) event_firstdepositbet(其他)": 36,
  "PlayTime-All Your Gaming Needs (iOS) first_open(下载)": 160,
  "PlayTime-All Your Gaming Needs (iOS) session_start(其他)": 41,
  "YouTube follow-on views(YouTube 后续观看)": 1,
  "com.playmate.playtime (iOS) event_firstbet(加入购物车)": 52,
  "com.playmate.playtime (iOS) event_register(注册)": 57,
  "iOS ecommerce_purchase <> FirstDeposit(购买)": 55,
  "iOS sign_up <>Register(注册)": 48,
  "iOS subscribe <> Recall deposit(付费订阅)": 53
}
```

> 事件 key 的动作名部分为 Google 转化动作名**原值**（可含空格、括号、`<>` 等字符，前缀如 `PlayTime-All Your Gaming Needs (iOS) ` 是 Firebase 自动命名自带，非接口加工），消费侧按动态键处理，不要硬编码列名。

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | campaigns 为空/超 50、name 与 externalId 均缺失、日期格式错误、from > to、窗口 > 366 天、JSON 解析失败 |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

---

## 2. POST /api/v1/daily-metrics-google-detail（pt-ai-cause）

源码：`pt-ai-cause/app/api/v1/daily-metrics-google-detail/route.ts`

与接口 1 同一张表 `data.google_ads_daily_metrics`，但**不聚合**：按源表主键（`stat_date × customer_id × campaign_id`）逐行返回从 `from` 起的每日明细，每行附带全部维度列 + **35 个指标原值**（列名与口径同 `GOOGLE_ADS_METRICS`，见接口 1 的指标表；率值/单价即当日当账户当计划的原值，无需自行相除）。再查事件表 `data.google_ads_daily_event_metrics` 按同主键拼接**动态事件列**（key 为 `action_name(action_aliasname)`，值为当日当账户当计划的 `all_conversions` 原值，不聚合；仅有事件的行才出现对应键）。

明细口径：
- 一行 = 一个账户下一个计划的一天（跨客户账户同计划**不会**合并，会出现多行）；
- 窗口上限 **366 天**，返回行数上限 **20000**（超限静默截断，按 stat_date、campaign_id、customer_id 升序）；
- `to` 可省略，默认**今天（UTC）**，即「从开始日期查到当前」。

### 请求体（application/json）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `campaigns` | array | 是 | 1–50 个元素；每个元素 `name` 与 `externalId` 至少提供一个 |
| `campaigns[].name` | string | 否* | 非空；按计划名精确匹配 `campaign_name` |
| `campaigns[].externalId` | string | 否* | 非空；按 Google Campaign ID 精确匹配 `campaign_id` |
| `from` | string | 是 | `YYYY-MM-DD`，且不晚于 `to` |
| `to` | string | 否 | `YYYY-MM-DD`，缺省为今天（UTC）；`to - from ≤ 366` 天 |

\* 单个 campaign 元素内 `name` / `externalId` 二选一（可都传）。

示例（只传开始日期，查到今天；实测入参，2026-12-04 本地验证通过）：

```json
{
  "campaigns": [
    { "name": "XC_iOS" }
  ],
  "from": "2026-12-03"
}
```

### 成功响应 `data`

真实完整响应行（XC_iOS，2026-11-04，入参 `from=2026-11-04, to=2026-11-05`；14 维度列 + 35 指标原值 + 该日全部 9 个事件键，无省略）：

```json
{
  "rows": [
    {
      "statDate": "2026-11-04",
      "customerId": "9418580384",
      "customerName": "playtime-brand-001",
      "currencyCode": "USD",
      "timeZone": "Asia/Shanghai",
      "campaignId": "22485333261",
      "campaignName": "XC_iOS",
      "campaignNetwork": "XC_iOS",
      "campaignStatus": "ENABLED",
      "advertisingChannelType": "MULTI_CHANNEL",
      "advertisingChannelSubType": "APP_CAMPAIGN",
      "biddingStrategyType": "TARGET_CPA",
      "campaignStartDateTime": "2025-04-28 17:07:50",
      "campaignEndDateTime": "",
      "impressions": 36195,
      "clicks": 2160,
      "cost": 766.563261,
      "conversions": 160,
      "conversions_value": 0,
      "all_conversions": 503,
      "all_conversions_value": 343,
      "cross_device_conversions": 0,
      "view_through_conversions": 0,
      "interactions": 11811,
      "engagements": 9680,
      "video_trueview_views": 9390,
      "invalid_clicks": 295,
      "active_view_impressions": 12378,
      "ctr": 0.05967675,
      "average_cpc": 0.35489,
      "average_cpm": 21.178706,
      "budget_amount": 1000,
      "interaction_rate": 0.32631579,
      "cost_per_conversion": 4.79102,
      "cost_per_all_conversions": 1.523983,
      "value_per_conversion": 0,
      "value_per_all_conversions": 0.681909,
      "invalid_click_rate": 0.12016293,
      "active_view_measurable_impressions": 17095,
      "active_view_measurability": 0.4723028,
      "absolute_top_impression_percentage": 0.32557454,
      "top_impression_percentage": 0.73325476,
      "search_impression_share": 0,
      "search_budget_lost_impression_share": 0,
      "search_rank_lost_impression_share": 0,
      "search_click_share": 0.15486274,
      "content_impression_share": 0.0999,
      "content_budget_lost_impression_share": 0.00002012,
      "content_rank_lost_impression_share": 0.9001,
      "PlayTime-All Your Gaming Needs (iOS) event_firstdepositbet(其他)": 36,
      "PlayTime-All Your Gaming Needs (iOS) session_start(其他)": 41,
      "PlayTime-All Your Gaming Needs (iOS) first_open(下载)": 160,
      "com.playmate.playtime (iOS) event_register(注册)": 57,
      "com.playmate.playtime (iOS) event_firstbet(加入购物车)": 52,
      "YouTube follow-on views(YouTube 后续观看)": 1,
      "iOS ecommerce_purchase <> FirstDeposit(购买)": 55,
      "iOS subscribe <> Recall deposit(付费订阅)": 53,
      "iOS sign_up <>Register(注册)": 48
    }
  ],
  "window": { "from": "2026-11-04", "to": "2026-11-05" }
}
```

行结构（维度列）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `statDate` | string | 统计日期 `YYYY-MM-DD`（按各账户时区，见 `timeZone`） |
| `customerId` | string | Google Ads 客户账户 ID（10 位） |
| `customerName` | string | 投放账户名称 |
| `currencyCode` | string | 账户结算币种（ISO 4217，金额列以此为准） |
| `timeZone` | string | 账户报表时区（IANA，如 `Asia/Manila`） |
| `campaignId` | string | Google Campaign ID（源表原值） |
| `campaignName` | string | 计划名称（源表原值） |
| `campaignNetwork` | string | 匹配键：计划名命中入参 `name` 时回**计划名**，否则回 **campaign_id**（与接口 1 同规则，decision 侧按名/外部键匹配） |
| `campaignStatus` | string | `ENABLED` / `PAUSED` / `REMOVED` |
| `advertisingChannelType` | string | 投放渠道类型（`SEARCH` / `DISPLAY` / `MULTI_CHANNEL` 等） |
| `advertisingChannelSubType` | string | 渠道子类型（`APP_CAMPAIGN` / `SHOPPING` 等，无子类型为空串） |
| `biddingStrategyType` | string | 出价策略类型（`TARGET_CPA` / `TARGET_ROAS` 等） |
| `campaignStartDateTime` | string | 广告系列开始时间（文本快照） |
| `campaignEndDateTime` | string | 广告系列结束时间（文本快照，未设置为空串） |
| 其余 35 列 | number \| null | 指标**原值**（不聚合），列名 snake_case 与表列一致，见接口 1 的指标表；无值为 `null` |
| 动态事件列 | number \| null | key 为 `action_name(action_aliasname)`，值为当日当账户当计划的 `all_conversions` 原值；仅有事件的行才出现对应键 |

> 与接口 1 的差异：接口 1 按 `campaign_network × stat_date` 聚合（跨账户 SUM/AVG，只回 2 个行键 + 35 指标 + 事件聚合值）；本接口逐行直出源表（14 个维度列 + 35 指标原值 + 事件原值），适合逐账户核对与自建聚合。

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | campaigns 为空/超 50、name 与 externalId 均缺失、日期格式错误、from > to、窗口 > 366 天、JSON 解析失败 |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

### 实测记录（2026-12-04，本地 dev :3100，真实同步数据）

接口 1 / 2 均按以下场景实测通过（数据区间 2026-10-01 ~ 2026-12-04 已全量同步）：

| 场景 | 入参要点 | 实测结果 |
| --- | --- | --- |
| 名 + 外部键都传 | `XC_iOS` / `22485333261`，11-04 ~ 11-05 | 两接口均 200 各 2 行；`campaignNetwork` 回计划名 `XC_iOS` |
| 仅 externalId | `22485333261`，单日 | 两接口均 200；`campaignNetwork` 回 `22485333261`（ID 兜底） |
| 事件口径对账 | XC_iOS 11-04 | 9 个事件键值合计 503 = 该行 `all_conversions`（确认事件值取 `all_conversions` 而非 `conversions`=160） |
| 明细 `to` 缺省 | `from=2026-12-03` 不传 to | 200，`window.to` 自动补为当天（UTC），返回 2 行 |
| from > to | `from=11-05, to=11-04` | 400 `INVALID_REQUEST`，不触库 |
| 多动作计划 | `XC_Search_Competitor`，11-04 ~ 11-05 | 200；事件键 4 个（`Firstdeposit-s2s(购买)` / `Firstdepositbet-s2s(已转化线索)` / `GP_Install(下载)` / `Register-s2s(注册)`），随动作新增自动扩展 |

---

## 3. GET /api/v1/public/campaigns（pt-ai-decision）

源码：`pt-ai-decision/app/api/v1/public/campaigns/route.ts` → `lib/server/decision/public-campaign-service.ts`

返回 `decision.campaigns` **全量全字段**（不分页、不按工作区过滤），按 `createdAt` 降序；每个 Campaign 附带 **revision 最大**（最新取得）快照中的预算节点与快照出处。

### 入参

无（无路径参数、无查询参数、无请求体）。

### 成功响应 `data`

`data` 为 `PublicCampaignDTO[]`：

```json
[
  {
    "id": "campaign_xxx",
    "workspaceId": "ws_xxx",
    "projectId": "proj_xxx",
    "platform": "GOOGLE",
    "accountId": "acc_xxx",
    "externalCampaignId": "21876543210",
    "name": "App-Install-PH-2026",
    "objective": "APP_INSTALL",
    "currency": "USD",
    "timezone": "Asia/Manila",
    "status": "ACTIVE",
    "goal": 0.05,
    "gap": 0.02,
    "currentSnapshotId": "snap_xxx",
    "externalUpdatedAt": "2026-11-30T08:00:00.000Z",
    "learningRevision": 3,
    "rowVersion": 5,
    "createdAt": "2026-10-01T02:00:00.000Z",
    "updatedAt": "2026-11-30T08:00:00.000Z",
    "latestBudget": { "type": "DAILY", "amount": "100.00", "currency": "USD" },
    "latestSnapshot": {
      "id": "snap_xxx",
      "revision": 4,
      "effectiveAt": "2026-11-29T16:00:00.000Z",
      "observedAt": "2026-11-30T01:00:00.000Z"
    }
  }
]
```

字段说明：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | Campaign 主键（`campaign_xxx`），接口 4 的路径参数 |
| `workspaceId` | string | 所属工作区 |
| `projectId` | string | 所属项目 |
| `platform` | string 枚举 | `GOOGLE` / `META` / `OTHER` |
| `accountId` | string | 平台账户 ID（decision 内部 id） |
| `externalCampaignId` | string | 平台侧 Campaign 外部 ID（如 Google Campaign ID） |
| `name` | string | 计划名称 |
| `objective` | string | 投放目标（自由文本） |
| `currency` | string | ISO 4217 币种 |
| `timezone` | string | IANA 时区 |
| `status` | string 枚举 | `ACTIVE` / `PAUSED` / `ENDED` / `UNKNOWN`（来自数据源的生命周期状态） |
| `goal` | number | 转化率目标（非空浮点，默认 0） |
| `gap` | number | 告警区域阈值（非空浮点，默认 0） |
| `currentSnapshotId` | string \| null | 应用层维护的当前配置指针 |
| `externalUpdatedAt` | string \| null | 平台侧更新时间（ISO 8601） |
| `learningRevision` | number(int) | 学习修订号 |
| `rowVersion` | number(int) | 乐观锁行版本 |
| `createdAt` / `updatedAt` | string | ISO 8601 时间戳 |
| `latestBudget` | object \| null | revision 最大快照的 `normalizedConfig.budget`，典型形态 `{ type: "DAILY"\|"LIFETIME", amount: 十进制字符串, currency: ISO 4217 }`（looseObject，可能含额外键）；快照无预算或无快照时为 `null` |
| `latestSnapshot` | object \| null | 预算出处：`{ id, revision, effectiveAt, observedAt }`；无快照时为 `null` |

> 注意：`latestBudget` 取自 **revision 最大**的快照，与 `currentSnapshotId` 指向的快照可能不同。

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

---

## 4. POST /api/v1/public/campaigns/:id（pt-ai-decision）

源码：`pt-ai-decision/app/api/v1/public/campaigns/[id]/route.ts`，契约 `saveCampaignGoalGapSchema`（`lib/contracts/decision/schemas.ts`）。

按 id 更新该 Campaign 的 `goal`（转化率目标）与 `gap`（告警区域阈值）两列，其余字段不受影响。

### 路径参数

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | Campaign 主键（接口 3 返回的 `id`）；不存在 → 404 |

### 请求体（application/json）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `goal` | number | 是 | 有限浮点数（`z.number().finite()`，拒绝 NaN/Infinity；无正负/范围限制） |
| `gap` | number | 是 | 同上 |

示例：

```json
{ "goal": 0.05, "gap": 0.02 }
```

### 成功响应 `data`

回显保存后的值：

```json
{ "id": "campaign_xxx", "goal": 0.05, "gap": 0.02 }
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 路径参数中的 Campaign id |
| `goal` | number | 已保存的转化率目标 |
| `gap` | number | 已保存的告警区域阈值 |

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | goal/gap 缺失、非数字、非有限值，或 JSON 解析失败 |
| 404 | `NOT_FOUND` | id 对应的 Campaign 不存在（message：`Campaign 不存在`） |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

---

## 5. POST /api/v1/daily-metrics-google-info（pt-ai-cause）

源码：`pt-ai-cause/app/api/v1/daily-metrics-google-info/route.ts`。

传入 `campaign_id`，只返回 `conversions` 对应的指标名称及中文名称。复用本地账户映射和 Google Ads API 实时查询，不触发同步、不写库。

### 请求体（application/json）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `campaign_id` | string / 安全正整数 | 是 | Google Campaign ID，建议用数字字符串，最多 19 位 |
| `from` | string | 否 | `YYYY-MM-DD`，与 `to` 同时传入 |
| `to` | string | 否 | `YYYY-MM-DD`，含首尾最多 366 天 |

只传 ID 时，默认按客户账户时区查询最近 30 个完整日（不含今日）：

```json
{ "campaign_id": "23666557148" }
```

对账时可以传入与日报相同的日期区间：

```json
{ "campaign_id": "23666557148", "from": "2026-11-01", "to": "2026-11-30" }
```

### 成功响应

仅返回对应指标及其中文名称，保留统一 `ok/data` 信封：

```json
{
  "ok": true,
  "data": [
    { "metric": "Firstdeposit-s2s", "category": "PURCHASE", "metric_zh": "购买" }
  ]
}
```

- `metric`：Google Ads API 的 `segments.conversion_action_name` 原值，例如 `Firstdeposit-s2s`，不是本地数据库列名。
- `category`：API 的 `segments.conversion_action_category` 类别枚举原值，例如 `PURCHASE`；缺失时为 `UNKNOWN`。
- `metric_zh`：按 API 的 `segments.conversion_action_category` 翻译的类别中文，例如 `PURCHASE` → “购买”。API 返回的是类别枚举，不是中文描述；不再使用“首充”等本地业务别名，无法识别的类别为“未知”。
- 仅返回查询期间 `conversions` 非零的动作；多个指标返回多条，无匹配时 `data: []`。
- 不返回次数、账户、日期、动作 ID 或长篇说明；请求日期规则不变。

### 调用示例

```bash
curl -X POST 'http://localhost:3100/api/v1/daily-metrics-google-info' \
  -H 'Content-Type: application/json' \
  -d '{"campaign_id":"23666557148"}'
```

此计划为 `XC_Search_Competitor`。此前真实查询确认其在 2026-11-04 至 2026-12-03 的 `conversions` 仅由 `Firstdeposit-s2s` 贡献，上面的精简响应对应这一结果。其他计划或日期可能不同。

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | 非法 ID、非法日期、日期未成对、倒序或超过 366 天 |
| 404 | `CAMPAIGN_ACCOUNT_NOT_FOUND` | 经理模式下本地没有该计划的账户映射 |
| 404 | `CAMPAIGN_NOT_FOUND` | Google Ads 确认该客户账户下没有此计划 |
| 409 | `AMBIGUOUS_CAMPAIGN` | 同一 campaign_id 映射到多个客户账户 |
| 503 | `GOOGLE_ADS_NOT_CONFIGURED` / `INVALID_CAMPAIGN_ACCOUNT` | 数据源配置缺失或账户记录无效 |
| 502 / 503 / 504 | `GOOGLE_ADS_QUERY_FAILED` | 上游查询失败／凭证权限或配额问题／查询超时，响应已脱敏 |

---

## 典型对接流程（decision ← cause）

1. `GET /api/v1/public/campaigns` 拉取全量 Campaign，取 `name` / `externalCampaignId`；
2. 组装 `campaigns: [{ name } 或 { externalId }]` 调 `POST /api/v1/daily-metrics-google` 查聚合日指标，或调 `POST /api/v1/daily-metrics-google-detail` 查逐账户逐计划每日明细（两者响应行键 `campaignNetwork` 均按名/外部键回匹配；明细接口 `to` 可省略，默认查到今天）；
3. 需要调整目标/告警阈值时 `POST /api/v1/public/campaigns/:id` 写回 `goal` / `gap`。

*原接口文档基于 2026-12-02 源码核对生成；第 5 节已于 2026-12-04 精简为指标名称及中文名称契约；第 1/2 节已于 2026-12-04 按真实同步数据实测并更新示例（事件值口径 `all_conversions`，事件键形 `action_name(action_aliasname)`，见第 2 节末实测记录）。日指标唯一来源为 `pt-ai-cause/lib/server/integrations/google-ads-sync.ts` 的 `GOOGLE_ADS_METRICS`，字段变更以源码为准。*