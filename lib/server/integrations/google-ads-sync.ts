/**
 * Google Ads 投放数据同步 —— API → 本地 PG → 语义层（可复用核心模块）
 *
 * 粒度：日 × 客户账户 × Campaign（每天每个 Campaign 一条，3 列主键）。
 * 字段集经活体 GAQL 探针验证（v26，2026-12-01）：50 列尽可能全量保留 —— 账户/Campaign 属性、
 * 花费（micros 原值 + 币种单位）、转化（conversions/all_conversions 双口径）、互动/视频/可见性/
 * 无效点击/搜索与展示份额。v26 不识别 campaign.start_date/end_date、metrics.video_views，
 * 已改用 campaign.start_date_time/end_date_time、metrics.video_trueview_views。
 *
 * 调用方（与 adjust-sync 同一约定，项目无常驻定时器，由外部 cron 驱动）：
 * - `scripts/sync-google-ads-data.ts`（CLI 手动/外部 cron 直跑，支持 --days / --from+--to）
 * - `POST /api/v1/syncs/google-ads`（服务内触发，如：
 *   `0 10 * * * curl -X POST http://localhost:3100/api/v1/syncs/google-ads`，
 *   不带参数时：全部表拉账户时区的昨日，日报表与事件表另外重拉前七天（见 buildSyncPasses）；幂等可重跑）
 *
 * 链路：
 * 1. 读取已注册数据源「Google Ads」config（customerId / loginCustomerId / loginCustomerIds，init-google-ads-source.ts 注册）
 * 2. 账户发现：配置经理账户时，逐个经理动态枚举其下全部启用投放客户账号（多经理见 loginCustomerIds，
 *    新增客户账号无需改配置），每个客户账号经其所属经理（login-customer-id）查询；同一客户出现在多个经理下时取首个；
 *    单个经理枚举失败记为告警、不阻断其他经理。直接授权的客户账号（directCustomerIds，不在经理下）逐个读取、
 *    不带经理查询。两者都没配、仅配置 customerId 时同步该单账户。
 *    「昨日」按各账户自己的时区计算，避免跨日错位
 * 3. 建表（幂等）：data.google_ads_daily_metrics，PK(stat_date, customer_id, campaign_id)；
 *    data.google_ads_daily_event_metrics，PK(stat_date, customer_id, campaign_id, action)；
 *    线上由 Prisma 迁移 20261201105000_google_ads_daily_metrics / 20261204100000_google_ads_daily_event_metrics
 *    建表（db:deploy），本模块 ensureTable 为同构 DDL 兜底（开发/CLI 直跑无需先迁移）
 * 4. 按天分块 GAQL `FROM campaign WHERE segments.date = 'YYYY-MM-DD'`（v26 固定页 10000 行，
 *    nextPageToken 翻页；429/5xx/网络异常指数退避重试）→ 幂等 upsert；
 *    每日先落日报表，再按 segments.conversion_action 分段拉**全部转化动作**的
 *    conversions / all_conversions（事件会持续新增，不枚举固定动作），落事件表
 *    data.google_ads_daily_event_metrics（action/action_name/action_aliasname 快照）；
 *    再拉关键词（keyword_view → data.google_ads_daily_keyword_metrics）与素材
 *    （ad_group_ad_asset_view / asset_group_asset / video 三来源 → data.google_ads_daily_asset_metrics），
 *    两表均只落当日有展示的行（迁移 20261205100000_google_ads_keyword_asset_metrics）；
 *    最后拉搜索词（search_term_view：搜索词×触发关键词，criterion_id 对齐关键词表；
 *    campaign_search_term_view：PMax 搜索词 → data.google_ads_daily_searchkey_metrics，
 *    迁移 20261208100000_google_ads_searchkey_metrics）；最后拉 Campaign 目标 CPA
 *    （FROM campaign 的 metrics.average_target_cpa_micros → data.google_ads_daily_campaign_tcpa_metrics，
 *    迁移 20261208110000_google_ads_campaign_tcpa_metrics）；最后拉 Campaign 预算
 *    （FROM campaign 的 campaign_budget.* 为当前值，结合 change_event 近 30 天预算变更倒推各日预算
 *    → data.google_ads_daily_campaign_budget_metrics，迁移 20261216100000_google_ads_campaign_budget_metrics）。
 *    options.tables 可只同步部分表（回补省配额）
 * 5. 挂载 Google Ads 语义层（7 个语义模型 + 口径指标定义，见 google-ads-semantic.ts，幂等）
 *
 * 依赖：.env GOOGLE_APPLICATION_CREDENTIALS（服务端 ADC，与连接器共用）+ DATABASE_URL；
 *       账户 ID 来自 cause.data_sources 的 Google Ads 源 config，不另设环境变量。
 * 口径：金额为账户币种；rate/share/percentage 为 0~1 比例；conversions 可含小数归因信用；
 *       无指标日由 Google 省略（不补零行）。单日失败不阻断整批回补（记 warning 续跑）。
 */
import { prisma } from "@/lib/db";
import { computeBackoffMs } from "@/lib/server/connectors/api-cache";
import { parseRetryAfterMs } from "@/lib/server/connectors/api";
import { GoogleAdsCustomerIdSchema, googleAdsDirectIds, googleAdsError, googleAdsManagerIds } from "@/lib/server/connectors/google-ads";
import { CATEGORY_LABELS } from "@/lib/server/connectors/google-ads-conversion-info";

const API_ROOT = "https://googleads.googleapis.com/v26";
export const TABLE = "data.google_ads_daily_metrics";
export const EVENT_TABLE = "data.google_ads_daily_event_metrics";
/** 单页查询超时（日报查询实测数秒，留足余量） */
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 3;
/** 翻页安全上限（v26 固定 10000 行/页，50 页 = 50 万行/日，远超单账户 Campaign 数） */
const MAX_PAGES = 50;
const BATCH = 200;

/**
 * 本地列 ← GAQL 字段路径 + 落库转换（顺序 = INSERT 列顺序：3 主键维在前）。
 * dim=主键文本，text=属性文本，int=BIGINT 计数（Math.round），
 * micros=上游 micros ÷1e6 落 NUMERIC（金额，账户币种），num=NUMERIC（转化数/比例，原样）。
 * cost 与 cost_micros、budget_amount 与 budget_amount_micros 同源双列：原值保精度、单位列便于分析。
 */
const COLUMN_SOURCES: ReadonlyArray<{ col: string; field: string; kind: "dim" | "text" | "int" | "micros" | "num" }> = [
  { col: "stat_date", field: "segments.date", kind: "dim" },
  { col: "customer_id", field: "customer.id", kind: "dim" },
  { col: "campaign_id", field: "campaign.id", kind: "dim" },
  { col: "customer_name", field: "customer.descriptive_name", kind: "text" },
  { col: "currency_code", field: "customer.currency_code", kind: "text" },
  { col: "time_zone", field: "customer.time_zone", kind: "text" },
  { col: "campaign_name", field: "campaign.name", kind: "text" },
  { col: "campaign_status", field: "campaign.status", kind: "text" },
  { col: "advertising_channel_type", field: "campaign.advertising_channel_type", kind: "text" },
  { col: "advertising_channel_sub_type", field: "campaign.advertising_channel_sub_type", kind: "text" },
  { col: "bidding_strategy_type", field: "campaign.bidding_strategy_type", kind: "text" },
  { col: "campaign_start_date_time", field: "campaign.start_date_time", kind: "text" },
  { col: "campaign_end_date_time", field: "campaign.end_date_time", kind: "text" },
  { col: "budget_amount_micros", field: "campaign_budget.amount_micros", kind: "int" },
  { col: "budget_amount", field: "campaign_budget.amount_micros", kind: "micros" },
  { col: "impressions", field: "metrics.impressions", kind: "int" },
  { col: "clicks", field: "metrics.clicks", kind: "int" },
  { col: "cost_micros", field: "metrics.cost_micros", kind: "int" },
  { col: "cost", field: "metrics.cost_micros", kind: "micros" },
  { col: "ctr", field: "metrics.ctr", kind: "num" },
  { col: "average_cpc", field: "metrics.average_cpc", kind: "micros" },
  { col: "average_cpm", field: "metrics.average_cpm", kind: "micros" },
  { col: "interactions", field: "metrics.interactions", kind: "int" },
  { col: "interaction_rate", field: "metrics.interaction_rate", kind: "num" },
  { col: "engagements", field: "metrics.engagements", kind: "int" },
  { col: "conversions", field: "metrics.conversions", kind: "num" },
  { col: "conversions_value", field: "metrics.conversions_value", kind: "num" },
  { col: "all_conversions", field: "metrics.all_conversions", kind: "num" },
  { col: "all_conversions_value", field: "metrics.all_conversions_value", kind: "num" },
  { col: "cross_device_conversions", field: "metrics.cross_device_conversions", kind: "num" },
  { col: "view_through_conversions", field: "metrics.view_through_conversions", kind: "int" },
  { col: "cost_per_conversion", field: "metrics.cost_per_conversion", kind: "micros" },
  { col: "cost_per_all_conversions", field: "metrics.cost_per_all_conversions", kind: "micros" },
  { col: "value_per_conversion", field: "metrics.value_per_conversion", kind: "num" },
  { col: "value_per_all_conversions", field: "metrics.value_per_all_conversions", kind: "num" },
  { col: "video_trueview_views", field: "metrics.video_trueview_views", kind: "int" },
  { col: "invalid_clicks", field: "metrics.invalid_clicks", kind: "int" },
  { col: "invalid_click_rate", field: "metrics.invalid_click_rate", kind: "num" },
  { col: "active_view_impressions", field: "metrics.active_view_impressions", kind: "int" },
  { col: "active_view_measurable_impressions", field: "metrics.active_view_measurable_impressions", kind: "int" },
  { col: "active_view_measurability", field: "metrics.active_view_measurability", kind: "num" },
  { col: "absolute_top_impression_percentage", field: "metrics.absolute_top_impression_percentage", kind: "num" },
  { col: "top_impression_percentage", field: "metrics.top_impression_percentage", kind: "num" },
  { col: "search_impression_share", field: "metrics.search_impression_share", kind: "num" },
  { col: "search_budget_lost_impression_share", field: "metrics.search_budget_lost_impression_share", kind: "num" },
  { col: "search_rank_lost_impression_share", field: "metrics.search_rank_lost_impression_share", kind: "num" },
  { col: "search_click_share", field: "metrics.search_click_share", kind: "num" },
  { col: "content_impression_share", field: "metrics.content_impression_share", kind: "num" },
  { col: "content_budget_lost_impression_share", field: "metrics.content_budget_lost_impression_share", kind: "num" },
  { col: "content_rank_lost_impression_share", field: "metrics.content_rank_lost_impression_share", kind: "num" },
];
/** 主键维度列数（前 3 列为 ON CONFLICT 目标） */
const DIM_COUNT = 3;
const INSERT_COLS = COLUMN_SOURCES.map((c) => c.col);
/** GAQL 字段集（同源双列去重；导出供测试核对） */
export const GOOGLE_ADS_SYNC_FIELDS = [...new Set(COLUMN_SOURCES.map((c) => c.field))];

/**
 * 事件表列（顺序 = INSERT 列顺序：4 主键维在前）。
 * action 为转化动作 ID（从 segments.conversion_action 资源名末段解析），
 * action_name / action_aliasname 为动作名与类别中文别称快照（类别映射见 CATEGORY_LABELS）。
 */
const EVENT_INSERT_COLS = ["stat_date", "customer_id", "campaign_id", "action", "campaign_name", "action_name", "action_aliasname", "conversions", "all_conversions"] as const;
/** 事件表主键维度列数（前 4 列为 ON CONFLICT 目标） */
const EVENT_DIM_COUNT = 4;

// ─── 关键词表 / 素材表列规格（唯一来源：GAQL 字段集、落库转换、兜底 DDL 均由此派生） ──────
// 与 prisma/migrations/20261205100000_google_ads_keyword_asset_metrics 同构，改列须两边同步
// （tests/google-ads-sync.test.ts 逐列核对迁移文件，漂移即失败）。

/** criterion：从资源名 customers/X/adGroupCriteria/{adGroupId}~{criterionId} 解析关键词 criterion_id（主键维） */
type ColKind = "dim" | "text" | "int" | "micros" | "num" | "criterion";
/** 列规格：col 本地列名、kind 落库转换、type 建表类型（不含列名） */
export interface SyncColumnSpec { col: string; kind: ColKind; type: string }

const SQL_DATE_PK = "DATE NOT NULL";
const SQL_TEXT_PK = "TEXT NOT NULL";
const SQL_TEXT_PK_EMPTY = "TEXT NOT NULL DEFAULT ''";
const SQL_TEXT = "TEXT NOT NULL DEFAULT ''";
const SQL_INT = "INTEGER NOT NULL DEFAULT 0";
const SQL_BIGINT = "BIGINT NOT NULL DEFAULT 0";
const SQL_MONEY = "NUMERIC(18,6) NOT NULL DEFAULT 0";
const SQL_CONV = "NUMERIC(18,4) NOT NULL DEFAULT 0";
const SQL_RATE = "NUMERIC(12,8) NOT NULL DEFAULT 0";

export const KEYWORD_TABLE = "data.google_ads_daily_keyword_metrics";
export const ASSET_TABLE = "data.google_ads_daily_asset_metrics";

