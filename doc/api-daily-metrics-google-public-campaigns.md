# 接口文档：Google Ads 日指标直查、账户列表 & Public Campaign 读写

覆盖十个机对机（无鉴权）接口：

| # | 服务 | 方法与路径 | 用途 |
| --- | --- | --- | --- |
| 1 | pt-ai-cause | `POST /api/v1/daily-metrics-google` | Google Ads 投放日指标直查（纯 Google 数据，不拼 Adjust，按日聚合） |
| 2 | pt-ai-cause | `POST /api/v1/daily-metrics-google-detail` | Google Ads 投放日指标**明细**直查（从开始日期起逐日逐账户逐计划，不聚合） |
| 3 | pt-ai-decision | `GET /api/v1/public/campaigns` | 全量全字段 Campaign 导出 + 各自最新快照预算 |
| 4 | pt-ai-decision | `POST /api/v1/public/campaigns/:id` | 按 id 保存转化率目标 goal / 告警区域 gap |
| 5 | pt-ai-cause | `POST /api/v1/daily-metrics-google-info` | 按 campaign_id 查询 conversions 对应指标及中文名称 |
| 6 | pt-ai-cause | `POST /api/v1/daily-metrics-google-keyword-detail` | Google Ads **关键词**日指标明细直查（逐日逐账户逐计划逐广告组逐关键词，不聚合） |
| 7 | pt-ai-cause | `POST /api/v1/daily-metrics-google-asset-detail` | Google Ads **素材**日指标明细直查（逐日逐账户逐计划逐来源逐素材逐素材位，不聚合） |
| 8 | pt-ai-cause | `POST /api/v1/daily-metrics-google-searchkey-detail` | Google Ads **搜索词**日指标明细直查（逐日逐计划逐关键词逐搜索词，不聚合；可与接口 6 按关键词主键对齐） |
| 9 | pt-ai-cause | `POST /api/v1/daily-metrics-google-tcpa-detail` | Google Ads **Campaign 目标 CPA（tCPA）**日明细直查（逐日逐计划的当日平均目标 CPA + 实际 CPA，不聚合；可与接口 2 按主键对齐） |
| 10 | pt-ai-cause | `GET /api/v1/google-ads-accounts` | Google Ads **可用经理账户与客户账号**列表（Google Ads API 实时查询，结果缓存到当天结束） |

> ⚠️ 十个接口均**不做会话鉴权**。decision 的两个 public 接口刻意不按工作区过滤，跨租户暴露/可写 `decision.campaigns`，仅用于受信任的外部集成；如需收敛，请在部署层（网关 / IP 白名单）限制访问。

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

## 6. POST /api/v1/daily-metrics-google-keyword-detail（pt-ai-cause）

源码：`pt-ai-cause/app/api/v1/daily-metrics-google-keyword-detail/route.ts`

读 `data.google_ads_daily_keyword_metrics`（`keyword_view`，仅 Search 广告系列有关键词），**不聚合**：按源表主键（`stat_date × customer_id × campaign_id × ad_group_id × criterion_id`）逐行返回从 `from` 起的每日明细。列规格复用同步模块 `KEYWORD_COLUMNS`（唯一来源，与建表迁移同构）：dim/text 列转 camelCase 维度键，int/micros/num 列按**原列名（snake_case）**`::float8` 原值直出。**无动态事件列**（事件表为计划粒度，与关键词主键不同，未拼接）。

明细口径：
- 一行 = 一个账户下一个计划一个广告组一个关键词的一天；
- 窗口上限 **366 天**，返回行数上限 **20000**（超限静默截断，按 stat_date、campaign_id、ad_group_id、criterion_id、customer_id 升序）；
- `to` 可省略，默认**今天（UTC）**；
- `quality_score` 与三项子得分（`creative_quality_score` / `post_click_quality_score` / `search_predicted_ctr`）是**同步当时的快照**，不是按日历史值；按日历史值看 `historical_quality_score`；
- 份额类字段为 0~1 比例，Google 对 <10% 统一返回 `0.0999`；
- **关键词花费 ≠ Search 广告系列总花费**：`keyword_view` 只统计由关键词触发的流量，对账时不要直接对 Campaign 总花费（见 deploy_20261205.md §7）。

### 请求体（application/json）

与接口 2 完全一致：

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `campaigns` | array | 是 | 1–50 个元素；每个元素 `name` 与 `externalId` 至少提供一个 |
| `campaigns[].name` | string | 否* | 非空；按计划名精确匹配 `campaign_name` |
| `campaigns[].externalId` | string | 否* | 非空；按 Google Campaign ID 精确匹配 `campaign_id` |
| `from` | string | 是 | `YYYY-MM-DD`，且不晚于 `to` |
| `to` | string | 否 | `YYYY-MM-DD`，缺省为今天（UTC）；`to - from ≤ 366` 天 |

