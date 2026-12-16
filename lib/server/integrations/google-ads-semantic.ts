/**
 * Google Ads 语义层初始化（/semantic 数据初始化 · 幂等可重跑）
 *
 * 把 Google Ads 同步落地的 7 张本地表挂载为语义模型（cause.semantic_models），并补录口径指标
 * 定义（cause.metrics）。数据集、字段、指标计算口径与表间关联关系的唯一来源都在本文件。
 *
 * | 模型 ID                                   | 表                                          | 粒度（主键）                                   |
 * |-------------------------------------------|---------------------------------------------|------------------------------------------------|
 * | semantic_model_google_ads_daily           | data.google_ads_daily_metrics               | 日 × 账户 × Campaign                           |
 * | semantic_model_google_ads_event           | data.google_ads_daily_event_metrics         | 日 × 账户 × Campaign × 转化动作                |
 * | semantic_model_google_ads_keyword         | data.google_ads_daily_keyword_metrics       | 日 × 账户 × Campaign × 广告组 × 关键词         |
 * | semantic_model_google_ads_asset           | data.google_ads_daily_asset_metrics         | 日 × 账户 × Campaign × 来源 × 广告组/资产组/广告 × 素材 × 位置 |
 * | semantic_model_google_ads_searchkey       | data.google_ads_daily_searchkey_metrics     | 日 × 账户 × Campaign × 来源 × 广告组 × 关键词 × 搜索词 × 匹配方式 × 匹配来源 |
 * | semantic_model_google_ads_tcpa            | data.google_ads_daily_campaign_tcpa_metrics | 日 × 账户 × Campaign（仅当日设有目标 CPA 的行） |
 * | semantic_model_google_ads_budget          | data.google_ads_daily_campaign_budget_metrics | 日 × 账户 × Campaign（当日有投放的 Campaign） |
 *
 * 调用方：
 * - runGoogleAdsSync 第 5/6 步（每次同步后自动挂载）
 * - scripts/init-google-ads-semantic.ts（不触发 API 同步，单独初始化/刷新语义层）
 *
 * 幂等：模型按 id ON CONFLICT 更新（保留 created_at），指标定义按 id ON CONFLICT 更新。
 */
import { prisma } from "@/lib/db";
import type { DimensionField, MetricField, ModelRelation } from "@/lib/server/semantic/semantic-query";
import {
  ASSET_TABLE, BUDGET_TABLE, EVENT_TABLE, GOOGLE_ADS_METRICS, KEYWORD_TABLE, SEARCHKEY_TABLE, TABLE, TCPA_TABLE,
} from "./google-ads-sync";

/** 挂载到 cause.semantic_models 的模型定义（fields JSON 结构与 model-store 的 SemanticFieldsPayload 一致） */
export interface GoogleAdsSemanticModel {
  id: string;
  name: string;
  /** schema.table */
  tableRef: string;
  description: string;
  timeColumn: string;
  metrics: MetricField[];
  dimensions: DimensionField[];
  relations: ModelRelation[];
}

/** 与日报表的关联键（日 × 账户 × Campaign） */
const DAILY_JOIN_KEYS = ["stat_date", "customer_id", "campaign_id"];

/** 日报表关联（明细表 → 日报表，多对一） */
const toDaily = (description: string): ModelRelation => ({
  table: TABLE, on: DAILY_JOIN_KEYS, type: "many_to_one", description,
});

// ─── 共用字段片段 ───────────────────────────────────────────────────────────

const DIM_STAT_DATE: DimensionField = { id: "stat_date", name: "日期", column: "stat_date", description: "统计日期（按各账户时区）" };
const DIM_CUSTOMER_ID: DimensionField = { id: "customer_id", name: "客户账户 ID", column: "customer_id", description: "Google Ads 客户账户 ID（10 位）" };
const DIM_CAMPAIGN_ID: DimensionField = { id: "campaign_id", name: "Campaign ID", column: "campaign_id", description: "Google Ads Campaign ID" };
const DIM_CAMPAIGN_NAME: DimensionField = { id: "campaign_name", name: "Campaign 名称", column: "campaign_name", description: "广告系列名称" };
const DIM_CHANNEL_TYPE: DimensionField = { id: "advertising_channel_type", name: "投放渠道类型", column: "advertising_channel_type", description: "SEARCH/DISPLAY/MULTI_CHANNEL/PERFORMANCE_MAX 等" };
const DIM_CURRENCY: DimensionField = { id: "currency_code", name: "账户币种", column: "currency_code", description: "账户结算币种（ISO 4217）；不同币种金额不得相加" };
const DIM_AD_GROUP_ID: DimensionField = { id: "ad_group_id", name: "广告组 ID", column: "ad_group_id", description: "广告组 ID（无广告组的来源为空串）" };
const DIM_AD_GROUP_NAME: DimensionField = { id: "ad_group_name", name: "广告组名称", column: "ad_group_name", description: "广告组名称" };