/** 关键词表（keyword_view）：列 ← GAQL 字段（顺序 = INSERT 列顺序：5 主键维在前） */
export const KEYWORD_COLUMNS: ReadonlyArray<SyncColumnSpec & { field: string }> = [
  { col: "stat_date", field: "segments.date", kind: "dim", type: SQL_DATE_PK },
  { col: "customer_id", field: "customer.id", kind: "dim", type: SQL_TEXT_PK },
  { col: "campaign_id", field: "campaign.id", kind: "dim", type: SQL_TEXT_PK },
  { col: "ad_group_id", field: "ad_group.id", kind: "dim", type: SQL_TEXT_PK },
  { col: "criterion_id", field: "ad_group_criterion.criterion_id", kind: "dim", type: SQL_TEXT_PK },
  { col: "currency_code", field: "customer.currency_code", kind: "text", type: SQL_TEXT },
  { col: "campaign_name", field: "campaign.name", kind: "text", type: SQL_TEXT },
  { col: "advertising_channel_type", field: "campaign.advertising_channel_type", kind: "text", type: SQL_TEXT },
  { col: "ad_group_name", field: "ad_group.name", kind: "text", type: SQL_TEXT },
  { col: "ad_group_status", field: "ad_group.status", kind: "text", type: SQL_TEXT },
  { col: "keyword_text", field: "ad_group_criterion.keyword.text", kind: "text", type: SQL_TEXT },
  { col: "match_type", field: "ad_group_criterion.keyword.match_type", kind: "text", type: SQL_TEXT },
  { col: "criterion_status", field: "ad_group_criterion.status", kind: "text", type: SQL_TEXT },
  { col: "quality_score", field: "ad_group_criterion.quality_info.quality_score", kind: "int", type: SQL_INT },
  { col: "creative_quality_score", field: "ad_group_criterion.quality_info.creative_quality_score", kind: "text", type: SQL_TEXT },
  { col: "post_click_quality_score", field: "ad_group_criterion.quality_info.post_click_quality_score", kind: "text", type: SQL_TEXT },
  { col: "search_predicted_ctr", field: "ad_group_criterion.quality_info.search_predicted_ctr", kind: "text", type: SQL_TEXT },
  { col: "historical_quality_score", field: "metrics.historical_quality_score", kind: "int", type: SQL_INT },
  { col: "effective_cpc_bid", field: "ad_group_criterion.effective_cpc_bid_micros", kind: "micros", type: SQL_MONEY },
  { col: "impressions", field: "metrics.impressions", kind: "int", type: SQL_BIGINT },
  { col: "clicks", field: "metrics.clicks", kind: "int", type: SQL_BIGINT },
  { col: "cost_micros", field: "metrics.cost_micros", kind: "int", type: SQL_BIGINT },
  { col: "cost", field: "metrics.cost_micros", kind: "micros", type: SQL_MONEY },
  { col: "ctr", field: "metrics.ctr", kind: "num", type: SQL_RATE },
  { col: "average_cpc", field: "metrics.average_cpc", kind: "micros", type: SQL_MONEY },
  { col: "interactions", field: "metrics.interactions", kind: "int", type: SQL_BIGINT },
  { col: "conversions", field: "metrics.conversions", kind: "num", type: SQL_CONV },
  { col: "conversions_value", field: "metrics.conversions_value", kind: "num", type: SQL_CONV },
  { col: "all_conversions", field: "metrics.all_conversions", kind: "num", type: SQL_CONV },
  { col: "all_conversions_value", field: "metrics.all_conversions_value", kind: "num", type: SQL_CONV },
  { col: "view_through_conversions", field: "metrics.view_through_conversions", kind: "int", type: SQL_BIGINT },
  { col: "cost_per_conversion", field: "metrics.cost_per_conversion", kind: "micros", type: SQL_MONEY },
  { col: "search_impression_share", field: "metrics.search_impression_share", kind: "num", type: SQL_RATE },
  { col: "search_rank_lost_impression_share", field: "metrics.search_rank_lost_impression_share", kind: "num", type: SQL_RATE },
  { col: "absolute_top_impression_percentage", field: "metrics.absolute_top_impression_percentage", kind: "num", type: SQL_RATE },
  { col: "top_impression_percentage", field: "metrics.top_impression_percentage", kind: "num", type: SQL_RATE },
];
const KEYWORD_DIM_COUNT = 5;

/**
 * 素材表三个上游来源（粒度不同，统一落一表，source 列区分）：
 * - AD_ASSET：ad_group_ad_asset_view（Search RSA 文案 / Demand Gen / App / Display）
 * - ASSET_GROUP：asset_group_asset（Performance Max，无广告组/广告）
 * - VIDEO：video（Video 广告系列不在 ad_group_ad_asset_view 内；该资源也会返回 Demand Gen 行，
 *   已由 AD_ASSET 覆盖，故查询限定 advertising_channel_type = 'VIDEO' 防重复）
 */
export const ASSET_SOURCES = ["AD_ASSET", "ASSET_GROUP", "VIDEO"] as const;
export type AssetSource = (typeof ASSET_SOURCES)[number];

const ASSET_FROM: Record<AssetSource, { resource: string; extraWhere: string }> = {
  AD_ASSET: { resource: "ad_group_ad_asset_view", extraWhere: "" },
  ASSET_GROUP: { resource: "asset_group_asset", extraWhere: "" },
  VIDEO: { resource: "video", extraWhere: " AND campaign.advertising_channel_type = 'VIDEO'" },
};

/** 三来源共有的指标字段（v26 活体探针验证：三资源均可选） */
const ASSET_COMMON_METRICS = {
  impressions: "metrics.impressions",
  clicks: "metrics.clicks",
  cost: "metrics.cost_micros",
  ctr: "metrics.ctr",
  engagements: "metrics.engagements",
  conversions: "metrics.conversions",
  conversions_value: "metrics.conversions_value",
  all_conversions: "metrics.all_conversions",
  all_conversions_value: "metrics.all_conversions_value",
  view_through_conversions: "metrics.view_through_conversions",
  video_trueview_views: "metrics.video_trueview_views",
} as const;
const ALL_SOURCES = (field: string): Record<AssetSource, string> => ({ AD_ASSET: field, ASSET_GROUP: field, VIDEO: field });

/**
 * 素材表列规格：src 为各来源取值 —— GAQL 字段路径，或 "=" 前缀的常量；某来源缺省 = 该来源无此字段（落默认值）。
 * 顺序 = INSERT 列顺序：9 主键维在前。
 */
export const ASSET_COLUMNS: ReadonlyArray<SyncColumnSpec & { src: Partial<Record<AssetSource, string>> }> = [
  { col: "stat_date", kind: "dim", type: SQL_DATE_PK, src: ALL_SOURCES("segments.date") },
  { col: "customer_id", kind: "dim", type: SQL_TEXT_PK, src: ALL_SOURCES("customer.id") },
  { col: "campaign_id", kind: "dim", type: SQL_TEXT_PK, src: ALL_SOURCES("campaign.id") },
  { col: "source", kind: "dim", type: SQL_TEXT_PK, src: { AD_ASSET: "=AD_ASSET", ASSET_GROUP: "=ASSET_GROUP", VIDEO: "=VIDEO" } },
  { col: "ad_group_id", kind: "dim", type: SQL_TEXT_PK_EMPTY, src: { AD_ASSET: "ad_group.id", VIDEO: "ad_group.id" } },
  { col: "asset_group_id", kind: "dim", type: SQL_TEXT_PK_EMPTY, src: { ASSET_GROUP: "asset_group.id" } },
  { col: "ad_id", kind: "dim", type: SQL_TEXT_PK_EMPTY, src: { AD_ASSET: "ad_group_ad.ad.id", VIDEO: "ad_group_ad.ad.id" } },
  // VIDEO 来源无素材 ID：记 YouTube 视频 ID
  { col: "asset_id", kind: "dim", type: SQL_TEXT_PK, src: { AD_ASSET: "asset.id", ASSET_GROUP: "asset.id", VIDEO: "video.id" } },
  { col: "field_type", kind: "dim", type: SQL_TEXT_PK, src: { AD_ASSET: "ad_group_ad_asset_view.field_type", ASSET_GROUP: "asset_group_asset.field_type", VIDEO: "=YOUTUBE_VIDEO" } },
  { col: "currency_code", kind: "text", type: SQL_TEXT, src: ALL_SOURCES("customer.currency_code") },
  { col: "campaign_name", kind: "text", type: SQL_TEXT, src: ALL_SOURCES("campaign.name") },
  { col: "advertising_channel_type", kind: "text", type: SQL_TEXT, src: ALL_SOURCES("campaign.advertising_channel_type") },
  { col: "ad_group_name", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "ad_group.name", VIDEO: "ad_group.name" } },
  { col: "asset_group_name", kind: "text", type: SQL_TEXT, src: { ASSET_GROUP: "asset_group.name" } },
  { col: "ad_type", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "ad_group_ad.ad.type", VIDEO: "ad_group_ad.ad.type" } },
  { col: "ad_name", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "ad_group_ad.ad.name", VIDEO: "ad_group_ad.ad.name" } },
  { col: "asset_type", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "asset.type", ASSET_GROUP: "asset.type", VIDEO: "=YOUTUBE_VIDEO" } },
  { col: "asset_name", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "asset.name", ASSET_GROUP: "asset.name" } },
  { col: "asset_text", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "asset.text_asset.text", ASSET_GROUP: "asset.text_asset.text" } },
  { col: "image_url", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "asset.image_asset.full_size.url", ASSET_GROUP: "asset.image_asset.full_size.url" } },
  { col: "image_width", kind: "int", type: SQL_INT, src: { AD_ASSET: "asset.image_asset.full_size.width_pixels", ASSET_GROUP: "asset.image_asset.full_size.width_pixels" } },
  { col: "image_height", kind: "int", type: SQL_INT, src: { AD_ASSET: "asset.image_asset.full_size.height_pixels", ASSET_GROUP: "asset.image_asset.full_size.height_pixels" } },
  { col: "youtube_video_id", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "asset.youtube_video_asset.youtube_video_id", ASSET_GROUP: "asset.youtube_video_asset.youtube_video_id", VIDEO: "video.id" } },
  { col: "youtube_video_title", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "asset.youtube_video_asset.youtube_video_title", ASSET_GROUP: "asset.youtube_video_asset.youtube_video_title", VIDEO: "video.title" } },
  { col: "video_duration_millis", kind: "int", type: SQL_BIGINT, src: { VIDEO: "video.duration_millis" } },
  { col: "asset_source", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "ad_group_ad_asset_view.source", ASSET_GROUP: "asset_group_asset.source" } },
  { col: "pinned_field", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "ad_group_ad_asset_view.pinned_field" } },
  { col: "performance_label", kind: "text", type: SQL_TEXT, src: { AD_ASSET: "ad_group_ad_asset_view.performance_label" } },
  { col: "primary_status", kind: "text", type: SQL_TEXT, src: { ASSET_GROUP: "asset_group_asset.primary_status" } },
  { col: "impressions", kind: "int", type: SQL_BIGINT, src: ALL_SOURCES(ASSET_COMMON_METRICS.impressions) },
  { col: "clicks", kind: "int", type: SQL_BIGINT, src: ALL_SOURCES(ASSET_COMMON_METRICS.clicks) },
  { col: "cost_micros", kind: "int", type: SQL_BIGINT, src: ALL_SOURCES(ASSET_COMMON_METRICS.cost) },
  { col: "cost", kind: "micros", type: SQL_MONEY, src: ALL_SOURCES(ASSET_COMMON_METRICS.cost) },
  { col: "ctr", kind: "num", type: SQL_RATE, src: ALL_SOURCES(ASSET_COMMON_METRICS.ctr) },
  // video 资源不支持 metrics.interactions（探针实测 PROHIBITED_METRIC）
  { col: "interactions", kind: "int", type: SQL_BIGINT, src: { AD_ASSET: "metrics.interactions", ASSET_GROUP: "metrics.interactions" } },
  { col: "engagements", kind: "int", type: SQL_BIGINT, src: ALL_SOURCES(ASSET_COMMON_METRICS.engagements) },
  { col: "conversions", kind: "num", type: SQL_CONV, src: ALL_SOURCES(ASSET_COMMON_METRICS.conversions) },
  { col: "conversions_value", kind: "num", type: SQL_CONV, src: ALL_SOURCES(ASSET_COMMON_METRICS.conversions_value) },
  { col: "all_conversions", kind: "num", type: SQL_CONV, src: ALL_SOURCES(ASSET_COMMON_METRICS.all_conversions) },
  { col: "all_conversions_value", kind: "num", type: SQL_CONV, src: ALL_SOURCES(ASSET_COMMON_METRICS.all_conversions_value) },
  { col: "view_through_conversions", kind: "int", type: SQL_BIGINT, src: ALL_SOURCES(ASSET_COMMON_METRICS.view_through_conversions) },
  { col: "video_trueview_views", kind: "int", type: SQL_BIGINT, src: ALL_SOURCES(ASSET_COMMON_METRICS.video_trueview_views) },
  { col: "video_quartile_p25_rate", kind: "num", type: SQL_RATE, src: { VIDEO: "metrics.video_quartile_p25_rate" } },
  { col: "video_quartile_p50_rate", kind: "num", type: SQL_RATE, src: { VIDEO: "metrics.video_quartile_p50_rate" } },
  { col: "video_quartile_p75_rate", kind: "num", type: SQL_RATE, src: { VIDEO: "metrics.video_quartile_p75_rate" } },
  { col: "video_quartile_p100_rate", kind: "num", type: SQL_RATE, src: { VIDEO: "metrics.video_quartile_p100_rate" } },
];
const ASSET_DIM_COUNT = 9;

// ─── 搜索词表列规格（与 prisma/migrations/20261208100000_google_ads_searchkey_metrics 同构） ──────

export const SEARCHKEY_TABLE = "data.google_ads_daily_searchkey_metrics";

/**
 * 搜索词表两个上游来源（v26 活体探针验证，2026-12-08）：
 * - KEYWORD：search_term_view（Search 广告系列）。每行 = 搜索词 × 触发它的关键词，
 *   segments.keyword.ad_group_criterion 解析出 criterion_id，与关键词表主键对齐可直接关联
 * - PMAX：campaign_search_term_view（Performance Max，无关键词，只到 Campaign 级）。
 *   该资源也返回 Search 广告系列行（与 KEYWORD 重复），故限定 PERFORMANCE_MAX
 */