\* 单个 campaign 元素内 `name` / `externalId` 二选一（可都传）。

```json
{
  "campaigns": [
    { "name": "XC_Search_Competitor", "externalId": "23666557148" }
  ],
  "from": "2026-11-01",
  "to": "2026-11-30"
}
```

### 成功响应 `data`

`{ rows, window }`，`window` 同接口 2。每行 **17 个维度键 + 20 个数值列**（以下示例为按源码契约构造的示意行，非实测响应）：

```json
{
  "rows": [
    {
      "statDate": "2026-11-20",
      "customerId": "9418580384",
      "campaignId": "23666557148",
      "adGroupId": "180000000001",
      "criterionId": "900000000001",
      "currencyCode": "USD",
      "campaignName": "XC_Search_Competitor",
      "campaignNetwork": "XC_Search_Competitor",
      "advertisingChannelType": "SEARCH",
      "adGroupName": "竞品词组",
      "adGroupStatus": "ENABLED",
      "keywordText": "example keyword",
      "matchType": "EXACT",
      "criterionStatus": "ENABLED",
      "creativeQualityScore": "ABOVE_AVERAGE",
      "postClickQualityScore": "AVERAGE",
      "searchPredictedCtr": "ABOVE_AVERAGE",
      "quality_score": 8,
      "historical_quality_score": 7,
      "effective_cpc_bid": 0.5,
      "impressions": 1200,
      "clicks": 96,
      "cost_micros": 42000000,
      "cost": 42,
      "ctr": 0.08,
      "average_cpc": 0.4375,
      "interactions": 96,
      "conversions": 3.5,
      "conversions_value": 0,
      "all_conversions": 9.25,
      "all_conversions_value": 12,
      "view_through_conversions": 0,
      "cost_per_conversion": 12,
      "search_impression_share": 0.35,
      "search_rank_lost_impression_share": 0.2,
      "absolute_top_impression_percentage": 0.4,
      "top_impression_percentage": 0.75
    }
  ],
  "window": { "from": "2026-11-01", "to": "2026-11-30" }
}
```

行结构（维度键，camelCase）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `statDate` | string | 统计日期 `YYYY-MM-DD`（按各账户时区） |
| `customerId` | string | Google Ads 客户账户 ID |
| `campaignId` / `campaignName` | string | Google Campaign ID / 计划名称（源表原值） |
| `campaignNetwork` | string | 匹配键：计划名命中入参 `name` 时回**计划名**，否则回 **campaign_id**（与接口 1/2 同规则） |
| `adGroupId` / `adGroupName` / `adGroupStatus` | string | 广告组 ID / 名称 / 状态 |
| `criterionId` | string | 关键词 criterion ID（主键之一） |
| `currencyCode` | string | 账户结算币种（金额列以此为准） |
| `advertisingChannelType` | string | 投放渠道类型（关键词行均为 `SEARCH`） |
| `keywordText` / `matchType` / `criterionStatus` | string | 关键词文本 / 匹配类型（`EXACT` / `PHRASE` / `BROAD`）/ 关键词状态 |
| `creativeQualityScore` / `postClickQualityScore` / `searchPredictedCtr` | string | 质量得分三项子得分（文本枚举快照，如 `ABOVE_AVERAGE` / `AVERAGE` / `BELOW_AVERAGE`，无值为空串） |

数值列（snake_case，number，原值直出，无值为 `null`）：

| 列名 | 说明 |
| --- | --- |
| `quality_score` | 质量得分（1~10，同步当时快照，无值落 0） |
| `historical_quality_score` | 当日历史质量得分（无值落 0） |
| `effective_cpc_bid` | 关键词有效 CPC 出价快照（账户币种） |
| `impressions` / `clicks` / `cost_micros` / `cost` | 展示 / 点击 / 花费微单位 / 花费（账户币种，cost_micros ÷ 1e6） |
| `ctr` / `average_cpc` | 点击率（0~1）/ 平均 CPC（当日当关键词原值） |
| `interactions` | 互动数 |
| `conversions` / `conversions_value` | 转化数 / 转化价值（Google 归因口径，可含小数） |
| `all_conversions` / `all_conversions_value` | 全部转化数 / 全部转化价值 |
| `view_through_conversions` | 浏览转化 |
| `cost_per_conversion` | CPA（锚定「转化」列） |
| `search_impression_share` / `search_rank_lost_impression_share` | 搜索展示份额 / 排名错失份额（0~1） |
| `absolute_top_impression_percentage` / `top_impression_percentage` | 绝对首位 / 首位展示占比（0~1） |

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | campaigns 为空/超 50、name 与 externalId 均缺失、日期格式错误、from > to、窗口 > 366 天、JSON 解析失败 |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

---

## 7. POST /api/v1/daily-metrics-google-asset-detail（pt-ai-cause）

源码：`pt-ai-cause/app/api/v1/daily-metrics-google-asset-detail/route.ts`