/** 求和类基础指标（明细表通用） */
const sum = (id: string, name: string, unit: string, description: string): MetricField => ({ id, name, column: id, agg: "sum", unit, description });
/** 比率/均值类指标：行均值仅为近似，跨行汇总须用基列重算 */
const avg = (id: string, name: string, unit: string, description: string): MetricField => ({ id, name, column: id, agg: "avg", unit, description });

const M_IMPRESSIONS = sum("impressions", "展示量", "次", "广告展示数");
const M_CLICKS = sum("clicks", "点击量", "次", "广告点击数");
const M_COST = sum("cost", "广告花费", "账户币种", "账户币种花费（cost_micros ÷ 1e6，币种见 currency_code）");
const M_CONVERSIONS = sum("conversions", "转化数", "次", "计入「转化」列的转化数（可含小数归因信用，回传有延迟）");
const M_CONVERSIONS_VALUE = sum("conversions_value", "转化价值", "账户币种", "计入「转化」列的转化价值");
const M_ALL_CONVERSIONS = sum("all_conversions", "全部转化数", "次", "全部转化（含未计入「转化」列的动作）");
const M_ALL_CONVERSIONS_VALUE = sum("all_conversions_value", "全部转化价值", "账户币种", "全部转化价值");
const M_VIEW_THROUGH = sum("view_through_conversions", "浏览转化", "次", "浏览归因转化数");
const M_INTERACTIONS = sum("interactions", "互动数", "次", "主要用户互动数");
const M_CTR = avg("ctr", "点击率（CTR）", "%", "0~1 比例，行均值为近似；精确值用 SUM(clicks)/SUM(impressions)");
const M_AVG_CPC = avg("average_cpc", "平均CPC", "账户币种", "行均值为近似；精确值用 SUM(cost)/SUM(clicks)");
const M_CPA = avg("cost_per_conversion", "CPA（单次转化成本）", "账户币种", "行均值为近似；期间实际 CPA 用 SUM(cost)/SUM(conversions)");

// ─── 模型定义 ───────────────────────────────────────────────────────────────

/** 日报表（Campaign 级汇总，其余明细表的关联锚点） */
const DAILY_MODEL: GoogleAdsSemanticModel = {
  id: "semantic_model_google_ads_daily",
  name: "Google Ads 投放日指标",
  tableRef: TABLE,
  description:
    "Google Ads 真实投放数据：日×客户账户×Campaign 粒度（每天每个 Campaign 一条）的花费/转化/互动/视频/" +
    "可见性/无效点击/份额指标，覆盖经理账户下全部启用投放客户账号，「昨日」按各账户时区（time_zone 列）；" +
    "金额为账户币种（currency_code 列），rate/share 为 0~1 比例，无指标日由 Google 省略。" +
    "事件/关键词/素材/搜索词/tCPA 明细表均可按 stat_date+customer_id+campaign_id 关联本表",
  timeColumn: "stat_date",
  metrics: GOOGLE_ADS_METRICS,
  dimensions: [
    DIM_CAMPAIGN_ID, DIM_CAMPAIGN_NAME,
    { id: "campaign_status", name: "Campaign 状态", column: "campaign_status", description: "ENABLED/PAUSED/REMOVED" },
    DIM_CHANNEL_TYPE,
    { id: "advertising_channel_sub_type", name: "投放渠道子类型", column: "advertising_channel_sub_type", description: "APP_CAMPAIGN/SHOPPING 等（无子类型为空串）" },
    { id: "bidding_strategy_type", name: "出价策略类型", column: "bidding_strategy_type", description: "TARGET_CPA/TARGET_ROAS/MAXIMIZE_CONVERSIONS 等" },
    { id: "time_zone", name: "账户时区", column: "time_zone", description: "stat_date 的报表时区（如 Asia/Shanghai）" },
    { id: "campaign_start_date_time", name: "Campaign 开始时间", column: "campaign_start_date_time", description: "广告系列开始时间（文本快照）" },
    { id: "campaign_end_date_time", name: "Campaign 结束时间", column: "campaign_end_date_time", description: "广告系列结束时间（文本快照，未设置为空串）" },
    DIM_CUSTOMER_ID,
    { id: "customer_name", name: "客户账户名", column: "customer_name", description: "投放账户名称" },
    DIM_CURRENCY,
    { id: "stat_date", name: "日期", column: "stat_date", description: "统计日期（按各账户时区，见 time_zone 列）" },
  ],
  relations: [],
};