export const SEARCHKEY_SOURCES = ["KEYWORD", "PMAX"] as const;
export type SearchkeySource = (typeof SEARCHKEY_SOURCES)[number];

const SEARCHKEY_FROM: Record<SearchkeySource, { resource: string; extraWhere: string }> = {
  KEYWORD: { resource: "search_term_view", extraWhere: "" },
  PMAX: { resource: "campaign_search_term_view", extraWhere: " AND campaign.advertising_channel_type = 'PERFORMANCE_MAX'" },
};
const BOTH_SOURCES = (field: string): Record<SearchkeySource, string> => ({ KEYWORD: field, PMAX: field });

/**
 * 搜索词表列规格（src 语义同素材表：字段路径 / "=" 常量 / 缺省落默认值）。顺序 = INSERT 列顺序：9 主键维在前。
 * 主键含 search_term_match_type：同一搜索词 × 关键词可按不同匹配方式各出一行（实测 12-02 有 23 组），
 * match_source 实测由 match_type 决定，一并入主键防上游拆分导致批内主键冲突。
 */
export const SEARCHKEY_COLUMNS: ReadonlyArray<SyncColumnSpec & { src: Partial<Record<SearchkeySource, string>> }> = [
  { col: "stat_date", kind: "dim", type: SQL_DATE_PK, src: BOTH_SOURCES("segments.date") },
  { col: "customer_id", kind: "dim", type: SQL_TEXT_PK, src: BOTH_SOURCES("customer.id") },
  { col: "campaign_id", kind: "dim", type: SQL_TEXT_PK, src: BOTH_SOURCES("campaign.id") },
  { col: "source", kind: "dim", type: SQL_TEXT_PK, src: { KEYWORD: "=KEYWORD", PMAX: "=PMAX" } },
  { col: "ad_group_id", kind: "dim", type: SQL_TEXT_PK_EMPTY, src: { KEYWORD: "ad_group.id" } },
  { col: "criterion_id", kind: "criterion", type: SQL_TEXT_PK_EMPTY, src: { KEYWORD: "segments.keyword.ad_group_criterion" } },
  { col: "search_term", kind: "dim", type: SQL_TEXT_PK, src: { KEYWORD: "search_term_view.search_term", PMAX: "campaign_search_term_view.search_term" } },
  { col: "search_term_match_type", kind: "dim", type: SQL_TEXT_PK_EMPTY, src: { KEYWORD: "segments.search_term_match_type" } },
  { col: "search_term_match_source", kind: "dim", type: SQL_TEXT_PK_EMPTY, src: BOTH_SOURCES("segments.search_term_match_source") },
  { col: "currency_code", kind: "text", type: SQL_TEXT, src: BOTH_SOURCES("customer.currency_code") },
  { col: "campaign_name", kind: "text", type: SQL_TEXT, src: BOTH_SOURCES("campaign.name") },
  { col: "advertising_channel_type", kind: "text", type: SQL_TEXT, src: BOTH_SOURCES("campaign.advertising_channel_type") },
  { col: "ad_group_name", kind: "text", type: SQL_TEXT, src: { KEYWORD: "ad_group.name" } },
  { col: "keyword_text", kind: "text", type: SQL_TEXT, src: { KEYWORD: "segments.keyword.info.text" } },
  { col: "keyword_match_type", kind: "text", type: SQL_TEXT, src: { KEYWORD: "segments.keyword.info.match_type" } },
  { col: "search_term_status", kind: "text", type: SQL_TEXT, src: { KEYWORD: "search_term_view.status" } },
  { col: "impressions", kind: "int", type: SQL_BIGINT, src: BOTH_SOURCES("metrics.impressions") },
  { col: "clicks", kind: "int", type: SQL_BIGINT, src: BOTH_SOURCES("metrics.clicks") },
  { col: "cost_micros", kind: "int", type: SQL_BIGINT, src: BOTH_SOURCES("metrics.cost_micros") },
  { col: "cost", kind: "micros", type: SQL_MONEY, src: BOTH_SOURCES("metrics.cost_micros") },
  { col: "ctr", kind: "num", type: SQL_RATE, src: BOTH_SOURCES("metrics.ctr") },
  { col: "average_cpc", kind: "micros", type: SQL_MONEY, src: BOTH_SOURCES("metrics.average_cpc") },
  { col: "interactions", kind: "int", type: SQL_BIGINT, src: BOTH_SOURCES("metrics.interactions") },
  { col: "conversions", kind: "num", type: SQL_CONV, src: BOTH_SOURCES("metrics.conversions") },
  { col: "conversions_value", kind: "num", type: SQL_CONV, src: BOTH_SOURCES("metrics.conversions_value") },
  { col: "all_conversions", kind: "num", type: SQL_CONV, src: BOTH_SOURCES("metrics.all_conversions") },
  { col: "all_conversions_value", kind: "num", type: SQL_CONV, src: BOTH_SOURCES("metrics.all_conversions_value") },
  { col: "view_through_conversions", kind: "int", type: SQL_BIGINT, src: BOTH_SOURCES("metrics.view_through_conversions") },
];
const SEARCHKEY_DIM_COUNT = 9;

// ─── Campaign 目标 CPA（tCPA）日表列规格（与 prisma/migrations/20261208110000_google_ads_campaign_tcpa_metrics 同构） ──

export const TCPA_TABLE = "data.google_ads_daily_campaign_tcpa_metrics";

/**
 * tCPA 日表（FROM campaign，v26 活体探针验证，2026-12-08）。
 * 历史 tCPA 唯一可靠来源是 metrics.average_target_cpa_micros（按天、仅 Campaign 级，ad_group 级查询被 API 拒绝）：
 * - 覆盖两种设置位置：campaign.target_cpa（TARGET_CPA 出价）与 campaign.maximize_conversions.target_cpa_micros
 *   （尽可能提高转化次数 + 目标 CPA），无需按出价类型分别取字段
 * - 当天改过目标时为当日流量加权平均（如 11-09 13:55 由 19 调到 19.5，当日 19.337）
 * - 回溯深度与报表一致（实测可到 2025-04），而 campaign.*.target_cpa_micros 只是当前快照、
 *   change_event 只保留 30 天，均不能用于历史回补
 * 只落当日实际有 tCPA 的行（GAQL 过滤 average_target_cpa_micros > 0）：CPM/点击出价、
 * 或只开「尽可能提高转化次数」未设目标的 Campaign 不入表。附当日花费/转化与实际 CPA 便于对比。
 * bidding_strategy_type / campaign_status 为同步当时快照（非当日值）。
 */
export const TCPA_COLUMNS: ReadonlyArray<SyncColumnSpec & { field: string }> = [
  { col: "stat_date", field: "segments.date", kind: "dim", type: SQL_DATE_PK },
  { col: "customer_id", field: "customer.id", kind: "dim", type: SQL_TEXT_PK },
  { col: "campaign_id", field: "campaign.id", kind: "dim", type: SQL_TEXT_PK },
  { col: "currency_code", field: "customer.currency_code", kind: "text", type: SQL_TEXT },
  { col: "campaign_name", field: "campaign.name", kind: "text", type: SQL_TEXT },
  { col: "campaign_status", field: "campaign.status", kind: "text", type: SQL_TEXT },
  { col: "advertising_channel_type", field: "campaign.advertising_channel_type", kind: "text", type: SQL_TEXT },
  { col: "bidding_strategy_type", field: "campaign.bidding_strategy_type", kind: "text", type: SQL_TEXT },
  { col: "average_target_cpa_micros", field: "metrics.average_target_cpa_micros", kind: "int", type: SQL_BIGINT },
  { col: "average_target_cpa", field: "metrics.average_target_cpa_micros", kind: "micros", type: SQL_MONEY },
  { col: "impressions", field: "metrics.impressions", kind: "int", type: SQL_BIGINT },
  { col: "clicks", field: "metrics.clicks", kind: "int", type: SQL_BIGINT },
  { col: "cost_micros", field: "metrics.cost_micros", kind: "int", type: SQL_BIGINT },
  { col: "cost", field: "metrics.cost_micros", kind: "micros", type: SQL_MONEY },
  { col: "conversions", field: "metrics.conversions", kind: "num", type: SQL_CONV },
  { col: "conversions_value", field: "metrics.conversions_value", kind: "num", type: SQL_CONV },
  { col: "all_conversions", field: "metrics.all_conversions", kind: "num", type: SQL_CONV },
  { col: "cost_per_conversion", field: "metrics.cost_per_conversion", kind: "micros", type: SQL_MONEY },
];
const TCPA_DIM_COUNT = 3;

// ─── Campaign 预算日表列规格（与 prisma/migrations/20261216100000_google_ads_campaign_budget_metrics 同构） ──

export const BUDGET_TABLE = "data.google_ads_daily_campaign_budget_metrics";
/** 预算变更记录（change_event）只保留 30 天：查询起点取账户时区今天往前 29 天（留 1 天余量） */
export const BUDGET_HISTORY_DAYS = 29;

/**
 * Campaign 预算日表（FROM campaign 按天分段 + campaign_budget 属性，v26 活体探针验证，2026-12-16）。
 * 关键口径：campaign_budget.* 是**查询当时的当前值**，按 segments.date 查过去日期也返回今天的预算
 * （实测 XC-PMAX-Xmas 12-03 实际 $5,000，API 对任意日期都返回当前的 $4,000）。
 * 因此当日预算由「当前值 + change_event 预算变更记录倒推」得到：
 * - 变更记录只保留 30 天，近 30 天内的日期可精确还原（budget_amount_source = change_history）；
 * - 更早的日期只能取变更窗口起点的值（之前若改过预算无法得知），记为 estimated。
 * 每日同步昨日数据时，预算即为精确值；回补历史时注意 source 列。
 * 一天内多次调整时取当日结束时的预算，budget_change_count 记当日调整次数。
 * 预算名称 / 周期 / 投放方式 / 共享 / 推荐预算等其余属性为同步当时快照。
 * 只落当日有投放数据的 Campaign（与日报表一致，Google 省略无指标日）。
 * budget_utilization = 当日花费 / 当日预算（仅 DAILY 周期且预算 > 0；共享预算按整笔预算算，仅供参考）。
 * field 为空串的列为派生列（不进 GAQL），在 budgetRowToValues 中计算。
 */
export const BUDGET_COLUMNS: ReadonlyArray<SyncColumnSpec & { field: string }> = [
  { col: "stat_date", field: "segments.date", kind: "dim", type: SQL_DATE_PK },
  { col: "customer_id", field: "customer.id", kind: "dim", type: SQL_TEXT_PK },
  { col: "campaign_id", field: "campaign.id", kind: "dim", type: SQL_TEXT_PK },
  { col: "currency_code", field: "customer.currency_code", kind: "text", type: SQL_TEXT },
  { col: "campaign_name", field: "campaign.name", kind: "text", type: SQL_TEXT },
  { col: "campaign_status", field: "campaign.status", kind: "text", type: SQL_TEXT },
  { col: "advertising_channel_type", field: "campaign.advertising_channel_type", kind: "text", type: SQL_TEXT },
  { col: "bidding_strategy_type", field: "campaign.bidding_strategy_type", kind: "text", type: SQL_TEXT },
  { col: "budget_id", field: "campaign_budget.id", kind: "text", type: SQL_TEXT },
  { col: "budget_name", field: "campaign_budget.name", kind: "text", type: SQL_TEXT },
  { col: "budget_status", field: "campaign_budget.status", kind: "text", type: SQL_TEXT },
  { col: "budget_period", field: "campaign_budget.period", kind: "text", type: SQL_TEXT },
  { col: "budget_type", field: "campaign_budget.type", kind: "text", type: SQL_TEXT },
  { col: "budget_delivery_method", field: "campaign_budget.delivery_method", kind: "text", type: SQL_TEXT },
  { col: "budget_explicitly_shared", field: "campaign_budget.explicitly_shared", kind: "text", type: SQL_TEXT },
  { col: "budget_reference_count", field: "campaign_budget.reference_count", kind: "int", type: SQL_INT },
  { col: "budget_amount_micros", field: "campaign_budget.amount_micros", kind: "int", type: SQL_BIGINT },
  { col: "budget_amount", field: "campaign_budget.amount_micros", kind: "micros", type: SQL_MONEY },
  { col: "budget_amount_source", field: "", kind: "text", type: SQL_TEXT },
  { col: "budget_change_count", field: "", kind: "int", type: SQL_INT },
  { col: "total_budget_amount_micros", field: "campaign_budget.total_amount_micros", kind: "int", type: SQL_BIGINT },
  { col: "total_budget_amount", field: "campaign_budget.total_amount_micros", kind: "micros", type: SQL_MONEY },
  { col: "recommended_budget_amount_micros", field: "campaign_budget.recommended_budget_amount_micros", kind: "int", type: SQL_BIGINT },
  { col: "recommended_budget_amount", field: "campaign_budget.recommended_budget_amount_micros", kind: "micros", type: SQL_MONEY },
  { col: "impressions", field: "metrics.impressions", kind: "int", type: SQL_BIGINT },
  { col: "clicks", field: "metrics.clicks", kind: "int", type: SQL_BIGINT },
  { col: "cost_micros", field: "metrics.cost_micros", kind: "int", type: SQL_BIGINT },
  { col: "cost", field: "metrics.cost_micros", kind: "micros", type: SQL_MONEY },
  { col: "conversions", field: "metrics.conversions", kind: "num", type: SQL_CONV },
  { col: "budget_utilization", field: "", kind: "num", type: SQL_RATE },
  { col: "search_budget_lost_impression_share", field: "metrics.search_budget_lost_impression_share", kind: "num", type: SQL_RATE },
  { col: "search_budget_lost_top_impression_share", field: "metrics.search_budget_lost_top_impression_share", kind: "num", type: SQL_RATE },
  { col: "content_budget_lost_impression_share", field: "metrics.content_budget_lost_impression_share", kind: "num", type: SQL_RATE },
];
const BUDGET_DIM_COUNT = 3;