读 `data.google_ads_daily_asset_metrics`（`AD_ASSET` / `ASSET_GROUP` / `VIDEO` 三来源统一落表，`source` 列区分），**不聚合**：按源表主键（`stat_date × customer_id × campaign_id × source × ad_group_id × asset_group_id × ad_id × asset_id × field_type`）逐行返回从 `from` 起的每日明细。列规格复用同步模块 `ASSET_COLUMNS`（唯一来源）：dim/text 列转 camelCase 维度键，int/micros/num 列按**原列名（snake_case）**`::float8` 原值直出。**无动态事件列**。

明细口径：
- 一行 = 一个账户下一个计划一个来源下一个素材一个素材位的一天；
- 窗口上限 **366 天**；素材粒度细（实测约 1250 行/日全量），返回行数上限放宽到 **100000**（超限静默截断，按 stat_date、campaign_id、source、ad_group_id、asset_group_id、ad_id、asset_id、customer_id 升序）；
- `to` 可省略，默认**今天（UTC）**；
- **素材指标不可相加**：每行是该素材参与展示的那部分流量，同一广告下多个素材的展示/花费会重叠；固定素材（LOGO、BUSINESS_NAME 等）往往等于整条广告的指标。排名请在同一 `fieldType` 内比较，不要按广告或 Campaign 把素材行加总；
- `VIDEO` 来源没有素材 ID，`assetId` 记的是 **YouTube 视频 ID**，`fieldType` / `assetType` 固定为 `YOUTUBE_VIDEO`；跨来源按视频汇总请用 `youtubeVideoId`；
- `performanceLabel` 仅 `AD_ASSET` 来源有值（BEST/GOOD/LOW/LEARNING/PENDING），`primaryStatus` 仅 `ASSET_GROUP` 来源有值，`video_quartile_*` 仅 `VIDEO` 来源有值（0~1 比例），其余来源落空串/0。

### 请求体（application/json）

与接口 2/6 完全一致（`campaigns` 1–50、`from` 必填、`to` 缺省今天 UTC、窗口 ≤366 天），示例：

```json
{
  "campaigns": [
    { "name": "XC_iOS", "externalId": "22485333261" }
  ],
  "from": "2026-11-01",
  "to": "2026-11-30"
}
```

### 成功响应 `data`

`{ rows, window }`，`window` 同接口 2。每行 **27 个维度键 + 20 个数值列**。

行结构（维度键，camelCase）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `statDate` | string | 统计日期 `YYYY-MM-DD`（按各账户时区） |
| `customerId` | string | Google Ads 客户账户 ID |
| `campaignId` / `campaignName` | string | Google Campaign ID / 计划名称（源表原值） |
| `campaignNetwork` | string | 匹配键：计划名命中入参 `name` 时回**计划名**，否则回 **campaign_id**（与接口 1/2 同规则） |
| `source` | string | 上游来源：`AD_ASSET`（ad_group_ad_asset_view：Search RSA 文案 / Demand Gen / App / Display）/ `ASSET_GROUP`（asset_group_asset：PMax）/ `VIDEO`（video：Video 广告系列） |
| `adGroupId` / `adGroupName` | string | 广告组 ID / 名称（`ASSET_GROUP` 来源为空串） |
| `assetGroupId` / `assetGroupName` | string | 素材组 ID / 名称（仅 `ASSET_GROUP` 来源有值） |
| `adId` / `adType` / `adName` | string | 广告 ID / 类型 / 名称（`ASSET_GROUP` 来源为空串） |
| `assetId` | string | 素材 ID（`VIDEO` 来源记 YouTube 视频 ID） |
| `fieldType` | string | 素材位（如 `HEADLINE` / `DESCRIPTION` / `MARKETING_IMAGE` / `LOGO` / `YOUTUBE_VIDEO`） |
| `currencyCode` | string | 账户结算币种（金额列以此为准） |
| `advertisingChannelType` | string | 投放渠道类型（`SEARCH` / `DEMAND_GEN` / `MULTI_CHANNEL` / `PERFORMANCE_MAX` / `VIDEO`） |
| `assetType` / `assetName` / `assetText` | string | 素材类型 / 名称 / 文案（文本素材才有 `assetText`） |
| `imageUrl` / `youtubeVideoId` / `youtubeVideoTitle` | string | 图片全尺寸 URL / YouTube 视频 ID / 视频标题（无值为空串） |
| `assetSource` / `pinnedField` | string | 素材来源 / 固定素材位（仅 `AD_ASSET` / `ASSET_GROUP` 相应字段） |
| `performanceLabel` | string | 素材效果标签（仅 `AD_ASSET`：BEST/GOOD/LOW/LEARNING/PENDING） |
| `primaryStatus` | string | 素材组素材主状态（仅 `ASSET_GROUP`） |

数值列（snake_case，number，原值直出，无值为 `null`）：