/** 事件表：按转化动作拆分的转化数 */
const EVENT_MODEL: GoogleAdsSemanticModel = {
  id: "semantic_model_google_ads_event",
  name: "Google Ads 转化事件日指标",
  tableRef: EVENT_TABLE,
  description:
    "Google Ads 按转化动作（segments.conversion_action）拆分的转化：日×账户×Campaign×转化动作，覆盖全部转化动作" +
    "（注册/首存/安装等，动作会持续新增）。action 为动作 ID，action_name 为动作名，action_aliasname 为类别中文别称。" +
    "同一 Campaign 各动作 all_conversions 之和 ≈ 日报表 all_conversions；conversions 只含计入「转化」列的动作。" +
    "按 stat_date+customer_id+campaign_id 关联日报表取花费，算单动作成本=SUM(cost)/SUM(conversions)",
  timeColumn: "stat_date",
  metrics: [
    sum("conversions", "转化数", "次", "该转化动作计入「转化」列的转化数（未计入的动作为 0）"),
    sum("all_conversions", "全部转化数", "次", "该转化动作的全部转化数（含未计入「转化」列）"),
  ],
  dimensions: [
    { id: "action", name: "转化动作 ID", column: "action", description: "转化动作 ID（conversion_action 资源名末段）" },
    { id: "action_name", name: "转化动作名", column: "action_name", description: "转化动作名称快照（如 Register-s2s）" },
    { id: "action_aliasname", name: "转化类别", column: "action_aliasname", description: "转化动作类别中文别称（如 注册/购买）" },
    DIM_CAMPAIGN_ID, DIM_CAMPAIGN_NAME, DIM_CUSTOMER_ID, DIM_STAT_DATE,
  ],
  relations: [toDaily("事件 → 日报表（多对一）：同日同账户同 Campaign，取花费/点击算单动作成本")],
};

/** 关键词表：Search 广告系列关键词表现 */
const KEYWORD_MODEL: GoogleAdsSemanticModel = {
  id: "semantic_model_google_ads_keyword",
  name: "Google Ads 关键词日指标",
  tableRef: KEYWORD_TABLE,
  description:
    "Google Ads 关键词表现（keyword_view）：日×账户×Campaign×广告组×关键词（criterion_id），只含当日有展示的关键词。" +
    "含匹配方式、状态、质量得分（quality_score 为快照、1~10，0=无值）与有效 CPC 出价。" +
    "按 stat_date+customer_id+campaign_id 关联日报表；按 ad_group_id+criterion_id 关联搜索词表看触发的搜索词",
  timeColumn: "stat_date",
  metrics: [
    M_IMPRESSIONS, M_CLICKS, M_COST, M_CONVERSIONS, M_CONVERSIONS_VALUE, M_ALL_CONVERSIONS, M_ALL_CONVERSIONS_VALUE,
    M_VIEW_THROUGH, M_INTERACTIONS, M_CTR, M_AVG_CPC, M_CPA,
    avg("quality_score", "质量得分", "分", "关键词质量得分快照（1~10，0 表示无值，统计时应排除 0）"),
    avg("historical_quality_score", "历史质量得分", "分", "当日历史质量得分（1~10，0 表示无值）"),
    avg("effective_cpc_bid", "有效CPC出价", "账户币种", "关键词有效每次点击出价快照"),
    avg("search_impression_share", "搜索展示份额", "%", "0~1 比例，行均值为近似"),
    avg("search_rank_lost_impression_share", "搜索排名错失份额", "%", "0~1 比例，行均值为近似"),
    avg("absolute_top_impression_percentage", "绝对首位展示占比", "%", "0~1 比例，行均值为近似"),
    avg("top_impression_percentage", "首位展示占比", "%", "0~1 比例，行均值为近似"),
  ],
  dimensions: [
    { id: "keyword_text", name: "关键词", column: "keyword_text", description: "关键词文本" },
    { id: "match_type", name: "匹配方式", column: "match_type", description: "EXACT/PHRASE/BROAD" },
    { id: "criterion_status", name: "关键词状态", column: "criterion_status", description: "ENABLED/PAUSED/REMOVED" },
    { id: "criterion_id", name: "关键词 ID", column: "criterion_id", description: "关键词 criterion ID（与搜索词表对齐）" },
    { id: "creative_quality_score", name: "广告相关性", column: "creative_quality_score", description: "BELOW_AVERAGE/AVERAGE/ABOVE_AVERAGE" },
    { id: "post_click_quality_score", name: "着陆页体验", column: "post_click_quality_score", description: "BELOW_AVERAGE/AVERAGE/ABOVE_AVERAGE" },
    { id: "search_predicted_ctr", name: "预期点击率", column: "search_predicted_ctr", description: "BELOW_AVERAGE/AVERAGE/ABOVE_AVERAGE" },
    DIM_AD_GROUP_ID, DIM_AD_GROUP_NAME,
    { id: "ad_group_status", name: "广告组状态", column: "ad_group_status", description: "ENABLED/PAUSED/REMOVED" },
    DIM_CAMPAIGN_ID, DIM_CAMPAIGN_NAME, DIM_CHANNEL_TYPE, DIM_CUSTOMER_ID, DIM_CURRENCY, DIM_STAT_DATE,
  ],
  relations: [
    toDaily("关键词 → 日报表（多对一）：Campaign 级汇总对照"),
    { table: SEARCHKEY_TABLE, on: ["stat_date", "customer_id", "campaign_id", "ad_group_id", "criterion_id"], type: "one_to_many", description: "关键词 → 搜索词（一对多）：该关键词触发的搜索词（搜索词表 source=KEYWORD）" },
  ],
};