/** 可选同步的表（默认全部；回补单表时用 tables 限定，节省 API 配额） */
export const SYNC_TABLE_KEYS = ["daily", "event", "keyword", "asset", "searchkey", "tcpa", "budget"] as const;
export type SyncTableKey = (typeof SYNC_TABLE_KEYS)[number];

/** 每日同步时重拉多天的表：Google 会在之后几天补回转化、修正花费，只拉一次会停在次日早上的旧值 */
export const REFRESH_TABLES: readonly SyncTableKey[] = ["daily", "event"];
/** 上述两表每日同步覆盖的天数（含昨日，即 -7d:-1d） */
export const REFRESH_DAYS = 7;

/** 语义模型指标定义（唯一来源：语义层挂载与 daily-metrics-google 直查接口共用，改口径只改这里） */
export interface GoogleAdsMetricDef { id: string; name: string; column: string; agg: "sum" | "avg"; unit: string; description: string }
export const GOOGLE_ADS_METRICS: GoogleAdsMetricDef[] = [
  { id: "impressions", name: "展示量", column: "impressions", agg: "sum", unit: "次", description: "广告展示数" },
  { id: "clicks", name: "点击量", column: "clicks", agg: "sum", unit: "次", description: "广告点击数" },
  { id: "cost", name: "广告花费", column: "cost", agg: "sum", unit: "账户币种", description: "账户币种花费（cost_micros ÷ 1e6，币种见 currency_code 列）" },
  { id: "conversions", name: "转化数", column: "conversions", agg: "sum", unit: "次", description: "计入「转化」列的转化数（可含小数归因信用，回传有延迟）" },
  { id: "conversions_value", name: "转化价值", column: "conversions_value", agg: "sum", unit: "账户币种", description: "计入「转化」列的转化价值" },
  { id: "all_conversions", name: "全部转化数", column: "all_conversions", agg: "sum", unit: "次", description: "全部转化（含未计入「转化」列的动作）" },
  { id: "all_conversions_value", name: "全部转化价值", column: "all_conversions_value", agg: "sum", unit: "账户币种", description: "全部转化价值" },
  { id: "cross_device_conversions", name: "跨设备转化", column: "cross_device_conversions", agg: "sum", unit: "次", description: "跨设备归因转化数" },
  { id: "view_through_conversions", name: "浏览转化", column: "view_through_conversions", agg: "sum", unit: "次", description: "浏览归因转化数" },
  { id: "interactions", name: "互动数", column: "interactions", agg: "sum", unit: "次", description: "主要用户互动数（点击/视频互动等）" },
  { id: "engagements", name: "互动量（Engagements）", column: "engagements", agg: "sum", unit: "次", description: "互动广告互动数" },
  { id: "video_trueview_views", name: "视频观看数", column: "video_trueview_views", agg: "sum", unit: "次", description: "TrueView 视频观看数" },
  { id: "invalid_clicks", name: "无效点击", column: "invalid_clicks", agg: "sum", unit: "次", description: "Google 判定的无效点击数" },
  { id: "active_view_impressions", name: "可见展示", column: "active_view_impressions", agg: "sum", unit: "次", description: "Active View 可见展示数" },
  { id: "ctr", name: "点击率（CTR）", column: "ctr", agg: "avg", unit: "%", description: "点击/展示（0~1 比例，跨行汇总建议用 SUM(clicks)/SUM(impressions)）" },
  { id: "average_cpc", name: "平均CPC", column: "average_cpc", agg: "avg", unit: "账户币种", description: "平均每次点击费用（账户币种）" },
  { id: "average_cpm", name: "平均CPM", column: "average_cpm", agg: "avg", unit: "账户币种", description: "千次展示费用（账户币种；跨行汇总建议 SUM(cost)/SUM(impressions)*1000）" },
  { id: "budget_amount", name: "Campaign 日预算", column: "budget_amount", agg: "avg", unit: "账户币种", description: "Campaign 日预算快照（账户币种）；跨日求和会重复计数，建议按单日查询或取 avg/max" },
  { id: "interaction_rate", name: "互动率", column: "interaction_rate", agg: "avg", unit: "%", description: "互动/展示（0~1 比例，行均值为近似；精确值用 SUM(interactions)/SUM(impressions)）" },
  { id: "cost_per_conversion", name: "CPA（单次转化成本）", column: "cost_per_conversion", agg: "avg", unit: "账户币种", description: "花费/转化（Google 官方 CPA 口径，锚定「转化」列；行均值为近似，精确值用 SUM(cost)/SUM(conversions)）" },
  { id: "cost_per_all_conversions", name: "单次全部转化成本", column: "cost_per_all_conversions", agg: "avg", unit: "账户币种", description: "花费/全部转化（所有转化口径，非官方 CPA；行均值为近似，精确值用 SUM(cost)/SUM(all_conversions)）" },
  { id: "value_per_conversion", name: "单次转化价值", column: "value_per_conversion", agg: "avg", unit: "账户币种", description: "转化价值/转化（行均值为近似；精确值用 SUM(conversions_value)/SUM(conversions)）" },
  { id: "value_per_all_conversions", name: "单次全部转化价值", column: "value_per_all_conversions", agg: "avg", unit: "账户币种", description: "全部转化价值/全部转化（行均值为近似）" },
  { id: "invalid_click_rate", name: "无效点击率", column: "invalid_click_rate", agg: "avg", unit: "%", description: "无效点击/点击（0~1 比例，行均值为近似；精确值用 SUM(invalid_clicks)/SUM(clicks)）" },
  { id: "active_view_measurable_impressions", name: "可见可衡量展示", column: "active_view_measurable_impressions", agg: "sum", unit: "次", description: "Active View 可衡量展示数" },
  { id: "active_view_measurability", name: "展示可衡量率", column: "active_view_measurability", agg: "avg", unit: "%", description: "可衡量展示/展示（0~1 比例，行均值为近似）" },
  { id: "absolute_top_impression_percentage", name: "绝对首位展示占比", column: "absolute_top_impression_percentage", agg: "avg", unit: "%", description: "展示在绝对首位的比例（0~1，行均值为近似；搜索广告系列适用）" },
  { id: "top_impression_percentage", name: "首位展示占比", column: "top_impression_percentage", agg: "avg", unit: "%", description: "展示在任意首位的比例（0~1，行均值为近似；搜索广告系列适用）" },
  { id: "search_impression_share", name: "搜索展示份额", column: "search_impression_share", agg: "avg", unit: "%", description: "搜索展示/符合条件展示（0~1，行均值为近似；App 广告系列无值落 0）" },
  { id: "search_budget_lost_impression_share", name: "搜索预算错失份额", column: "search_budget_lost_impression_share", agg: "avg", unit: "%", description: "因预算错失的搜索展示份额（0~1，行均值为近似）" },
  { id: "search_rank_lost_impression_share", name: "搜索排名错失份额", column: "search_rank_lost_impression_share", agg: "avg", unit: "%", description: "因广告排名错失的搜索展示份额（0~1，行均值为近似）" },
  { id: "search_click_share", name: "搜索点击份额", column: "search_click_share", agg: "avg", unit: "%", description: "实际点击/预估符合条件点击（0~1，行均值为近似）" },
  { id: "content_impression_share", name: "展示网络展示份额", column: "content_impression_share", agg: "avg", unit: "%", description: "展示网络展示份额（0~1，行均值为近似）" },
  { id: "content_budget_lost_impression_share", name: "展示网络预算错失份额", column: "content_budget_lost_impression_share", agg: "avg", unit: "%", description: "因预算错失的展示网络展示份额（0~1，行均值为近似）" },
  { id: "content_rank_lost_impression_share", name: "展示网络排名错失份额", column: "content_rank_lost_impression_share", agg: "avg", unit: "%", description: "因广告排名错失的展示网络展示份额（0~1，行均值为近似）" },
];

/** 同步配置错误（数据源未注册/缺账户 ID/经理账户等，调用方映射为 503） */
export class GoogleAdsSyncConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleAdsSyncConfigError";
  }
}

export interface GoogleAdsSyncOptions {
  /** 回补天数，对所选的全部表生效；缺省（且未给 from/to）为每日同步：全部表拉昨日，日报与事件表重拉前七天 */
  days?: number;
  /** 绝对区间起（YYYY-MM-DD，含端点，账户时区）；与 to 同时提供时优先于 days */
  from?: string;
  /** 绝对区间止（YYYY-MM-DD，含端点）；须与 from 同时提供 */
  to?: string;
  /** 只同步这些表（缺省全部七张）；回补单表时限定，避免重拉其余表浪费 API 配额 */
  tables?: readonly SyncTableKey[];
  /** 只同步这些客户账号（10 位 ID，须在自动发现的账户内）；缺省全部。新增账号回补历史时限定，避免重拉其他账号 */
  accounts?: readonly string[];
  /** 进度日志回调（CLI / API 各自的输出通道） */
  onLog?: (message: string) => void;
}

export interface GoogleAdsSyncAccountResult {
  customerId: string;
  customerName: string;
  currencyCode: string;
  timeZone: string;
  /** 本账户本次 upsert 行数（日报表） */
  upserted: number;
  /** 本账户本次事件表 upsert 行数 */
  eventUpserted: number;
  /** 本账户本次关键词表 upsert 行数 */
  keywordUpserted: number;
  /** 本账户本次素材表 upsert 行数（三来源合计） */
  assetUpserted: number;
  /** 本账户本次搜索词表 upsert 行数（KEYWORD + PMAX 合计） */
  searchkeyUpserted: number;
  /** 本账户本次 tCPA 日表 upsert 行数 */
  tcpaUpserted: number;
  /** 本账户本次预算日表 upsert 行数 */
  budgetUpserted: number;
  /** 本账户重试后仍失败的日期 */
  failedDays: string[];
}

export interface GoogleAdsSyncResult {
  ok: boolean;
  /** 整体回补窗口（相对 -Nd:-1d 或绝对 from:to，各账户时区口径） */
  datePeriod: string;
  /** 每日同步时，日报与事件表在 datePeriod 之外另行重拉的窗口（-7d:-2d）；指定了日期范围时无此项 */
  refreshPeriod?: string;
  /** 各客户账户同步明细（经理模式下为其下全部启用投放账户） */
  accounts: GoogleAdsSyncAccountResult[];
  /** 本次 upsert 行数（各分块累加，日报表） */
  upserted: number;
  /** 本次事件表 upsert 行数（各分块累加） */
  eventUpserted: number;
  /** 本次关键词表 upsert 行数（各分块累加） */
  keywordUpserted: number;
  /** 本次素材表 upsert 行数（各分块累加，三来源合计） */
  assetUpserted: number;
  /** 本次搜索词表 upsert 行数（各分块累加，两来源合计） */
  searchkeyUpserted: number;
  /** 本次 tCPA 日表 upsert 行数（各分块累加） */
  tcpaUpserted: number;
  /** 本次预算日表 upsert 行数（各分块累加） */
  budgetUpserted: number;
  /** 分块（账户×天）总数 */
  chunks: number;
  /** 重试后仍失败、已跳过的分块（customerId:date，可单独重跑） */
  failedDays: string[];
  /** 区间无数据等合法跳过原因 */
  skipped?: string;
  /** 非阻断预警（单日分块失败等） */
  warnings: string[];
  /** 同步后库内汇总（验证） */
  totals?: { days: number; rows: number; campaigns: number; clicks: number; cost: number; conversions: number };
}

// ─── 纯函数（可单测） ─────────────────────────────────────────────────────────