| 列名 | 说明 |
| --- | --- |
| `image_width` / `image_height` | 图片尺寸像素（非图片素材落 0） |
| `video_duration_millis` | 视频时长毫秒（仅 `VIDEO` 来源） |
| `impressions` / `clicks` / `cost_micros` / `cost` | 展示 / 点击 / 花费微单位 / 花费（账户币种） |
| `ctr` | 点击率（0~1，当日当素材原值） |
| `interactions` / `engagements` | 互动数（`VIDEO` 来源不支持，落 0）/ 互动量 |
| `conversions` / `conversions_value` | 转化数 / 转化价值（Google 归因口径） |
| `all_conversions` / `all_conversions_value` | 全部转化数 / 全部转化价值 |
| `view_through_conversions` | 浏览转化 |
| `video_trueview_views` | TrueView 视频观看数 |
| `video_quartile_p25_rate` / `video_quartile_p50_rate` / `video_quartile_p75_rate` / `video_quartile_p100_rate` | 视频四分位完播率（0~1，仅 `VIDEO` 来源） |

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | campaigns 为空/超 50、name 与 externalId 均缺失、日期格式错误、from > to、窗口 > 366 天、JSON 解析失败 |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

> 接口 6/7 于 2026-12-04 新增，已通过镜像单测（`tests/daily-metrics-google-keyword-detail-api.test.ts` / `tests/daily-metrics-google-asset-detail-api.test.ts`，行契约 / SQL 形态 / 入参校验）；尚未按真实同步数据做本地活体实测，响应示例为按源码契约构造的示意。

---

## 8. POST /api/v1/daily-metrics-google-searchkey-detail（pt-ai-cause）

源码：`pt-ai-cause/app/api/v1/daily-metrics-google-searchkey-detail/route.ts`

读 `data.google_ads_daily_searchkey_metrics`，**不聚合**：按源表主键（`stat_date × customer_id × campaign_id × source × ad_group_id × criterion_id × search_term × search_term_match_type × search_term_match_source`）逐行返回从 `from` 起的每日明细。列规格复用同步模块 `SEARCHKEY_COLUMNS`（唯一来源，与建表迁移同构）：维度列转 camelCase 键，int/micros/num 列按**原列名（snake_case）**`::float8` 原值直出。**无动态事件列**。

两个来源（`source` 列区分）：
- `KEYWORD`：Search 广告系列（`search_term_view`）。一行 = 一个搜索词 × 触发它的关键词的一天；
- `PMAX`：Performance Max（`campaign_search_term_view`），无关键词，只到 Campaign 级，`adGroupId` / `criterionId` / `keyword*` / `searchTermMatchType` 为空串。

**与关键词（接口 6）的关系**：
- `KEYWORD` 行的 `adGroupId + criterionId` 就是触发它的关键词，与接口 6 的行按 `statDate + customerId + campaignId + adGroupId + criterionId` 一一对齐；本接口行内也冗余带了触发关键词的 `keywordText` / `keywordMatchType`，不对齐也能直接看。
- 一个关键词带出多个搜索词；同一搜索词也可能被多个关键词触发，各占一行（行间不重叠，可直接加总）。
- 只看某几个关键词带来的搜索词：传 `criterionIds`（取自接口 6 的 `criterionId`）。
- `keywordMatchType` 是关键词本身的匹配类型（EXACT / PHRASE / BROAD）；`searchTermMatchType` 是这次搜索实际的匹配方式，多了近似变体 `NEAR_EXACT` / `NEAR_PHRASE` 和 `AI_MAX`。`searchTermMatchSource = AI_MAX_BROAD_MATCH` 表示 AI Max 扩展出来的词（例：关键词 `bingo plus`（EXACT）经 AI Max 带出搜索词 `789 bingo app apk`）。

明细口径：
- 窗口上限 **366 天**；返回行数上限 **100000**。超限时 `truncated: true`（按 stat_date、campaign_id、source、ad_group_id、criterion_id、search_term… 升序截断），调用方应缩小窗口或加过滤条件；
- `to` 可省略，默认**今天（UTC）**；
- **数据量大**：单个 Search 计划实测 4k~6k 行/日（例：`XC_Search_Competitor` 2026-10 整月超过 10 万行），其中约 86% 为零点击长尾。只关心花费/转化时传 `minClicks: 1`，行数降到约 1/10，花费与转化不变（零点击行花费为 0）；
- **覆盖率 < 100%**：Google 会隐去低搜索量的搜索词，搜索词花费合计略低于关键词 / Campaign 花费（Search 约 97.5% 对关键词表，PMax 约 74% 对 Campaign，见 deploy_20261208.md §7），不要直接对 Campaign 总花费对账；
- `searchTermStatus`（ADDED / EXCLUDED / ADDED_EXCLUDED / NONE）为**同步当时的快照**。

### 请求体（application/json）