/** 素材表：广告素材/资产表现 */
const ASSET_MODEL: GoogleAdsSemanticModel = {
  id: "semantic_model_google_ads_asset",
  name: "Google Ads 素材日指标",
  tableRef: ASSET_TABLE,
  description:
    "Google Ads 素材（资产）表现：三来源统一一表（source 区分）—— AD_ASSET（广告级素材：Search RSA 文案/Demand Gen/App/Display）、" +
    "ASSET_GROUP（Performance Max 资产组素材，无广告组/广告）、VIDEO（Video 广告系列，asset_id 为 YouTube 视频 ID）。" +
    "只含当日有展示的行；同一素材在多个广告/位置出现会多行，不同来源的同一素材指标不可简单相加去重。" +
    "按 stat_date+customer_id+campaign_id 关联日报表",
  timeColumn: "stat_date",
  metrics: [
    M_IMPRESSIONS, M_CLICKS, M_COST, M_CONVERSIONS, M_CONVERSIONS_VALUE, M_ALL_CONVERSIONS, M_ALL_CONVERSIONS_VALUE,
    M_VIEW_THROUGH,
    sum("interactions", "互动数", "次", "主要用户互动数（VIDEO 来源无此指标，落 0）"),
    sum("engagements", "互动量（Engagements）", "次", "互动广告互动数"),
    sum("video_trueview_views", "视频观看数", "次", "TrueView 视频观看数"),
    M_CTR,
    avg("video_quartile_p25_rate", "视频播放 25% 比例", "%", "仅 VIDEO 来源（0~1，行均值为近似）"),
    avg("video_quartile_p50_rate", "视频播放 50% 比例", "%", "仅 VIDEO 来源（0~1，行均值为近似）"),
    avg("video_quartile_p75_rate", "视频播放 75% 比例", "%", "仅 VIDEO 来源（0~1，行均值为近似）"),
    avg("video_quartile_p100_rate", "视频完播比例", "%", "仅 VIDEO 来源（0~1，行均值为近似）"),
  ],
  dimensions: [
    { id: "source", name: "素材来源", column: "source", values: ["AD_ASSET", "ASSET_GROUP", "VIDEO"], description: "AD_ASSET 广告级 / ASSET_GROUP PMax 资产组 / VIDEO 视频广告系列" },
    { id: "asset_id", name: "素材 ID", column: "asset_id", description: "素材 ID（VIDEO 来源为 YouTube 视频 ID）" },
    { id: "asset_type", name: "素材类型", column: "asset_type", description: "TEXT/IMAGE/YOUTUBE_VIDEO 等" },
    { id: "field_type", name: "素材位置", column: "field_type", description: "HEADLINE/DESCRIPTION/MARKETING_IMAGE/YOUTUBE_VIDEO 等" },
    { id: "asset_name", name: "素材名称", column: "asset_name", description: "素材名称（文字素材通常为空，看 asset_text）" },
    { id: "asset_text", name: "素材文案", column: "asset_text", description: "文字素材内容" },
    { id: "youtube_video_id", name: "YouTube 视频 ID", column: "youtube_video_id", description: "视频素材的 YouTube ID" },
    { id: "youtube_video_title", name: "视频标题", column: "youtube_video_title", description: "YouTube 视频标题" },
    { id: "performance_label", name: "效果评级", column: "performance_label", description: "BEST/GOOD/LOW/LEARNING 等（仅 AD_ASSET）" },
    { id: "primary_status", name: "资产主状态", column: "primary_status", description: "仅 ASSET_GROUP 来源" },
    { id: "ad_id", name: "广告 ID", column: "ad_id", description: "广告 ID（ASSET_GROUP 来源为空串）" },
    { id: "ad_type", name: "广告类型", column: "ad_type", description: "RESPONSIVE_SEARCH_AD/APP_AD 等" },
    { id: "asset_group_id", name: "资产组 ID", column: "asset_group_id", description: "PMax 资产组 ID（其他来源为空串）" },
    { id: "asset_group_name", name: "资产组名称", column: "asset_group_name", description: "PMax 资产组名称" },
    DIM_AD_GROUP_ID, DIM_AD_GROUP_NAME,
    DIM_CAMPAIGN_ID, DIM_CAMPAIGN_NAME, DIM_CHANNEL_TYPE, DIM_CUSTOMER_ID, DIM_CURRENCY, DIM_STAT_DATE,
  ],
  relations: [toDaily("素材 → 日报表（多对一）：Campaign 级汇总对照")],
};