const ABS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 指定时刻在账户时区的日历日期（YYYY-MM-DD） */
export function dateInTimeZone(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** 纯日期字符串减 N 天（按 UTC 午夜运算，不涉时区换算） */
function minusDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * 计算同步日期列表（旧→新）：绝对区间 [from,to] 优先，否则账户时区「今日往前 N 天」（-Nd:-1d）。
 * 上游 segments.date 按账户时区解释，故「昨日」必须用账户时区计算，避免本地/UTC 跨日错位。
 */
export function buildSyncDates(options: { days?: number; from?: string; to?: string }, timeZone: string, now = new Date()): string[] {
  const useRange = options.from !== undefined || options.to !== undefined;
  if (useRange) {
    const { from, to } = options;
    if (!from || !to || !ABS_DATE_RE.test(from) || !ABS_DATE_RE.test(to)) throw new Error("from 与 to 必须同时提供且为 YYYY-MM-DD");
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to}T00:00:00Z`);
    if (Number.isNaN(start) || Number.isNaN(end)) throw new Error(`非法日期（无法解析）：from=${from} to=${to}`);
    if (start > end) throw new Error(`起始日期 ${from} 晚于结束日期 ${to}`);
    if ((end - start) / 86_400_000 >= 400) throw new Error("单次回补最多 400 天");
    const dates: string[] = [];
    for (let t = start; t <= end; t += 86_400_000) dates.push(new Date(t).toISOString().slice(0, 10));
    return dates;
  }
  const days = Math.max(1, Math.floor(options.days ?? 1));
  if (days > 400) throw new Error("单次回补最多 400 天");
  const today = dateInTimeZone(now, timeZone);
  const dates: string[] = [];
  for (let i = days; i >= 1; i--) dates.push(minusDays(today, i));
  return dates;
}

/** 一轮同步：这些表 × 这些日期 */
export interface SyncPass { tables: Set<SyncTableKey>; dates: string[] }

/**
 * 拆分同步轮次。
 * - 指定了 days 或 from/to：只有一轮，所选的表都按该范围拉取。
 * - 都没指定（每日同步）：第一轮所选的表都拉昨日；第二轮只对日报与事件表重拉更早的六天，合计正好前七天。
 *   第二轮放在所有账户的昨日之后，配额不足或中断时，优先保证昨日数据完整。
 */
export function buildSyncPasses(options: Pick<GoogleAdsSyncOptions, "days" | "from" | "to" | "tables">, timeZone: string, now = new Date()): SyncPass[] {
  const tables = new Set<SyncTableKey>(options.tables?.length ? options.tables : SYNC_TABLE_KEYS);
  const passes: SyncPass[] = [{ tables, dates: buildSyncDates(options, timeZone, now) }];
  if (options.days === undefined && options.from === undefined && options.to === undefined) {
    const refresh = REFRESH_TABLES.filter((t) => tables.has(t));
    if (refresh.length) passes.push({ tables: new Set(refresh), dates: buildSyncDates({ days: REFRESH_DAYS }, timeZone, now).slice(0, -1) });
  }
  return passes;
}

/** 组装单日 GAQL（无 LIMIT：v26 固定页 10000 行，靠 nextPageToken 翻页取全） */
export function buildDailyQuery(date: string): string {
  if (!ABS_DATE_RE.test(date)) throw new Error(`非法日期（需 YYYY-MM-DD）：${date}`);
  return `SELECT ${GOOGLE_ADS_SYNC_FIELDS.join(", ")} FROM campaign WHERE segments.date = '${date}'`;
}

/** 单日事件转化 GAQL：按转化动作分段取全部动作的 conversions / all_conversions（事件持续新增，不枚举固定动作） */
export function buildEventQuery(date: string): string {
  if (!ABS_DATE_RE.test(date)) throw new Error(`非法日期（需 YYYY-MM-DD）：${date}`);
  return `SELECT segments.date, customer.id, campaign.id, campaign.name, segments.conversion_action, segments.conversion_action_name, segments.conversion_action_category, metrics.conversions, metrics.all_conversions FROM campaign WHERE segments.date = '${date}'`;
}

/** GAQL 字段路径 → 响应对象取值（snake_case 段转 camelCase，如 metrics.cost_micros → metrics.costMicros） */
function fieldValue(row: Record<string, unknown>, field: string): unknown {
  let cur: unknown = row;
  for (const part of field.split(".")) {
    const key = part.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/**
 * 事件分段行 → 事件表落库值数组（顺序 = EVENT_INSERT_COLS）。
 * action 从资源名末段解析；主键维（日期/账户/计划/动作）缺失的行返回 null 剔除。
 * aliasname 仅翻译 Google 类别枚举（CATEGORY_LABELS），不按动作 ID 或名称推断业务含义。
 */
export function eventRowToValues(row: Record<string, unknown>): unknown[] | null {
  const date = String(fieldValue(row, "segments.date") ?? "");
  const customerId = String(fieldValue(row, "customer.id") ?? "");
  const campaignId = String(fieldValue(row, "campaign.id") ?? "");
  const resource = String(fieldValue(row, "segments.conversion_action") ?? "");
  const action = resource.match(/\/conversionActions\/(\d+)$/)?.[1] ?? "";
  if (!date || !customerId || !campaignId || !action) return null;
  const num = (field: string) => {
    const n = Number(fieldValue(row, field) ?? 0);
    return Number.isFinite(n) ? n : 0;
  };
  const category = String(fieldValue(row, "segments.conversion_action_category") ?? "");
  return [
    date, customerId, campaignId, action,
    String(fieldValue(row, "campaign.name") ?? ""),
    String(fieldValue(row, "segments.conversion_action_name") ?? ""),
    CATEGORY_LABELS[category] ?? "未知",
    num("metrics.conversions"),
    num("metrics.all_conversions"),
  ];
}

/** 单值落库转换（缺失指标记 0，属性缺失记空串；int 四舍五入，micros ÷1e6） */
function convertValue(raw: unknown, kind: ColKind): unknown {
  if (kind === "dim" || kind === "text") return String(raw ?? "");
  // adGroupCriteria 资源名末段为 {adGroupId}~{criterionId}，取 ~ 后部分；格式不符记空串（由主键必填校验剔除）
  if (kind === "criterion") return String(raw ?? "").match(/\/adGroupCriteria\/\d+~(\d+)$/)?.[1] ?? "";
  const n = Number(raw ?? 0);
  const v = Number.isFinite(n) ? n : 0;
  if (kind === "int") return Math.round(v);
  if (kind === "micros") return v / 1_000_000;
  return v;
}

/** GAQL 响应行 → 按 COLUMN_SOURCES 顺序的落库值数组（缺失指标记 0，属性缺失记空串） */
export function rowToValues(row: Record<string, unknown>): unknown[] {
  return COLUMN_SOURCES.map(({ field, kind }) => convertValue(fieldValue(row, field), kind));
}

/** 关键词表 GAQL 字段集（同源双列去重） */
export const KEYWORD_SYNC_FIELDS = [...new Set(KEYWORD_COLUMNS.map((c) => c.field))];

/**
 * 单日关键词 GAQL（keyword_view，仅当日有展示的关键词：零展示行占绝大多数，实测 1896 行中仅 96 行有展示）。
 * 转化按互动日期归因，零展示日不会有该关键词的转化，过滤不丢转化。
 */
export function buildKeywordQuery(date: string): string {
  if (!ABS_DATE_RE.test(date)) throw new Error(`非法日期（需 YYYY-MM-DD）：${date}`);
  return `SELECT ${KEYWORD_SYNC_FIELDS.join(", ")} FROM keyword_view WHERE segments.date = '${date}' AND metrics.impressions > 0`;
}

/** 关键词行 → 落库值（主键维缺失返回 null 剔除） */
export function keywordRowToValues(row: Record<string, unknown>): unknown[] | null {
  const values = KEYWORD_COLUMNS.map(({ field, kind }) => convertValue(fieldValue(row, field), kind));
  return values.slice(0, KEYWORD_DIM_COUNT).every((v) => v !== "") ? values : null;
}

/** 多来源列规格（素材表 / 搜索词表共用）：src 为各来源的字段路径或 "=" 常量 */
type SourcedColumns<S extends string> = ReadonlyArray<SyncColumnSpec & { src: Partial<Record<S, string>> }>;

/** 某来源的 GAQL 字段集（跳过常量与该来源缺省列，去重） */
function sourcedFields<S extends string>(columns: SourcedColumns<S>, source: S): string[] {
  return [...new Set(columns.map((c) => c.src[source]).filter((f): f is string => !!f && !f.startsWith("=")))];
}

/** 多来源行 → 落库值（常量列取 "=" 后文本，来源缺省列落默认值）；required 列为空串返回 null 剔除 */
function sourcedRowToValues<S extends string>(columns: SourcedColumns<S>, source: S, row: Record<string, unknown>, required: readonly string[]): unknown[] | null {
  const values = columns.map(({ src, kind }) => {
    const spec = src[source];
    if (spec?.startsWith("=")) return convertValue(spec.slice(1), kind);
    return convertValue(spec ? fieldValue(row, spec) : undefined, kind);
  });
  return required.every((col) => values[columns.findIndex((c) => c.col === col)] !== "") ? values : null;
}

/** 某来源的素材 GAQL 字段集（跳过常量与该来源缺省列，去重） */
export function assetSyncFields(source: AssetSource): string[] {
  return sourcedFields(ASSET_COLUMNS, source);
}

/** 单日某来源素材 GAQL（仅当日有展示的行；VIDEO 限定 Video 广告系列防与 AD_ASSET 重复） */
export function buildAssetQuery(source: AssetSource, date: string): string {
  if (!ABS_DATE_RE.test(date)) throw new Error(`非法日期（需 YYYY-MM-DD）：${date}`);
  const { resource, extraWhere } = ASSET_FROM[source];
  return `SELECT ${assetSyncFields(source).join(", ")} FROM ${resource} WHERE segments.date = '${date}' AND metrics.impressions > 0${extraWhere}`;
}

/**
 * 素材行 → 落库值（顺序 = ASSET_COLUMNS）。常量列取 "=" 后文本，来源缺省列落默认值；
 * 必填主键维（日期/账户/计划/来源/素材/素材位）缺失返回 null 剔除（容器类主键维允许空串）。
 */
export function assetRowToValues(source: AssetSource, row: Record<string, unknown>): unknown[] | null {
  return sourcedRowToValues(ASSET_COLUMNS, source, row, ["stat_date", "customer_id", "campaign_id", "source", "asset_id", "field_type"]);
}

/** 某来源的搜索词 GAQL 字段集 */
export function searchkeySyncFields(source: SearchkeySource): string[] {
  return sourcedFields(SEARCHKEY_COLUMNS, source);
}

/** 单日某来源搜索词 GAQL（仅当日有展示的行；PMAX 限定 Performance Max 防与 KEYWORD 重复） */
export function buildSearchkeyQuery(source: SearchkeySource, date: string): string {
  if (!ABS_DATE_RE.test(date)) throw new Error(`非法日期（需 YYYY-MM-DD）：${date}`);
  const { resource, extraWhere } = SEARCHKEY_FROM[source];
  return `SELECT ${searchkeySyncFields(source).join(", ")} FROM ${resource} WHERE segments.date = '${date}' AND metrics.impressions > 0${extraWhere}`;
}

/** 搜索词主键必填列：KEYWORD 来源须能关联到关键词（ad_group_id + criterion_id），PMAX 无关键词 */
const SEARCHKEY_REQUIRED: Record<SearchkeySource, readonly string[]> = {
  KEYWORD: ["stat_date", "customer_id", "campaign_id", "source", "ad_group_id", "criterion_id", "search_term"],
  PMAX: ["stat_date", "customer_id", "campaign_id", "source", "search_term"],
};

/** 搜索词行 → 落库值（顺序 = SEARCHKEY_COLUMNS；必填主键维缺失返回 null 剔除） */
export function searchkeyRowToValues(source: SearchkeySource, row: Record<string, unknown>): unknown[] | null {
  return sourcedRowToValues(SEARCHKEY_COLUMNS, source, row, SEARCHKEY_REQUIRED[source]);
}

/** tCPA 日表 GAQL 字段集（同源双列去重） */
export const TCPA_SYNC_FIELDS = [...new Set(TCPA_COLUMNS.map((c) => c.field))];

/** 单日 tCPA GAQL（仅当日实际有目标 CPA 的 Campaign） */
export function buildTcpaQuery(date: string): string {
  if (!ABS_DATE_RE.test(date)) throw new Error(`非法日期（需 YYYY-MM-DD）：${date}`);
  return `SELECT ${TCPA_SYNC_FIELDS.join(", ")} FROM campaign WHERE segments.date = '${date}' AND metrics.average_target_cpa_micros > 0`;
}

/** tCPA 行 → 落库值（顺序 = TCPA_COLUMNS）；主键维缺失或无目标 CPA（≤0）返回 null 剔除 */
export function tcpaRowToValues(row: Record<string, unknown>): unknown[] | null {
  const values = TCPA_COLUMNS.map(({ field, kind }) => convertValue(fieldValue(row, field), kind));
  if (!values.slice(0, TCPA_DIM_COUNT).every((v) => v !== "")) return null;
  return Number(values[TCPA_COLUMNS.findIndex((c) => c.col === "average_target_cpa_micros")]) > 0 ? values : null;
}

/** 预算日表 GAQL 字段集（派生列与同源双列去重） */
export const BUDGET_SYNC_FIELDS = [...new Set(BUDGET_COLUMNS.map((c) => c.field).filter(Boolean))];

/** 组装预算日表单日 GAQL：FROM campaign 按天分段（预算属性为当前值，由变更记录倒推当日值） */
export function buildBudgetQuery(date: string): string {
  if (!ABS_DATE_RE.test(date)) throw new Error(`非法日期（需 YYYY-MM-DD）：${date}`);
  return `SELECT ${BUDGET_SYNC_FIELDS.join(", ")} FROM campaign WHERE segments.date = '${date}'`;
}

/** 组装预算变更记录 GAQL（change_event：起点不得早于 30 天前，必须带 LIMIT，单次上限 10000） */
export function buildBudgetChangeQuery(from: string, to: string): string {
  if (!ABS_DATE_RE.test(from) || !ABS_DATE_RE.test(to)) throw new Error(`非法日期（需 YYYY-MM-DD）：${from} / ${to}`);
  return "SELECT change_event.change_date_time, change_event.change_resource_name, change_event.resource_change_operation, " +
    "change_event.old_resource, change_event.new_resource FROM change_event " +
    `WHERE change_event.change_date_time >= '${from}' AND change_event.change_date_time <= '${to} 23:59:59' ` +
    "AND change_event.change_resource_type = 'CAMPAIGN_BUDGET' ORDER BY change_event.change_date_time ASC LIMIT 10000";
}

/** 一次预算金额变更：预算资源名 + 变更时刻（账户时区）+ 变更前后金额（micros；新建时变更前为 null） */
export interface BudgetChange { budget: string; at: string; oldMicros: number | null; newMicros: number | null }

/** change_event 行 → 预算金额变更列表（只保留金额确有变化的记录，按时间升序） */
export function parseBudgetChanges(rows: Array<Record<string, unknown>>): BudgetChange[] {
  const micros = (v: unknown) => (v === undefined || v === null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  const out: BudgetChange[] = [];
  for (const row of rows) {
    const budget = String(fieldValue(row, "change_event.change_resource_name") ?? "");
    const at = String(fieldValue(row, "change_event.change_date_time") ?? "");
    if (!budget || !ABS_DATE_RE.test(at.slice(0, 10))) continue;
    const oldMicros = micros(fieldValue(row, "change_event.old_resource.campaign_budget.amount_micros"));
    const newMicros = micros(fieldValue(row, "change_event.new_resource.campaign_budget.amount_micros"));
    if (newMicros === null || oldMicros === newMicros) continue;
    out.push({ budget, at, oldMicros, newMicros });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * 倒推某预算在 date 当日结束时的金额（micros）。
 * 当前值往回撤销 date 之后的全部变更：取 date 之后第一次变更的「变更前金额」，没有则为当前值。
 * date 不早于变更窗口起点（historyStart）时为精确值（change_history），否则为估计值（estimated）。
 */
export function budgetOnDate(date: string, currentMicros: number, changes: readonly BudgetChange[], historyStart: string): {
  micros: number; source: "change_history" | "estimated"; changeCount: number;
} {
  const sorted = [...changes].sort((a, b) => a.at.localeCompare(b.at));
  const later = sorted.find((c) => c.at.slice(0, 10) > date);
  const micros = later ? later.oldMicros ?? later.newMicros ?? currentMicros : currentMicros;
  // 窗口内新建的预算没有变更前金额，无法精确还原新建前的值
  const exact = date >= historyStart && !(later && later.oldMicros === null);
  return { micros, source: exact ? "change_history" : "estimated", changeCount: sorted.filter((c) => c.at.slice(0, 10) === date).length };
}

/** 预算日表行 → 落库值（顺序 = BUDGET_COLUMNS）；主键维缺失或无预算返回 null 剔除。当日预算由变更记录倒推 */
export function budgetRowToValues(row: Record<string, unknown>, changesByBudget: ReadonlyMap<string, readonly BudgetChange[]>, historyStart: string): unknown[] | null {
  const values = BUDGET_COLUMNS.map(({ field, kind }) => convertValue(field ? fieldValue(row, field) : undefined, kind));
  if (!values.slice(0, BUDGET_DIM_COUNT).every((v) => v !== "")) return null;
  const at = (col: string) => BUDGET_COLUMNS.findIndex((c) => c.col === col);
  if (!values[at("budget_id")]) return null;
  const date = String(values[0]);
  // 与 change_event.change_resource_name 同格式：customers/{客户ID}/campaignBudgets/{预算ID}
  const resource = `customers/${String(values[1])}/campaignBudgets/${String(values[at("budget_id")])}`;
  const day = budgetOnDate(date, Number(values[at("budget_amount_micros")]), changesByBudget.get(resource) ?? [], historyStart);
  values[at("budget_amount_micros")] = day.micros;
  values[at("budget_amount")] = day.micros / 1_000_000;
  values[at("budget_amount_source")] = day.source;
  values[at("budget_change_count")] = day.changeCount;
  const costMicros = Number(values[at("cost_micros")]);
  values[at("budget_utilization")] = values[at("budget_period")] === "DAILY" && day.micros > 0 ? costMicros / day.micros : 0;
  return values;
}

/**
 * 批内主键查重：同一 INSERT ... ON CONFLICT 内主键重复会令整批报错。上游粒度实测唯一，
 * 若出现重复说明上游新增了拆分维度，抛错（该日记入 failedDays）而非静默丢行，便于发现后补主键。
 */
export function assertUniqueKeys(valueRows: unknown[][], dimCount: number, label: string): void {
  const seen = new Set<string>();
  for (const r of valueRows) {
    const key = JSON.stringify(r.slice(0, dimCount));
    if (seen.has(key)) throw new Error(`${label} 主键重复：${key}（上游粒度变化，需补充主键维度）`);
    seen.add(key);
  }
}

/** 由列规格生成兜底建表 DDL（与迁移同构；主键 = 前 dimCount 列） */
export function buildCreateTableSql(table: string, columns: ReadonlyArray<SyncColumnSpec>, dimCount: number): string {
  const width = Math.max(...columns.map((c) => c.col.length), "synced_at".length) + 1;
  const lines = [
    ...columns.map((c) => `  ${c.col.padEnd(width)}${c.type}`),
    `  ${"synced_at".padEnd(width)}TIMESTAMPTZ NOT NULL DEFAULT now()`,
    `  PRIMARY KEY (${columns.slice(0, dimCount).map((c) => c.col).join(", ")})`,
  ];
  return `CREATE TABLE IF NOT EXISTS ${table} (\n${lines.join(",\n")}\n)`;
}

/** 经理账户客户账号枚举 GAQL（level>0 为子账号；启用投放账户筛选在 selectSyncAccounts） */
const CLIENT_LIST_QUERY = "SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, customer_client.status, customer_client.level, customer_client.currency_code, customer_client.time_zone FROM customer_client WHERE customer_client.level > 0";

export interface SyncAccount {
  id: string;
  name: string;
  currencyCode: string;
  timeZone: string;
  /** 查询该账户时使用的经理账户（login-customer-id）；单账户配置时为空 */
  loginCustomerId?: string;
}

/** customer_client 行 → 同步账户列表：只留非经理、启用（status 缺省视为启用）、合法 10 位 ID，去重按 ID 排序 */
export function selectSyncAccounts(rows: Array<Record<string, unknown>>, loginCustomerId?: string): SyncAccount[] {
  const map = new Map<string, SyncAccount>();
  for (const row of rows) {
    const c = row.customerClient as { id?: string; descriptiveName?: string; manager?: boolean; status?: string; currencyCode?: string; timeZone?: string } | undefined;
    const id = String(c?.id ?? "");
    if (!/^\d{10}$/.test(id) || c?.manager) continue;
    if (c?.status && c.status !== "ENABLED") continue;
    map.set(id, { id, name: c?.descriptiveName ?? "", currencyCode: c?.currencyCode ?? "", timeZone: c?.timeZone || "UTC", ...(loginCustomerId ? { loginCustomerId } : {}) });
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** 合并多个经理下发现的账户：同一客户只保留首个经理的记录，结果按 ID 排序 */
export function mergeManagerAccounts(groups: SyncAccount[][]): SyncAccount[] {
  const map = new Map<string, SyncAccount>();
  for (const group of groups) for (const account of group) if (!map.has(account.id)) map.set(account.id, account);
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

const CUSTOMER_QUERY = "SELECT customer.id, customer.descriptive_name, customer.manager, customer.status, customer.currency_code, customer.time_zone FROM customer LIMIT 1";

/** 读取一个直接授权的客户账号（不带经理）；经理账户或已停用时抛错 */
export async function fetchDirectAccount(id: string, search: (customerId: string, loginCustomerId: string | undefined, query: string) => Promise<Array<Record<string, unknown>>> = googleAdsSearch): Promise<SyncAccount> {
  const rows = await search(id, undefined, CUSTOMER_QUERY);
  const c = rows[0]?.customer as { id?: string; descriptiveName?: string; manager?: boolean; status?: string; currencyCode?: string; timeZone?: string } | undefined;
  if (!c?.id) throw new Error("未返回账户信息");
  if (c.manager) throw new Error("是经理账户，应配置到 loginCustomerIds");
  if (c.status && c.status !== "ENABLED") throw new Error(`账户状态为 ${c.status}`);
  return { id, name: c.descriptiveName ?? "", currencyCode: c.currencyCode ?? "", timeZone: c.timeZone || "UTC" };
}

// ─── HTTP（google-auth-library ADC 直连：批量同步不经连接器模板/截断限制） ─────

let authPromise: Promise<InstanceType<typeof import("google-auth-library").GoogleAuth>> | undefined;
function getAuth() {
  if (!authPromise) {
    const pending = (async () => {
      const { GoogleAuth } = await import("google-auth-library");
      const auth = new GoogleAuth({
        scopes: ["https://www.googleapis.com/auth/adwords"],
        clientOptions: { transporterOptions: { retry: false, timeout: 15_000 } },
      });
      await auth.getClient();
      return auth;
    })();
    authPromise = pending;
    void pending.catch(() => { if (authPromise === pending) authPromise = undefined; });
  }
  return authPromise;
}

type SearchRow = Record<string, unknown>;

/**
 * 单页 googleAds:search：429/5xx 与网络层异常指数退避重试（优先遵循 Retry-After）；
 * 4xx（含 GAQL 校验错）经 googleAdsError 脱敏后抛出（不透传含凭证的 Gaxios 错误对象）。
 */
async function searchPage(auth: InstanceType<typeof import("google-auth-library").GoogleAuth>, customerId: string, loginCustomerId: string | undefined, query: string, pageToken?: string): Promise<{ rows: SearchRow[]; nextPageToken?: string }> {
  let lastErr: unknown;
  let retryAfterMs: number | undefined;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, computeBackoffMs(attempt - 1, retryAfterMs)));
    try {
      const res = await auth.request<{ results?: SearchRow[]; nextPageToken?: string }>({
        url: `${API_ROOT}/customers/${customerId}/googleAds:search`,
        method: "POST",
        data: { query, ...(pageToken ? { pageToken } : {}) },
        headers: loginCustomerId ? { "login-customer-id": loginCustomerId } : {},
        timeout: REQUEST_TIMEOUT_MS, retry: false,
        maxContentLength: 64 * 1024 * 1024,
      });
      return { rows: res.data.results ?? [], nextPageToken: res.data.nextPageToken };
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status;
      if (status !== undefined && status !== 429 && status < 500) {
        const failure = googleAdsError(error);
        throw new Error(`${failure.body.error}（HTTP ${failure.status}${failure.body.codes.length ? `，codes: ${failure.body.codes.join("/")}` : ""}）`);
      }
      retryAfterMs = parseRetryAfterMs((error as { response?: { headers?: Record<string, string> } }).response?.headers?.["retry-after"] ?? null);
      lastErr = error; // 429/5xx/网络层失败，退避后重试
    }
  }
  throw new Error(`googleAds:search 失败（已重试 ${MAX_RETRIES} 次）：${googleAdsError(lastErr).body.error}`);
}

/** 单日全量拉取（nextPageToken 翻页；超安全上限抛错防失控） */
async function searchAll(auth: InstanceType<typeof import("google-auth-library").GoogleAuth>, customerId: string, loginCustomerId: string | undefined, query: string): Promise<SearchRow[]> {
  const rows: SearchRow[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await searchPage(auth, customerId, loginCustomerId, query, pageToken);
    rows.push(...result.rows);
    if (!result.nextPageToken) return rows;
    pageToken = result.nextPageToken;
  }
  throw new Error(`单日结果超过 ${MAX_PAGES} 页安全上限，请缩小查询范围`);
}

/** 供其他模块复用的 GAQL 查询（ADC 认证 + 翻页 + 退避重试，错误已脱敏），如经理/客户账户列表接口 */
export async function googleAdsSearch(customerId: string, loginCustomerId: string | undefined, query: string): Promise<SearchRow[]> {
  const auth = await getAuth().catch((error: unknown) => {
    throw new GoogleAdsSyncConfigError(`ADC 认证初始化失败（检查 GOOGLE_APPLICATION_CREDENTIALS）：${googleAdsError(error).body.error}`);
  });
  return searchAll(auth, customerId, loginCustomerId, query);
}

// ─── 落库（建表 + 批量 upsert） ────────────────────────────────────────────────

/** 幂等建表（与 prisma/migrations/20261201105000_google_ads_daily_metrics 同构，改列须两边同步）；已存在则跳过 */
async function ensureTable(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      stat_date                            DATE NOT NULL,
      customer_id                          TEXT NOT NULL,
      campaign_id                          TEXT NOT NULL,
      customer_name                        TEXT NOT NULL DEFAULT '',
      currency_code                        TEXT NOT NULL DEFAULT '',
      time_zone                            TEXT NOT NULL DEFAULT '',
      campaign_name                        TEXT NOT NULL DEFAULT '',
      campaign_status                      TEXT NOT NULL DEFAULT '',
      advertising_channel_type             TEXT NOT NULL DEFAULT '',
      advertising_channel_sub_type         TEXT NOT NULL DEFAULT '',
      bidding_strategy_type                TEXT NOT NULL DEFAULT '',
      campaign_start_date_time             TEXT NOT NULL DEFAULT '',
      campaign_end_date_time               TEXT NOT NULL DEFAULT '',
      budget_amount_micros                 BIGINT NOT NULL DEFAULT 0,
      budget_amount                        NUMERIC(18,6) NOT NULL DEFAULT 0,
      impressions                          BIGINT NOT NULL DEFAULT 0,
      clicks                               BIGINT NOT NULL DEFAULT 0,
      cost_micros                          BIGINT NOT NULL DEFAULT 0,
      cost                                 NUMERIC(18,6) NOT NULL DEFAULT 0,
      ctr                                  NUMERIC(12,8) NOT NULL DEFAULT 0,
      average_cpc                          NUMERIC(18,6) NOT NULL DEFAULT 0,
      average_cpm                          NUMERIC(18,6) NOT NULL DEFAULT 0,
      interactions                         BIGINT NOT NULL DEFAULT 0,
      interaction_rate                     NUMERIC(12,8) NOT NULL DEFAULT 0,
      engagements                          BIGINT NOT NULL DEFAULT 0,
      conversions                          NUMERIC(18,4) NOT NULL DEFAULT 0,
      conversions_value                    NUMERIC(18,4) NOT NULL DEFAULT 0,
      all_conversions                      NUMERIC(18,4) NOT NULL DEFAULT 0,
      all_conversions_value                NUMERIC(18,4) NOT NULL DEFAULT 0,
      cross_device_conversions             NUMERIC(18,4) NOT NULL DEFAULT 0,
      view_through_conversions             BIGINT NOT NULL DEFAULT 0,
      cost_per_conversion                  NUMERIC(18,6) NOT NULL DEFAULT 0,
      cost_per_all_conversions             NUMERIC(18,6) NOT NULL DEFAULT 0,
      value_per_conversion                 NUMERIC(18,6) NOT NULL DEFAULT 0,
      value_per_all_conversions            NUMERIC(18,6) NOT NULL DEFAULT 0,
      video_trueview_views                 BIGINT NOT NULL DEFAULT 0,
      invalid_clicks                       BIGINT NOT NULL DEFAULT 0,
      invalid_click_rate                   NUMERIC(12,8) NOT NULL DEFAULT 0,
      active_view_impressions              BIGINT NOT NULL DEFAULT 0,
      active_view_measurable_impressions   BIGINT NOT NULL DEFAULT 0,
      active_view_measurability            NUMERIC(12,8) NOT NULL DEFAULT 0,
      absolute_top_impression_percentage   NUMERIC(12,8) NOT NULL DEFAULT 0,
      top_impression_percentage            NUMERIC(12,8) NOT NULL DEFAULT 0,
      search_impression_share              NUMERIC(12,8) NOT NULL DEFAULT 0,
      search_budget_lost_impression_share  NUMERIC(12,8) NOT NULL DEFAULT 0,
      search_rank_lost_impression_share    NUMERIC(12,8) NOT NULL DEFAULT 0,
      search_click_share                   NUMERIC(12,8) NOT NULL DEFAULT 0,
      content_impression_share             NUMERIC(12,8) NOT NULL DEFAULT 0,
      content_budget_lost_impression_share NUMERIC(12,8) NOT NULL DEFAULT 0,
      content_rank_lost_impression_share   NUMERIC(12,8) NOT NULL DEFAULT 0,
      synced_at                            TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (stat_date, customer_id, campaign_id)
    )
  `);
  // 事件列已迁至独立事件表（与迁移 20261204100000_google_ads_daily_event_metrics 同构），存量表删除
  await prisma.$executeRawUnsafe(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS firstdeposit_s2s`);
  await prisma.$executeRawUnsafe(`ALTER TABLE ${TABLE} DROP COLUMN IF EXISTS register_s2s`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadm_campaign ON ${TABLE}(campaign_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadm_customer ON ${TABLE}(customer_id)`);
}