`campaigns` / `from` / `to` 与接口 2/6/7 完全一致，另有三个可选过滤：

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `campaigns` | array | 是 | 1–50 个元素；每个元素 `name`（计划名）与 `externalId`（Google Campaign ID）至少提供一个 |
| `from` | string | 是 | `YYYY-MM-DD`，且不晚于 `to` |
| `to` | string | 否 | `YYYY-MM-DD`，缺省为今天（UTC）；`to - from ≤ 366` 天 |
| `source` | string | 否 | `KEYWORD` / `PMAX`，缺省两者都返回 |
| `criterionIds` | string[] | 否 | 1–500 个数字字符串；只返回这些关键词带来的搜索词（PMAX 行无关键词，传了即不返回） |
| `minClicks` | integer | 否 | ≥0，缺省 0（全部）；传 1 过滤零点击长尾 |

```json
{
  "campaigns": [{ "externalId": "23666557148" }],
  "from": "2026-12-01",
  "to": "2026-12-07",
  "minClicks": 1
}
```

### 成功响应 `data`

`{ rows, truncated, window }`，`window` 同接口 2。每行 **17 个维度键 + 12 个数值列**。以下为本地真实同步数据实测行（2026-12-02）：

```json
{
  "rows": [
    {
      "statDate": "2026-12-02",
      "campaignNetwork": "23666557148",
      "customerId": "9418580384",
      "campaignId": "23666557148",
      "source": "KEYWORD",
      "adGroupId": "195297283878",
      "criterionId": "11751400565",
      "searchTerm": "789 bingo app apk",
      "searchTermMatchType": "AI_MAX",
      "searchTermMatchSource": "AI_MAX_BROAD_MATCH",
      "currencyCode": "USD",
      "campaignName": "XC_Search_Competitor",
      "advertisingChannelType": "SEARCH",
      "adGroupName": "PLUS",
      "keywordText": "bingo plus",
      "keywordMatchType": "EXACT",
      "searchTermStatus": "NONE",
      "impressions": 6,
      "clicks": 1,
      "cost_micros": 1338154,
      "cost": 1.338154,
      "ctr": 0.16666667,
      "average_cpc": 1.338154,
      "interactions": 1,
      "conversions": 0,
      "conversions_value": 0,
      "all_conversions": 0,
      "all_conversions_value": 0,
      "view_through_conversions": 0
    }
  ],
  "truncated": false,
  "window": { "from": "2026-12-01", "to": "2026-12-07" }
}
```

行结构（维度键，camelCase）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `statDate` | string | 统计日期 `YYYY-MM-DD`（按各账户时区） |
| `customerId` | string | Google Ads 客户账户 ID |
| `campaignId` / `campaignName` | string | Google Campaign ID / 计划名称（源表原值） |
| `campaignNetwork` | string | 匹配键：计划名命中入参 `name` 时回**计划名**，否则回 **campaign_id**（与接口 1/2 同规则） |
| `source` | string | `KEYWORD`（Search，关键词触发）/ `PMAX`（Performance Max） |
| `adGroupId` / `adGroupName` | string | 广告组 ID / 名称（`PMAX` 为空串） |
| `criterionId` | string | 触发关键词的 criterion ID，与接口 6 的 `criterionId` 对应（`PMAX` 为空串） |
| `searchTerm` | string | 用户实际搜索词 |
| `searchTermMatchType` | string | 实际匹配方式：`EXACT` / `NEAR_EXACT` / `PHRASE` / `NEAR_PHRASE` / `BROAD` / `AI_MAX`（`PMAX` 为空串） |
| `searchTermMatchSource` | string | `ADVERTISER_PROVIDED_KEYWORD`（关键词触发）/ `AI_MAX_BROAD_MATCH`（AI Max 扩展）/ `PERFORMANCE_MAX` |
| `currencyCode` | string | 账户结算币种（金额列以此为准） |
| `advertisingChannelType` | string | `SEARCH` / `PERFORMANCE_MAX` |
| `keywordText` / `keywordMatchType` | string | 触发关键词文本 / 关键词自身匹配类型（`PMAX` 为空串） |
| `searchTermStatus` | string | 搜索词是否已加为关键词 / 否定词（同步时快照，`PMAX` 为空串） |

数值列（snake_case，number，原值直出，无值为 `null`）：

| 列名 | 说明 |
| --- | --- |
| `impressions` / `clicks` / `cost_micros` / `cost` | 展示 / 点击 / 花费微单位 / 花费（账户币种，cost_micros ÷ 1e6） |
| `ctr` / `average_cpc` | 点击率（0~1）/ 平均 CPC（当日当行原值） |
| `interactions` | 互动数 |
| `conversions` / `conversions_value` | 转化数 / 转化价值（Google 归因口径，可含小数） |
| `all_conversions` / `all_conversions_value` | 全部转化数 / 全部转化价值 |
| `view_through_conversions` | 浏览转化 |

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | campaigns 为空/超 50、name 与 externalId 均缺失、日期格式错误、from > to、窗口 > 366 天、`source` 非 KEYWORD/PMAX、`criterionIds` 非数字或超 500、`minClicks` 为负、JSON 解析失败 |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