/** 搜索词表：用户实际搜索词（大表，查询须限定日期并聚合） */
const SEARCHKEY_MODEL: GoogleAdsSemanticModel = {
  id: "semantic_model_google_ads_searchkey",
  name: "Google Ads 搜索词日指标",
  tableRef: SEARCHKEY_TABLE,
  description:
    "Google Ads 搜索词报告：KEYWORD 来源（search_term_view，搜索词×触发关键词，可按 ad_group_id+criterion_id 关联关键词表）" +
    "与 PMAX 来源（Performance Max，只到 Campaign 级，无关键词）。大表（百万行级）：查询必须限定 stat_date 区间、" +
    "聚合并 LIMIT，禁止全表明细扫描。按 stat_date+customer_id+campaign_id 关联日报表",
  timeColumn: "stat_date",
  metrics: [
    M_IMPRESSIONS, M_CLICKS, M_COST, M_CONVERSIONS, M_CONVERSIONS_VALUE, M_ALL_CONVERSIONS, M_ALL_CONVERSIONS_VALUE,
    M_VIEW_THROUGH, M_INTERACTIONS, M_CTR, M_AVG_CPC,
  ],
  dimensions: [
    { id: "search_term", name: "搜索词", column: "search_term", description: "用户实际搜索词" },
    { id: "source", name: "搜索词来源", column: "source", values: ["KEYWORD", "PMAX"], description: "KEYWORD 搜索广告系列 / PMAX 效果最大化" },
    { id: "search_term_match_type", name: "搜索词匹配方式", column: "search_term_match_type", description: "EXACT/PHRASE/BROAD 等（PMAX 为空串）" },
    { id: "search_term_match_source", name: "匹配来源", column: "search_term_match_source", description: "ADVERTISER_PROVIDED_KEYWORD/AI_MAX 等" },
    { id: "search_term_status", name: "搜索词状态", column: "search_term_status", description: "ADDED/EXCLUDED/NONE 等（仅 KEYWORD）" },
    { id: "keyword_text", name: "触发关键词", column: "keyword_text", description: "触发该搜索词的关键词（仅 KEYWORD）" },
    { id: "keyword_match_type", name: "关键词匹配方式", column: "keyword_match_type", description: "触发关键词的匹配方式（仅 KEYWORD）" },
    { id: "criterion_id", name: "关键词 ID", column: "criterion_id", description: "触发关键词 criterion ID（PMAX 为空串）" },
    DIM_AD_GROUP_ID, DIM_AD_GROUP_NAME,
    DIM_CAMPAIGN_ID, DIM_CAMPAIGN_NAME, DIM_CHANNEL_TYPE, DIM_CUSTOMER_ID, DIM_CURRENCY, DIM_STAT_DATE,
  ],
  relations: [
    toDaily("搜索词 → 日报表（多对一）：Campaign 级汇总对照"),
    { table: KEYWORD_TABLE, on: ["stat_date", "customer_id", "campaign_id", "ad_group_id", "criterion_id"], type: "many_to_one", description: "搜索词 → 关键词（多对一，仅 source=KEYWORD）：取触发关键词的质量得分/出价" },
  ],
};

/** tCPA 日表：Campaign 目标 CPA 与实际 CPA 对比 */
const TCPA_MODEL: GoogleAdsSemanticModel = {
  id: "semantic_model_google_ads_tcpa",
  name: "Google Ads Campaign 目标CPA日指标",
  tableRef: TCPA_TABLE,
  description:
    "Google Ads Campaign 目标 CPA（tCPA）：日×账户×Campaign，只含当日实际设有目标 CPA 的行（TARGET_CPA 或" +
    "「尽可能提高转化次数+目标 CPA」）。average_target_cpa 为当日流量加权平均目标（当天改过目标即为加权值）；" +
    "期间实际 CPA 用 SUM(cost)/SUM(conversions)，不要平均每日 cost_per_conversion；期间目标用按花费加权。" +
    "按 stat_date+customer_id+campaign_id 关联日报表（一对一）",
  timeColumn: "stat_date",
  metrics: [
    avg("average_target_cpa", "目标CPA（tCPA）", "账户币种", "当日加权平均目标 CPA；跨日按花费加权 SUM(average_target_cpa*cost)/SUM(cost)"),
    M_COST, M_CONVERSIONS, M_CONVERSIONS_VALUE, M_ALL_CONVERSIONS, M_IMPRESSIONS, M_CLICKS,
    avg("cost_per_conversion", "实际CPA", "账户币种", "当日实际 CPA；期间实际 CPA 必须用 SUM(cost)/SUM(conversions)"),
  ],
  dimensions: [
    DIM_CAMPAIGN_ID, DIM_CAMPAIGN_NAME,
    { id: "campaign_status", name: "Campaign 状态", column: "campaign_status", description: "同步时快照（非当日值）" },
    { id: "bidding_strategy_type", name: "出价策略类型", column: "bidding_strategy_type", description: "同步时快照：TARGET_CPA/MAXIMIZE_CONVERSIONS 等" },
    DIM_CHANNEL_TYPE, DIM_CUSTOMER_ID, DIM_CURRENCY, DIM_STAT_DATE,
  ],
  relations: [{ ...toDaily("tCPA → 日报表（一对一）：同日同账户同 Campaign，补齐预算/份额等 Campaign 指标"), type: "one_to_one" }],
};