/** 幂等建事件表（与 prisma/migrations/20261204100000_google_ads_daily_event_metrics 同构，改列须两边同步） */
async function ensureEventTable(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS ${EVENT_TABLE} (
      stat_date        DATE NOT NULL,
      customer_id      TEXT NOT NULL,
      campaign_id      TEXT NOT NULL,
      action           TEXT NOT NULL,
      campaign_name    TEXT NOT NULL DEFAULT '',
      action_name      TEXT NOT NULL DEFAULT '',
      action_aliasname TEXT NOT NULL DEFAULT '',
      conversions      NUMERIC(18,4) NOT NULL DEFAULT 0,
      all_conversions  NUMERIC(18,4) NOT NULL DEFAULT 0,
      synced_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (stat_date, customer_id, campaign_id, action)
    )
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadem_campaign ON ${EVENT_TABLE}(campaign_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadem_customer ON ${EVENT_TABLE}(customer_id)`);
}

/** 幂等建关键词表 + 素材表（DDL 由列规格生成，与迁移 20261205100000_google_ads_keyword_asset_metrics 同构） */
async function ensureKeywordAssetTables(): Promise<void> {
  await prisma.$executeRawUnsafe(buildCreateTableSql(KEYWORD_TABLE, KEYWORD_COLUMNS, KEYWORD_DIM_COUNT));
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadkm_campaign ON ${KEYWORD_TABLE}(campaign_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadkm_customer ON ${KEYWORD_TABLE}(customer_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadkm_keyword ON ${KEYWORD_TABLE}(keyword_text)`);
  await prisma.$executeRawUnsafe(buildCreateTableSql(ASSET_TABLE, ASSET_COLUMNS, ASSET_DIM_COUNT));
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadam_campaign ON ${ASSET_TABLE}(campaign_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadam_customer ON ${ASSET_TABLE}(customer_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadam_asset ON ${ASSET_TABLE}(asset_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadam_video ON ${ASSET_TABLE}(youtube_video_id)`);
}

/** 幂等建搜索词表（DDL 由列规格生成，与迁移 20261208100000_google_ads_searchkey_metrics 同构） */
async function ensureSearchkeyTable(): Promise<void> {
  await prisma.$executeRawUnsafe(buildCreateTableSql(SEARCHKEY_TABLE, SEARCHKEY_COLUMNS, SEARCHKEY_DIM_COUNT));
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadsk_campaign ON ${SEARCHKEY_TABLE}(campaign_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadsk_customer ON ${SEARCHKEY_TABLE}(customer_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadsk_keyword ON ${SEARCHKEY_TABLE}(ad_group_id, criterion_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadsk_term ON ${SEARCHKEY_TABLE}(search_term)`);
}

/** 幂等建预算日表（DDL 由列规格生成，与迁移 20261216100000_google_ads_campaign_budget_metrics 同构） */
async function ensureBudgetTable(): Promise<void> {
  await prisma.$executeRawUnsafe(buildCreateTableSql(BUDGET_TABLE, BUDGET_COLUMNS, BUDGET_DIM_COUNT));
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadbudget_campaign ON ${BUDGET_TABLE}(campaign_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadbudget_customer ON ${BUDGET_TABLE}(customer_id)`);
}

/** 幂等建 tCPA 日表（DDL 由列规格生成，与迁移 20261208110000_google_ads_campaign_tcpa_metrics 同构） */
async function ensureTcpaTable(): Promise<void> {
  await prisma.$executeRawUnsafe(buildCreateTableSql(TCPA_TABLE, TCPA_COLUMNS, TCPA_DIM_COUNT));
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadtcpa_campaign ON ${TCPA_TABLE}(campaign_id)`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_gadtcpa_customer ON ${TCPA_TABLE}(customer_id)`);
}

/** 批量幂等 upsert（ON CONFLICT 主键维 DO UPDATE 全指标/属性）；返回受影响行数 */
async function upsertBatch(table: string, cols: readonly string[], dimCount: number, valueRows: unknown[][]): Promise<number> {
  const colCount = cols.length;
  const insertCols = [...cols, "synced_at"].join(", ");
  const conflictCols = cols.slice(0, dimCount).join(", ");
  const updateSet = [
    ...cols.slice(dimCount).map((c) => `${c} = EXCLUDED.${c}`),
    "synced_at = now()",
  ].join(", ");
  let upserted = 0;
  for (let i = 0; i < valueRows.length; i += BATCH) {
    const chunk = valueRows.slice(i, i + BATCH);
    const values: unknown[] = [];
    const placeholders = chunk
      .map((_, ri) => `(${Array.from({ length: colCount }, (_, ci) => `$${ri * colCount + ci + 1}`).join(",")}, now())`)
      .join(",");
    for (const r of chunk) values.push(...r);
    upserted += await prisma.$executeRawUnsafe(
      `INSERT INTO ${table} (${insertCols})
       VALUES ${placeholders}
       ON CONFLICT (${conflictCols}) DO UPDATE SET ${updateSet}`,
      ...values,
    );
  }
  return upserted;
}

/**
 * 清掉某账户某日不在本次上游结果里的旧行，使重拉后的当日数据与 Google 完全一致：只 upsert 不会移除多余行，
 * 残留会让合计偏大（实例：9418580384 的 12-03 残留过一行错误的 Campaign 花费）。
 * 上游返回空时不清理，避免偶发空响应误删整天数据。
 */
async function deleteStaleRows(table: string, keyCols: readonly string[], date: string, customerId: string, keys: string[]): Promise<number> {
  if (keys.length === 0) return 0;
  return prisma.$executeRawUnsafe(
    `DELETE FROM ${table}
     WHERE stat_date = $1::date AND customer_id = $2 AND concat_ws('|', ${keyCols.join(", ")}) <> ALL($3::text[])`,
    date, customerId, keys,
  );
}

// ─── 主流程 ───────────────────────────────────────────────────────────────────

export async function runGoogleAdsSync(options: GoogleAdsSyncOptions = {}): Promise<GoogleAdsSyncResult> {
  const log = options.onLog ?? (() => undefined);
  // 日期窗口早校验（不依赖账户时区的部分）：非法入参在请求上游/读库前拒绝
  if ((options.from !== undefined) !== (options.to !== undefined)) throw new Error("from 与 to 必须同时提供（YYYY-MM-DD）");
  const unknownTables = (options.tables ?? []).filter((t) => !(SYNC_TABLE_KEYS as readonly string[]).includes(t));
  if (unknownTables.length) throw new Error(`未知表：${unknownTables.join(",")}（可选 ${SYNC_TABLE_KEYS.join(",")}）`);
  const tables = new Set<SyncTableKey>(options.tables?.length ? options.tables : SYNC_TABLE_KEYS);

  // ─── 1. 读取数据源配置（init-google-ads-source.ts 注册） ──────────────────────
  const sources = await prisma.$queryRawUnsafe<Array<{ id: string; config: unknown }>>(
    "SELECT id, config FROM cause.data_sources WHERE name = $1 AND type = $2 LIMIT 1",
    "Google Ads", "api",
  );
  const config = (typeof sources[0]?.config === "string" ? JSON.parse(sources[0].config) : sources[0]?.config ?? {}) as { customerId?: string; loginCustomerId?: string; loginCustomerIds?: string[]; directCustomerIds?: string[] };
  const customerId = config.customerId ? GoogleAdsCustomerIdSchema.parse(config.customerId) : undefined;
  const managerIds = googleAdsManagerIds(config);
  const directIds = googleAdsDirectIds(config);
  if (!customerId && managerIds.length === 0 && directIds.length === 0) {
    throw new GoogleAdsSyncConfigError("Google Ads 数据源未配置账户：先运行 npx tsx scripts/init-google-ads-source.ts --customer-id <10位ID> [--login-customer-id <经理ID>]（配置经理 ID 时自动同步其下全部启用客户账号）");
  }
  const auth = await getAuth().catch((error: unknown) => {
    throw new GoogleAdsSyncConfigError(`ADC 认证初始化失败（检查 GOOGLE_APPLICATION_CREDENTIALS）：${googleAdsError(error).body.error}`);
  });

  // ─── 2. 账户发现（经理模式枚举全部启用投放客户账号；「昨日」按各账户时区） ───
  let accounts: SyncAccount[];
  const warnings: string[] = [];
  if (managerIds.length || directIds.length) {
    const groups: SyncAccount[][] = [];
    const managerErrors: string[] = [];
    for (const manager of managerIds) {
      log(`→ 枚举经理账户 ${manager} 下的投放客户账号 ...`);
      try {
        const found = selectSyncAccounts(await searchAll(auth, manager, manager, CLIENT_LIST_QUERY), manager);
        log(`   经理 ${manager}：${found.length} 个启用的客户账号`);
        if (found.length === 0) warnings.push(`经理账户 ${manager} 下没有启用的投放客户账号`);
        groups.push(found);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        managerErrors.push(`${manager}：${msg}`);
        warnings.push(`经理账户 ${manager} 枚举客户账号失败（已跳过，其下账号本次未同步）：${msg}`);
        log(`   ⚠️ 经理 ${manager} 枚举失败：${msg}`);
      }
    }
    for (const id of directIds) {
      try {
        groups.push([await fetchDirectAccount(id)]);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        managerErrors.push(`${id}：${msg}`);
        warnings.push(`直接授权账号 ${id} 读取失败（已跳过，本次未同步）：${msg}`);
        log(`   ⚠️ 直接授权账号 ${id} 读取失败：${msg}`);
      }
    }
    accounts = mergeManagerAccounts(groups);
    if (accounts.length === 0) {
      throw new GoogleAdsSyncConfigError(`经理账户 ${managerIds.join("、") || "（未配置）"} 下没有可同步的启用投放客户账号，请核对服务账号授权${managerErrors.length ? `（${managerErrors.join("；")}）` : ""}`);
    }
  } else {
    log(`→ 拉取账户 ${customerId} 元信息 ...`);
    const accountRows = await searchAll(auth, customerId!, undefined,
      "SELECT customer.id, customer.descriptive_name, customer.manager, customer.currency_code, customer.time_zone FROM customer LIMIT 1");
    const account = (accountRows[0]?.customer ?? {}) as { id?: string; descriptiveName?: string; manager?: boolean; currencyCode?: string; timeZone?: string };
    if (!account.id) throw new GoogleAdsSyncConfigError("未返回账户信息，请核对 customerId 与服务账号授权");
    if (account.manager) throw new GoogleAdsSyncConfigError(`账户 ${customerId} 是经理账户：请在数据源配置 loginCustomerId（自动枚举客户账号）或改为实际投放子账户`);
    accounts = [{ id: customerId!, name: account.descriptiveName ?? "", currencyCode: account.currencyCode ?? "", timeZone: account.timeZone || "UTC" }];
  }
  if (options.accounts?.length) {
    const wanted = new Set(options.accounts.map((id) => GoogleAdsCustomerIdSchema.parse(id.replace(/-/g, "").trim())));
    const missing = [...wanted].filter((id) => !accounts.some((a) => a.id === id));
    if (missing.length) throw new GoogleAdsSyncConfigError(`指定的客户账号不在已配置的启用账户中：${missing.join("、")}（可同步：${accounts.map((a) => a.id).join("、")}）`);
    accounts = accounts.filter((a) => wanted.has(a.id));
    log(`→ 本次仅同步指定客户账号：${[...wanted].join("、")}`);
  }
  const datePeriod = options.from && options.to ? `${options.from}:${options.to}` : `-${Math.max(1, Math.floor(options.days ?? 1))}d:-1d`;
  log(`   共 ${accounts.length} 个客户账号：${accounts.map((a) => `${a.id}「${a.name}」${a.currencyCode}/${a.timeZone}${a.loginCustomerId ? `（经理 ${a.loginCustomerId}）` : directIds.includes(a.id) ? "（直接授权）" : ""}`).join("、")}`);

  // ─── 3. 建表（幂等） ──────────────────────────────────────────────────────
  log(`→ 确保 ${TABLE} 表存在（日×账户×Campaign 3 维主键 + ${COLUMN_SOURCES.length - DIM_COUNT} 属性/指标列）...`);
  await ensureTable();
  log(`→ 确保 ${EVENT_TABLE} 表存在（日×账户×Campaign×转化动作 4 维主键）...`);
  await ensureEventTable();
  log(`→ 确保 ${KEYWORD_TABLE} / ${ASSET_TABLE} 表存在（关键词 5 维 / 素材 9 维主键）...`);
  await ensureKeywordAssetTables();
  log(`→ 确保 ${SEARCHKEY_TABLE} 表存在（搜索词 9 维主键）...`);
  await ensureSearchkeyTable();
  log(`→ 确保 ${TCPA_TABLE} 表存在（日×账户×Campaign 3 维主键）...`);
  await ensureTcpaTable();
  log(`→ 确保 ${BUDGET_TABLE} 表存在（日×账户×Campaign 3 维主键）...`);
  await ensureBudgetTable();
  if (tables.size < SYNC_TABLE_KEYS.length) log(`→ 本次仅同步：${[...tables].join(", ")}`);

  // ─── 4. 账户×天分块拉取 + upsert（日报 → 事件 → 关键词 → 素材 → 搜索词 → tCPA → 预算；单账户单日失败不阻断整批） ───
  let upserted = 0;
  let eventUpserted = 0;
  let keywordUpserted = 0;
  let assetUpserted = 0;
  let searchkeyUpserted = 0;
  let tcpaUpserted = 0;
  let budgetUpserted = 0;
  let staleDeleted = 0;
  let chunks = 0;
  const failedDays: string[] = [];
  const accountResults: GoogleAdsSyncAccountResult[] = accounts.map((account) => ({
    customerId: account.id, customerName: account.name, currencyCode: account.currencyCode, timeZone: account.timeZone,
    upserted: 0, eventUpserted: 0, keywordUpserted: 0, assetUpserted: 0, searchkeyUpserted: 0, tcpaUpserted: 0, budgetUpserted: 0, failedDays: [],
  }));
  // 按轮次展开：先跑完所有账户的第一轮，再跑第二轮；同一时刻取一次 now，避免跨零点时两轮日期错位
  const now = new Date();
  const accountPasses = accounts.map((account) => buildSyncPasses(options, account.timeZone, now));
  const passCount = Math.max(...accountPasses.map((p) => p.length));
  const work = Array.from({ length: passCount }, (_, pass) => accounts.map((account, i) => ({ account, pass, plan: accountPasses[i]![pass]!, stats: accountResults[i]! }))).flat();
  for (const { account, pass, plan, stats } of work) {
    const { dates } = plan;
    const want = (key: SyncTableKey) => plan.tables.has(key);
    chunks += dates.length;
    log(`→ 账户 ${account.id}「${account.name}」${pass === 0 ? "回补" : `重拉 ${[...plan.tables].join(", ")}`} ${dates.length} 天（${dates[0]} … ${dates[dates.length - 1]}）...`);
    // 预算变更记录（每账户每次同步拉一次）：用于把当前预算倒推成各日预算；拉取失败则全部记为估计值
    const budgetChanges = new Map<string, BudgetChange[]>();
    let budgetHistoryStart = "9999-12-31";
    if (want("budget")) {
      const today = dateInTimeZone(new Date(), account.timeZone);
      const from = minusDays(today, BUDGET_HISTORY_DAYS);
      try {
        const changeRows = await searchAll(auth, account.id, account.loginCustomerId, buildBudgetChangeQuery(from, today));
        if (changeRows.length >= 10_000) warnings.push(`账户 ${account.id} 预算变更记录达到 10000 条上限，较早的变更可能缺失`);
        for (const change of parseBudgetChanges(changeRows)) {
          budgetChanges.set(change.budget, [...(budgetChanges.get(change.budget) ?? []), change]);
        }
        budgetHistoryStart = from;
        log(`   预算变更记录：${from} 起 ${[...budgetChanges.values()].reduce((s, l) => s + l.length, 0)} 次（${budgetChanges.size} 个预算）`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        warnings.push(`账户 ${account.id} 预算变更记录拉取失败，本次预算均按当前值记为估计值：${msg}`);
        log(`   ⚠️ 预算变更记录拉取失败：${msg}`);
      }
    }
    for (const date of dates) {
      try {
        // 本日各表落库摘要与拉到的有效行数（全部为 0 视为无数据日）
        const summary: string[] = [];
        let dayRows = 0;
        if (want("daily")) {
          // 日报表 data.google_ads_daily_metrics
          const rows = await searchAll(auth, account.id, account.loginCustomerId, buildDailyQuery(date));
          // 主键关键列缺失的行剔除（正常响应必含 segments.date / campaign.id）
          const valid = rows.filter((r) => fieldValue(r, "segments.date") && fieldValue(r, "campaign.id"));
          const n = valid.length ? await upsertBatch(TABLE, INSERT_COLS, DIM_COUNT, valid.map(rowToValues)) : 0;
          upserted += n;
          stats.upserted += n;
          staleDeleted += await deleteStaleRows(TABLE, ["campaign_id"], date, account.id, valid.map((r) => String(fieldValue(r, "campaign.id"))));
          dayRows += valid.length;
          summary.push(`日报 ${valid.length} 行 upsert ${n}`);
        }
        if (want("event")) {
          // 事件表 data.google_ads_daily_event_metrics（全部转化动作，主键缺失行剔除）
          const eventRows = await searchAll(auth, account.id, account.loginCustomerId, buildEventQuery(date));
          const eventValues = eventRows.map(eventRowToValues).filter((v): v is unknown[] => v !== null);
          const en = eventValues.length ? await upsertBatch(EVENT_TABLE, EVENT_INSERT_COLS, EVENT_DIM_COUNT, eventValues) : 0;
          eventUpserted += en;
          stats.eventUpserted += en;
          staleDeleted += await deleteStaleRows(EVENT_TABLE, ["campaign_id", "action"], date, account.id, eventValues.map((v) => `${v[EVENT_INSERT_COLS.indexOf("campaign_id")]}|${v[EVENT_INSERT_COLS.indexOf("action")]}`));
          dayRows += eventValues.length;
          summary.push(`事件 ${eventValues.length} 行 upsert ${en}`);
        }
        if (want("keyword")) {
          // 关键词表 data.google_ads_daily_keyword_metrics（keyword_view，当日有展示的关键词）
          const keywordRows = await searchAll(auth, account.id, account.loginCustomerId, buildKeywordQuery(date));
          const keywordValues = keywordRows.map(keywordRowToValues).filter((v): v is unknown[] => v !== null);
          const kn = keywordValues.length ? await upsertBatch(KEYWORD_TABLE, KEYWORD_COLUMNS.map((c) => c.col), KEYWORD_DIM_COUNT, keywordValues) : 0;
          keywordUpserted += kn;
          stats.keywordUpserted += kn;
          dayRows += keywordValues.length;
          summary.push(`关键词 ${keywordValues.length} 行 upsert ${kn}`);
        }
        if (want("asset")) {
          // 素材表 data.google_ads_daily_asset_metrics（三来源依次拉取，统一 upsert）
          const assetCounts: string[] = [];
          let an = 0;
          for (const source of ASSET_SOURCES) {
            const assetRows = await searchAll(auth, account.id, account.loginCustomerId, buildAssetQuery(source, date));
            const assetValues = assetRows.map((r) => assetRowToValues(source, r)).filter((v): v is unknown[] => v !== null);
            an += assetValues.length ? await upsertBatch(ASSET_TABLE, ASSET_COLUMNS.map((c) => c.col), ASSET_DIM_COUNT, assetValues) : 0;
            dayRows += assetValues.length;
            assetCounts.push(`${source} ${assetValues.length}`);
          }
          assetUpserted += an;
          stats.assetUpserted += an;
          summary.push(`素材（${assetCounts.join(" / ")}）upsert ${an}`);
        }
        if (want("searchkey")) {
          // 搜索词表 data.google_ads_daily_searchkey_metrics（KEYWORD：搜索词×触发关键词；PMAX：Campaign 级）
          const searchkeyCounts: string[] = [];
          let sn = 0;
          for (const source of SEARCHKEY_SOURCES) {
            const termRows = await searchAll(auth, account.id, account.loginCustomerId, buildSearchkeyQuery(source, date));
            const termValues = termRows.map((r) => searchkeyRowToValues(source, r)).filter((v): v is unknown[] => v !== null);
            assertUniqueKeys(termValues, SEARCHKEY_DIM_COUNT, `搜索词 ${source}`);
            sn += termValues.length ? await upsertBatch(SEARCHKEY_TABLE, SEARCHKEY_COLUMNS.map((c) => c.col), SEARCHKEY_DIM_COUNT, termValues) : 0;
            dayRows += termValues.length;
            searchkeyCounts.push(`${source} ${termValues.length}`);
          }
          searchkeyUpserted += sn;
          stats.searchkeyUpserted += sn;
          summary.push(`搜索词（${searchkeyCounts.join(" / ")}）upsert ${sn}`);
        }
        if (want("tcpa")) {
          // tCPA 日表 data.google_ads_daily_campaign_tcpa_metrics（当日实际有目标 CPA 的 Campaign）
          const tcpaRows = await searchAll(auth, account.id, account.loginCustomerId, buildTcpaQuery(date));
          const tcpaValues = tcpaRows.map(tcpaRowToValues).filter((v): v is unknown[] => v !== null);
          const tn = tcpaValues.length ? await upsertBatch(TCPA_TABLE, TCPA_COLUMNS.map((c) => c.col), TCPA_DIM_COUNT, tcpaValues) : 0;
          tcpaUpserted += tn;
          stats.tcpaUpserted += tn;
          dayRows += tcpaValues.length;
          summary.push(`tCPA ${tcpaValues.length} 行 upsert ${tn}`);
        }
        if (want("budget")) {
          // 预算日表 data.google_ads_daily_campaign_budget_metrics（当日有投放的 Campaign，预算由变更记录倒推）
          const budgetRows = await searchAll(auth, account.id, account.loginCustomerId, buildBudgetQuery(date));
          const budgetValues = budgetRows.map((r) => budgetRowToValues(r, budgetChanges, budgetHistoryStart)).filter((v): v is unknown[] => v !== null);
          const bn = budgetValues.length ? await upsertBatch(BUDGET_TABLE, BUDGET_COLUMNS.map((c) => c.col), BUDGET_DIM_COUNT, budgetValues) : 0;
          budgetUpserted += bn;
          stats.budgetUpserted += bn;
          dayRows += budgetValues.length;
          summary.push(`预算 ${budgetValues.length} 行 upsert ${bn}`);
        }
        if (dayRows === 0) {
          log(`   ${account.id}/${date}：无数据行（Google 省略无指标日），跳过`);
          continue;
        }
        log(`   ${account.id}/${date}：${summary.join("；")}`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        failedDays.push(`${account.id}:${date}`);
        stats.failedDays.push(date);
        warnings.push(`分块 ${account.id}:${date} 同步失败（已跳过，可单独重跑）：${msg}`);
        log(`   ⚠️ ${account.id}/${date} 失败：${msg}`);
      }
    }
  }

  // ─── 5. 语义层挂载（日报表 + 6 张明细表的语义模型与口径指标，幂等） ──────────
  // 动态导入：google-ads-semantic 依赖本模块的列规格常量，静态导入会形成循环依赖
  const { mountGoogleAdsSemanticLayer } = await import("./google-ads-semantic");
  await mountGoogleAdsSemanticLayer({ dataSourceId: sources[0]?.id ?? null, onLog: log });

  // ─── 6. 验证 ──────────────────────────────────────────────────────────────
  log("→ 验证同步结果 ...");
  const [totals] = await prisma.$queryRawUnsafe<Array<{ days: number; rows: bigint; campaigns: bigint; clicks: bigint; cost: number; conversions: number }>>(`
    SELECT COUNT(DISTINCT stat_date) AS days, COUNT(*) AS rows, COUNT(DISTINCT campaign_id) AS campaigns,
           SUM(clicks) AS clicks, SUM(cost) AS cost, SUM(conversions) AS conversions
    FROM ${TABLE}
  `);
  const totalsOut = totals
    ? {
        days: Number(totals.days),
        rows: Number(totals.rows),
        campaigns: Number(totals.campaigns),
        clicks: Number(totals.clicks ?? 0),
        cost: Number(totals.cost ?? 0),
        conversions: Number(totals.conversions ?? 0),
      }
    : undefined;
  log(
    `✅ 同步完成：库内 ${totalsOut?.days ?? 0} 天 / ${totalsOut?.rows ?? 0} 行 / ${totalsOut?.campaigns ?? 0} 个 Campaign` +
    ` / 总点击 ${totalsOut?.clicks.toLocaleString() ?? 0} / 总花费 ${(totalsOut?.cost ?? 0).toFixed(2)}（账户币种）` +
    ` / 总转化 ${totalsOut?.conversions.toFixed(1) ?? 0}（本次 ${accounts.length} 账户 ${chunks} 分块 upsert 日报 ${upserted} 行 / 事件 ${eventUpserted} 行 / 关键词 ${keywordUpserted} 行 / 素材 ${assetUpserted} 行 / 搜索词 ${searchkeyUpserted} 行 / tCPA ${tcpaUpserted} 行 / 预算 ${budgetUpserted} 行，失败 ${failedDays.length} 块）`,
  );
  if (staleDeleted) log(`   清理不在上游结果里的旧行 ${staleDeleted} 行（日报表与事件表）`);
  for (const warning of warnings) log(`⚠️ ${warning}`);

  const skipped = upserted === 0 && eventUpserted === 0 && keywordUpserted === 0 && assetUpserted === 0 && searchkeyUpserted === 0 && tcpaUpserted === 0 && budgetUpserted === 0 && failedDays.length === 0 ? "区间无数据（Google 省略无指标日）" : undefined;
  return {
    ok: failedDays.length < chunks,
    datePeriod, ...(passCount > 1 ? { refreshPeriod: `-${REFRESH_DAYS}d:-2d` } : {}), accounts: accountResults,
    upserted, eventUpserted, keywordUpserted, assetUpserted, searchkeyUpserted, tcpaUpserted, budgetUpserted, chunks, failedDays,
    ...(skipped ? { skipped } : {}),
    warnings, totals: totalsOut,
  };
}