### 实测记录（2026-12-08，本地真实同步数据，直接调用路由）

| 请求 | 行数 | 花费 | 耗时 |
| --- | --- | --- | --- |
| `externalId: 23666557148`，12-02 单日 | 6,176 | 548.53 | 225 ms |
| `name: XC_Search_Competitor`，12-02 单日，`minClicks: 1` | 559 | 548.53（与不过滤相同） | 23 ms |
| 同计划，11-01 ~ 12-07，`criterionIds: ["4100146881"]` | 2,247 | 410.77 | 163 ms |
| `name: XC-PMAX-Xmas`，12-01 ~ 12-07，`source: PMAX` | 9,382 | 25,928.51 | 243 ms |
| `externalId: 23666557148`，10 月整月 | 100,000（`truncated: true`） | — | 2.4 s |

单测：`tests/daily-metrics-google-searchkey-detail-api.test.ts`（行契约 / SQL 形态 / 可选过滤透传 / 截断 / 入参校验，5 例）。

---

## 9. POST /api/v1/daily-metrics-google-tcpa-detail（pt-ai-cause）

源码：`pt-ai-cause/app/api/v1/daily-metrics-google-tcpa-detail/route.ts`

读 `data.google_ads_daily_campaign_tcpa_metrics`，**不聚合**：按源表主键（`stat_date × customer_id × campaign_id`）逐行返回从 `from` 起每个 Campaign 每天的**目标 CPA（tCPA）**。列规格复用同步模块 `TCPA_COLUMNS`（唯一来源，与建表迁移同构）：维度列转 camelCase 键，int/micros/num 列按**原列名（snake_case）**`::float8` 原值直出。**无动态事件列**。

**tCPA 口径**：
- tCPA 是 **Campaign 级**设置。Google Ads 有两个设置位置：出价策略 `TARGET_CPA`，以及「尽可能提高转化次数」+ 目标 CPA（`biddingStrategyType = MAXIMIZE_CONVERSIONS`，Search / PMax 常用）。本接口两种都覆盖，统一在 `average_target_cpa` 一列；
- `average_target_cpa` 是**当日平均目标 CPA**（账户币种），来自 Google 的 `metrics.average_target_cpa_micros`。当天改过目标时为流量加权平均（例：`XC_Search_Product` 11-09 13:55 由 19 调到 19.5，当日 19.337337，前后日为 19 / 19.5）；
- **只有当日实际设了 tCPA 的行**：CPM / 点击出价、或只开「尽可能提高转化次数」未设目标的 Campaign 不返回（不补零行）。查不到某天 = 那天没有 tCPA；
- 不含 ad group 级覆盖值（极少使用，且 Google 不提供历史值）；
- `campaignStatus` / `biddingStrategyType` 为**同步当时的快照**，不是当日值。

**与接口 2 的关系**：主键相同，可与 `daily-metrics-google-detail` 的行按 `statDate + customerId + campaignId` 一一对齐（花费等指标两边一致）。本接口行内已带当日 `cost` / `conversions` / `cost_per_conversion`（实际 CPA），对比目标不必再关联。区间实际 CPA 请用 `Σcost / Σconversions`，不要对 `cost_per_conversion` 求平均。

明细口径：
- 窗口上限 **366 天**；每个 Campaign 每天至多一行，返回行数上限 **20000**（50 个 Campaign × 366 天以内正常不会触达），超限时 `truncated: true`（按 stat_date、campaign_id 升序截断）；
- `to` 可省略，默认**今天（UTC）**。

### 请求体（application/json）

与接口 2/6/7 完全一致：

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `campaigns` | array | 是 | 1–50 个元素；每个元素 `name`（计划名）与 `externalId`（Google Campaign ID）至少提供一个 |
| `from` | string | 是 | `YYYY-MM-DD`，且不晚于 `to` |
| `to` | string | 否 | `YYYY-MM-DD`，缺省为今天（UTC）；`to - from ≤ 366` 天 |

```json
{
  "campaigns": [{ "externalId": "23892143177" }],
  "from": "2026-11-08",
  "to": "2026-11-10"
}
```

### 成功响应 `data`

`{ rows, truncated, window }`，`window` 同接口 2。每行 **9 个维度键 + 10 个数值列**。以下为本地真实同步数据实测行（2026-11-09，当天改过目标）：