/** 预算日表：Campaign 当日预算（由变更记录还原）与花费对比 */
const BUDGET_MODEL: GoogleAdsSemanticModel = {
  id: "semantic_model_google_ads_budget",
  name: "Google Ads Campaign 预算日指标",
  tableRef: BUDGET_TABLE,
  description:
    "Google Ads Campaign 每日预算：日×账户×Campaign，只含当日有投放的 Campaign。budget_amount 为当日结束时的预算" +
    "（Google 只返回当前预算，历史值由近 30 天预算变更记录倒推：budget_amount_source=change_history 为精确值，" +
    "estimated 为 30 天前的估计值，可能不准）；budget_change_count 为当日调整次数。预算利用率用 SUM(cost)/SUM(budget_amount)" +
    "（仅 budget_period=DAILY；共享预算 budget_explicitly_shared=true 时多个 Campaign 共用一笔预算，不能按 Campaign 相加）。" +
    "按 stat_date+customer_id+campaign_id 关联日报表（一对一）",
  timeColumn: "stat_date",
  metrics: [
    { id: "budget_amount", name: "日预算", column: "budget_amount", agg: "sum", unit: "账户币种", description: "当日结束时的预算；共享预算按 budget_id 去重后再相加" },
    M_COST, M_CONVERSIONS, M_IMPRESSIONS, M_CLICKS,
    avg("budget_utilization", "预算利用率", "倍", "当日花费 / 当日预算（可超过 1）；期间利用率用 SUM(cost)/SUM(budget_amount)"),
    avg("recommended_budget_amount", "推荐预算", "账户币种", "Google 推荐日预算（同步时快照，0 表示无推荐）"),
    avg("search_budget_lost_impression_share", "搜索预算错失份额", "%", "因预算不足错失的搜索展示份额（0~1）"),
    avg("search_budget_lost_top_impression_share", "搜索顶部预算错失份额", "%", "因预算不足错失的搜索顶部展示份额（0~1）"),
    avg("content_budget_lost_impression_share", "展示网络预算错失份额", "%", "因预算不足错失的展示网络展示份额（0~1）"),
  ],
  dimensions: [
    DIM_CAMPAIGN_ID, DIM_CAMPAIGN_NAME,
    { id: "budget_id", name: "预算 ID", column: "budget_id", description: "Campaign 关联的预算；共享预算多个 Campaign 同一 ID" },
    { id: "budget_name", name: "预算名称", column: "budget_name", description: "同步时快照" },
    { id: "budget_period", name: "预算周期", column: "budget_period", description: "DAILY 日预算 / CUSTOM_PERIOD 自定义周期（总预算见 total_budget_amount）" },
    { id: "budget_delivery_method", name: "投放方式", column: "budget_delivery_method", description: "STANDARD 标准 / ACCELERATED 加速" },
    { id: "budget_explicitly_shared", name: "是否共享预算", column: "budget_explicitly_shared", description: "true 为共享预算" },
    { id: "budget_amount_source", name: "预算取值来源", column: "budget_amount_source", description: "change_history 精确值 / estimated 估计值（早于 30 天）" },
    { id: "campaign_status", name: "Campaign 状态", column: "campaign_status", description: "同步时快照（非当日值）" },
    DIM_CHANNEL_TYPE, DIM_CUSTOMER_ID, DIM_CURRENCY, DIM_STAT_DATE,
  ],
  relations: [{ ...toDaily("预算 → 日报表（一对一）：同日同账户同 Campaign，补齐转化与份额等指标"), type: "one_to_one" }],
};

/** 全部 Google Ads 语义模型（顺序 = 挂载顺序） */
export const GOOGLE_ADS_SEMANTIC_MODELS: readonly GoogleAdsSemanticModel[] = [
  DAILY_MODEL, EVENT_MODEL, KEYWORD_MODEL, ASSET_MODEL, SEARCHKEY_MODEL, TCPA_MODEL, BUDGET_MODEL,
];