```json
{
  "rows": [
    {
      "statDate": "2026-11-09",
      "campaignNetwork": "23892143177",
      "customerId": "9418580384",
      "campaignId": "23892143177",
      "currencyCode": "USD",
      "campaignName": "XC_Search_Product",
      "campaignStatus": "PAUSED",
      "advertisingChannelType": "SEARCH",
      "biddingStrategyType": "MAXIMIZE_CONVERSIONS",
      "average_target_cpa_micros": 19337337,
      "average_target_cpa": 19.337337,
      "impressions": 24400,
      "clicks": 2282,
      "cost_micros": 1361414954,
      "cost": 1361.414954,
      "conversions": 59.3193,
      "conversions_value": 0,
      "all_conversions": 369.4326,
      "cost_per_conversion": 22.95064
    }
  ],
  "truncated": false,
  "window": { "from": "2026-11-08", "to": "2026-11-10" }
}
```

行结构（维度键，camelCase）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `statDate` | string | 统计日期 `YYYY-MM-DD`（按各账户时区） |
| `customerId` | string | Google Ads 客户账户 ID |
| `campaignId` / `campaignName` | string | Google Campaign ID / 计划名称（源表原值） |
| `campaignNetwork` | string | 匹配键：计划名命中入参 `name` 时回**计划名**，否则回 **campaign_id**（与接口 1/2 同规则） |
| `currencyCode` | string | 账户结算币种（金额列以此为准） |
| `campaignStatus` | string | `ENABLED` / `PAUSED` 等（同步时快照） |
| `advertisingChannelType` | string | `SEARCH` / `PERFORMANCE_MAX` / `DEMAND_GEN` / `MULTI_CHANNEL`（App）等 |
| `biddingStrategyType` | string | `TARGET_CPA` / `MAXIMIZE_CONVERSIONS`（同步时快照） |

数值列（snake_case，number，原值直出，无值为 `null`）：

| 列名 | 说明 |
| --- | --- |
| `average_target_cpa` / `average_target_cpa_micros` | **当日平均目标 CPA**（账户币种）/ 微单位原值 |
| `impressions` / `clicks` / `cost_micros` / `cost` | 展示 / 点击 / 花费微单位 / 花费（账户币种） |
| `conversions` / `conversions_value` | 转化数 / 转化价值（Google 归因口径，可含小数，回传有延迟） |
| `all_conversions` | 全部转化数 |
| `cost_per_conversion` | 当日实际 CPA = cost / conversions（无转化时为 0） |

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | campaigns 为空/超 50、name 与 externalId 均缺失、日期格式错误、from > to、窗口 > 366 天、JSON 解析失败 |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

### 实测记录（2026-12-08，本地真实同步数据，直接调用路由）

| 请求 | 行数 | 结果 | 耗时 |
| --- | --- | --- | --- |
| `externalId: 23892143177`，11-08 ~ 11-10 | 3 | 目标 19 / **19.337337** / 19.5，与 Google Ads 变更记录（11-09 13:55 由 19 调到 19.5）一致 | 71 ms |
| `name: XC_Pmax_KV3` + `name: XC_Pmax_KV4`，11 月 | 59 | `campaignNetwork` 回计划名 | 4 ms |
| 全部 14 个有 tCPA 的 Campaign，10-01 ~ 12-07 | 645 | 与表内总行数一致 | 12 ms |
| `name: XC-PMAX-Xmas`（只开尽可能提高转化次数、未设目标），12-01 ~ 12-07 | 0 | 符合「只返回有 tCPA 的行」 | 2 ms |
| from 晚于 to | — | 400 `INVALID_REQUEST`（`from 不能晚于 to`） | — |

单测：`tests/daily-metrics-google-tcpa-detail-api.test.ts`（行契约 / SQL 形态 / 截断 / 入参校验，4 例）。

---

## 10. GET /api/v1/google-ads-accounts（pt-ai-cause）

源码：`pt-ai-cause/app/api/v1/google-ads-accounts/route.ts`，逻辑在 `lib/server/integrations/google-ads-accounts.ts`。

返回当前可用的 Google Ads 经理账户和客户账号，每个客户账号一行。范围与每日同步一致：数据源配置的全部经理账户下，**启用、非经理**的客户账号。经理下新增客户账号后，这里会自动出现，不用改配置。

数据来自 Google Ads API 实时查询（每个经理查一次 `customer_client`），**结果缓存到当天结束**（UTC+8 自然日，次日第一次请求重新查询）。不读本地同步表，也不触发同步、不写库。

### 入参

无必填参数。

| 查询参数 | 说明 |
| --- | --- |
| `refresh` | 可选，`1` 或 `true` 时跳过缓存重新查询并刷新缓存。经理下刚新增客户账号、不想等到第二天时使用 |

### 成功响应 `data`