/**
 * 口径指标定义（cause.metrics）：[id, 名称, 说明, 公式, 单位]。
 * 派生率以 formula 登记口径（仅供参考，不被执行），实际由基列聚合后计算。
 */
export const GOOGLE_ADS_METRIC_DEFINITIONS: ReadonlyArray<readonly [string, string, string, string, string]> = [
  // 日报表
  ["metric_gads_impressions", "Google Ads 展示量", "广告展示数", "SUM(impressions)", "次"],
  ["metric_gads_clicks", "Google Ads 点击量", "广告点击数", "SUM(clicks)", "次"],
  ["metric_gads_cost", "Google Ads 广告花费", "账户币种花费（币种见 currency_code 列）", "SUM(cost)", "账户币种"],
  ["metric_gads_conversions", "Google Ads 转化数", "计入「转化」列的转化数（回传有延迟）", "SUM(conversions)", "次"],
  ["metric_gads_all_conversions", "Google Ads 全部转化数", "全部转化（含未计入「转化」列的动作）", "SUM(all_conversions)", "次"],
  ["metric_gads_conversions_value", "Google Ads 转化价值", "计入「转化」列的转化价值", "SUM(conversions_value)", "账户币种"],
  ["metric_gads_video_views", "Google Ads 视频观看数", "TrueView 视频观看数", "SUM(video_trueview_views)", "次"],
  ["metric_gads_invalid_clicks", "Google Ads 无效点击", "Google 判定的无效点击数", "SUM(invalid_clicks)", "次"],
  ["metric_gads_ctr", "Google Ads CTR", "点击率 = 点击 / 展示", "clicks / impressions", "%"],
  ["metric_gads_cpc", "Google Ads 平均CPC", "平均每次点击费用 = 花费 / 点击", "cost / clicks", "账户币种"],
  ["metric_gads_cpm", "Google Ads 平均CPM", "千次展示费用 = 花费 / 展示 × 1000", "cost / impressions * 1000", "账户币种"],
  ["metric_gads_cvr", "Google Ads 转化率（CVR）", "转化 / 点击", "conversions / clicks", "%"],
  // CPA 锚定「转化」列（Google 官方口径，见 support.google.com/google-ads/answer/13278730）
  ["metric_gads_cpa", "Google Ads CPA（单次转化成本）", "花费 / 转化", "cost / conversions", "账户币种"],
  ["metric_gads_roas", "Google Ads ROAS", "转化价值 / 花费", "conversions_value / cost", "倍"],
  ["metric_gads_invalid_click_rate", "Google Ads 无效点击率", "无效点击 / 点击", "invalid_clicks / clicks", "%"],
  // 事件表
  ["metric_gads_event_conversions", "Google Ads 转化动作转化数", "按转化动作拆分的转化数（事件表）", "SUM(conversions) GROUP BY action", "次"],
  ["metric_gads_event_all_conversions", "Google Ads 转化动作全部转化数", "按转化动作拆分的全部转化数（事件表）", "SUM(all_conversions) GROUP BY action", "次"],
  ["metric_gads_event_cpa", "Google Ads 单动作转化成本", "日报表花费 / 该动作全部转化（按 stat_date+customer_id+campaign_id 关联）", "SUM(daily.cost) / SUM(event.all_conversions)", "账户币种"],
  // 关键词表
  ["metric_gads_keyword_cpa", "Google Ads 关键词 CPA", "关键词花费 / 转化", "SUM(cost) / SUM(conversions)", "账户币种"],
  ["metric_gads_keyword_quality_score", "Google Ads 关键词平均质量得分", "排除无值（0）后按展示加权", "SUM(quality_score*impressions) / SUM(impressions) WHERE quality_score > 0", "分"],
  // 素材表
  ["metric_gads_asset_ctr", "Google Ads 素材 CTR", "素材点击 / 展示", "SUM(clicks) / SUM(impressions)", "%"],
  ["metric_gads_asset_cpa", "Google Ads 素材 CPA", "素材花费 / 转化", "SUM(cost) / SUM(conversions)", "账户币种"],
  // 搜索词表
  ["metric_gads_searchkey_cost", "Google Ads 搜索词花费", "限定 stat_date 区间后按搜索词聚合（大表须 LIMIT）", "SUM(cost) GROUP BY search_term", "账户币种"],
  ["metric_gads_searchkey_cpa", "Google Ads 搜索词 CPA", "搜索词花费 / 转化", "SUM(cost) / SUM(conversions)", "账户币种"],
  // tCPA 表
  ["metric_gads_tcpa_target", "Google Ads 目标CPA（期间）", "按花费加权的期间目标 CPA", "SUM(average_target_cpa * cost) / SUM(cost)", "账户币种"],
  ["metric_gads_tcpa_actual", "Google Ads 实际CPA（tCPA Campaign）", "期间实际 CPA，禁止平均每日 cost_per_conversion", "SUM(cost) / SUM(conversions)", "账户币种"],
  ["metric_gads_tcpa_achievement", "Google Ads tCPA 达成比", "实际 CPA / 目标 CPA（>1 表示超出目标）", "(SUM(cost)/SUM(conversions)) / (SUM(average_target_cpa*cost)/SUM(cost))", "倍"],
  // 预算表
  ["metric_gads_budget_amount", "Google Ads 日预算", "当日结束时的预算（历史值由近 30 天变更记录还原，见 budget_amount_source）", "SUM(budget_amount)", "账户币种"],
  ["metric_gads_budget_utilization", "Google Ads 预算利用率", "期间花费 / 期间预算（仅 DAILY 预算；可超过 1）", "SUM(cost) / SUM(budget_amount) WHERE budget_period = 'DAILY'", "倍"],
];

/** 已废弃的指标 id（同公式冗余 / S2S 事件列已迁至事件表） */
const OBSOLETE_METRIC_IDS = [
  "metric_gads_cost_per_conversion", "metric_gads_firstdeposit_s2s", "metric_gads_register_s2s",
  "metric_gads_cost_per_register", "metric_gads_cost_per_firstdeposit", "metric_gads_register_to_firstdeposit",
];

/** fields JSON（与 model-store SemanticFieldsPayload 同构） */
export function semanticFieldsOf(model: GoogleAdsSemanticModel) {
  return {
    description: model.description,
    timeColumn: model.timeColumn,
    metrics: model.metrics,
    dimensions: model.dimensions,
    relations: model.relations,
  };
}

/** 查找已注册的 Google Ads 数据源 ID（init-google-ads-source.ts 注册；未注册返回 null） */
export async function findGoogleAdsSourceId(): Promise<string | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    "SELECT id FROM cause.data_sources WHERE name = $1 AND type = $2 LIMIT 1",
    "Google Ads", "api",
  );
  return rows[0]?.id ?? null;
}

/**
 * 挂载 Google Ads 语义层（幂等）：6 个语义模型 + 口径指标定义。
 * @param options.dataSourceId 关联的 Google Ads 数据源 ID（血缘；缺省时自动查找，未注册则为 null）
 */
export async function mountGoogleAdsSemanticLayer(options: { dataSourceId?: string | null; onLog?: (line: string) => void } = {}): Promise<{ models: string[]; metrics: number }> {
  const log = options.onLog ?? (() => undefined);
  const dataSourceId = options.dataSourceId !== undefined ? options.dataSourceId : await findGoogleAdsSourceId();

  log(`→ 挂载 Google Ads 语义模型 ${GOOGLE_ADS_SEMANTIC_MODELS.length} 个（cause.semantic_models）...`);
  for (const model of GOOGLE_ADS_SEMANTIC_MODELS) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO cause.semantic_models(id, name, data_source_id, table_ref, fields, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, now(), now())
       ON CONFLICT (id) DO UPDATE SET name = $2, data_source_id = $3, table_ref = $4, fields = $5::jsonb, updated_at = now()`,
      model.id, model.name, dataSourceId, model.tableRef, JSON.stringify(semanticFieldsOf(model)),
    );
    log(`   ✓ ${model.name}（${model.tableRef}）：${model.metrics.length} 指标 / ${model.dimensions.length} 维度`);
  }

  log("→ 补录 Google Ads 口径指标定义（cause.metrics）...");
  await prisma.$executeRawUnsafe(
    "INSERT INTO cause.users(id, email, name, role) VALUES ('user_dev_default', 'dev@example.com', '开发用户', 'admin') ON CONFLICT (id) DO NOTHING",
  );
  for (const [id, name, desc, formula, unit] of GOOGLE_ADS_METRIC_DEFINITIONS) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO cause.metrics(id, name, description, formula, unit, owner_id, status, version, updated_at)
       VALUES ($1,$2,$3,$4,$5,'user_dev_default','published',1, now())
       ON CONFLICT (id) DO UPDATE SET name=$2, description=$3, formula=$4, unit=$5, updated_at=now()`,
      id, name, desc, formula, unit,
    );
  }
  await prisma.$executeRawUnsafe(
    `DELETE FROM cause.metrics WHERE id IN (${OBSOLETE_METRIC_IDS.map((_, i) => `$${i + 1}`).join(", ")})`,
    ...OBSOLETE_METRIC_IDS,
  );
  return { models: GOOGLE_ADS_SEMANTIC_MODELS.map((m) => m.id), metrics: GOOGLE_ADS_METRIC_DEFINITIONS.length };
}