```json
{
  "ok": true,
  "data": [
    { "customerId": "2496010497", "customerName": "PT Gaming", "managerId": "8447782295", "managerName": "PT Gaming MCC" },
    { "customerId": "5815843411", "customerName": "playtime-Entertainment-001", "managerId": "3352470562", "managerName": "playmate" },
    { "customerId": "9418580384", "customerName": "playtime-brand-001", "managerId": "3352470562", "managerName": "playmate" }
  ]
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `customerId` | string | 客户账号 ID，10 位数字、无横线。与日指标接口和本地表的 `customer_id` 一致 |
| `customerName` | string | 客户账号名称（Google Ads 的 `descriptive_name`） |
| `managerId` | string \| null | 所属经理账户 ID，也是同步查询该客户时使用的经理（`login-customer-id`）。数据源只配置了单个客户账号、没有经理时为 `null` |
| `managerName` | string \| null | 经理账户名称；没有经理时为 `null` |

- 按 `customerId` 升序。
- 只返回启用（`ENABLED`）的客户账号；已取消、暂停的账号和子经理账户不返回。
- 同一客户账号挂在多个经理下时只返回一行，经理取配置顺序中的第一个（与同步实际使用的经理一致）。

### 缓存规则

| 情况 | 行为 |
| --- | --- |
| 当天第一次请求 | 查询 Google Ads API（约 1～2 秒），成功后缓存 |
| 当天后续请求 | 直接返回缓存（毫秒级） |
| 过了 UTC+8 零点 | 下一次请求重新查询 |
| `?refresh=1` | 重新查询并覆盖缓存 |
| 任一经理查询失败 | 返回错误，**不写缓存**，下次请求重试，不会缓存残缺列表 |
| 并发请求 | 共用同一次上游查询 |

缓存在应用进程内存中，应用重启或多实例部署时，每个实例当天各查询一次。

### 调用示例

```bash
curl 'http://localhost:3100/api/v1/google-ads-accounts'
curl 'http://localhost:3100/api/v1/google-ads-accounts?refresh=1'
```

### 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 503 | `GOOGLE_ADS_NOT_CONFIGURED` | Google Ads 数据源没有配置账户，或 ADC 凭证初始化失败 |
| 502 | `GOOGLE_ADS_QUERY_FAILED` | 某个经理账户查询失败（无权限、API 错误等），`retryable: true`，信息已脱敏 |
| 500 | `INTERNAL_ERROR` | 数据库异常等 |

### 实测记录（2026-12-16，本地 dev :3100，真实 Google Ads API）

| 请求 | 结果 | 耗时 |
| --- | --- | --- |
| 当天第一次 | 3 个客户账号（上面的示例即实际返回） | 2.5 s（含 dev 首次编译） |
| 第二次 | 命中缓存，结果相同 | 14 ms |
| `?refresh=1` | 重新查询 | 1.7 s |

单测：`tests/google-ads-accounts-api.test.ts`（多经理、过滤非启用与子经理、当天缓存、跨日失效、refresh、并发共用、失败不缓存、未配置、单账户模式，9 例）。

---

## 典型对接流程（decision ← cause）

1. `GET /api/v1/public/campaigns` 拉取全量 Campaign，取 `name` / `externalCampaignId`；需要知道有哪些 Google Ads 客户账号及所属经理时调接口 10（`GET /api/v1/google-ads-accounts`）；
2. 组装 `campaigns: [{ name } 或 { externalId }]` 调 `POST /api/v1/daily-metrics-google` 查聚合日指标，或调 `POST /api/v1/daily-metrics-google-detail` 查逐账户逐计划每日明细（两者响应行键 `campaignNetwork` 均按名/外部键回匹配；明细接口 `to` 可省略，默认查到今天）；需要关键词/素材/搜索词粒度时调接口 6/7/8（`daily-metrics-google-keyword-detail` / `daily-metrics-google-asset-detail` / `daily-metrics-google-searchkey-detail`），需要每日目标 CPA（tCPA）时调接口 9（`daily-metrics-google-tcpa-detail`），入参与 `campaignNetwork` 规则同上；
3. 需要调整目标/告警阈值时 `POST /api/v1/public/campaigns/:id` 写回 `goal` / `gap`。

*原接口文档基于 2026-12-02 源码核对生成；第 5 节已于 2026-12-04 精简为指标名称及中文名称契约；第 1/2 节已于 2026-12-04 按真实同步数据实测并更新示例（事件值口径 `all_conversions`，事件键形 `action_name(action_aliasname)`，见第 2 节末实测记录）；第 6/7 节于 2026-12-04 新增（关键词/素材明细直查，列规格复用 `KEYWORD_COLUMNS` / `ASSET_COLUMNS`）；第 9 节于 2026-12-08 新增（Campaign tCPA 明细直查，列规格复用 `TCPA_COLUMNS`）；第 10 节于 2026-12-16 新增（可用经理账户与客户账号列表，Google Ads API 实时查询 + 当天缓存）。日指标唯一来源为 `pt-ai-cause/lib/server/integrations/google-ads-sync.ts` 的 `GOOGLE_ADS_METRICS`（关键词/素材为同文件 `KEYWORD_COLUMNS` / `ASSET_COLUMNS`），字段变更以源码为准。*