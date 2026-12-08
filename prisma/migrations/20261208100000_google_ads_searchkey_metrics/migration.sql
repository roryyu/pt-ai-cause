-- Google Ads 搜索词日表（2026-12-08）。
-- 由 lib/server/integrations/google-ads-sync.ts 同步写入（每日：日报表 → 事件表 → 关键词表 → 素材表 → 搜索词表）；
-- 全部 IF NOT EXISTS，与 ensureSearchkeyTable 幂等共存，改列须两边同步（tests/google-ads-sync.test.ts 逐列核对）。
-- 只落「当日有展示」的行（GAQL 过滤 metrics.impressions > 0）。
--
-- ─── 搜索词日表：日×客户账户×Campaign×来源×广告组×关键词×搜索词×匹配方式×匹配来源 ───
-- source 区分两个上游资源（统一落一表）：
--   KEYWORD  search_term_view：Search 广告系列。每行 = 用户实际搜索词 × 触发它的关键词，
--            ad_group_id + criterion_id 即关键词主键，可直接关联 data.google_ads_daily_keyword_metrics
--            （JOIN ON stat_date, customer_id, campaign_id, ad_group_id, criterion_id）；
--            keyword_text / keyword_match_type 为触发关键词的文本与匹配类型快照（冗余存放，免关联即可分析）
--   PMAX     campaign_search_term_view（限定 PERFORMANCE_MAX）：PMax 无关键词，只到 Campaign 级，
--            ad_group_id / criterion_id / keyword_* / search_term_match_type 为空串
--            （该资源也返回 Search 广告系列行，与 KEYWORD 重复，故已过滤）
-- 关系：一个关键词 → 多个搜索词（一对多）；同一搜索词也可能由多个关键词触发（各成一行）。
-- search_term_match_type：搜索词与关键词的实际匹配方式（EXACT / NEAR_EXACT / PHRASE / NEAR_PHRASE / BROAD / AI_MAX），
--   与关键词自身的 keyword_match_type 不同（如 PHRASE 关键词可经近似变体以 NEAR_PHRASE 匹配）；
-- search_term_match_source：ADVERTISER_PROVIDED_KEYWORD（关键词触发）/ AI_MAX_BROAD_MATCH（AI Max 扩展）/ PERFORMANCE_MAX；
-- search_term_status：搜索词是否已加为关键词 / 否定词（ADDED / EXCLUDED / ADDED_EXCLUDED / NONE），同步当时快照。
-- 口径：Google 会隐去低搜索量的搜索词，本表花费合计略低于关键词表 / 日报表（实测 Search 约 94%、PMax 约 99%）。
CREATE TABLE IF NOT EXISTS "data"."google_ads_daily_searchkey_metrics" (
  "stat_date"                DATE NOT NULL,
  "customer_id"              TEXT NOT NULL,
  "campaign_id"              TEXT NOT NULL,
  "source"                   TEXT NOT NULL,
  "ad_group_id"              TEXT NOT NULL DEFAULT '',
  "criterion_id"             TEXT NOT NULL DEFAULT '',
  "search_term"              TEXT NOT NULL,
  "search_term_match_type"   TEXT NOT NULL DEFAULT '',
  "search_term_match_source" TEXT NOT NULL DEFAULT '',
  "currency_code"            TEXT NOT NULL DEFAULT '',
  "campaign_name"            TEXT NOT NULL DEFAULT '',
  "advertising_channel_type" TEXT NOT NULL DEFAULT '',
  "ad_group_name"            TEXT NOT NULL DEFAULT '',
  "keyword_text"             TEXT NOT NULL DEFAULT '',
  "keyword_match_type"       TEXT NOT NULL DEFAULT '',
  "search_term_status"       TEXT NOT NULL DEFAULT '',
  "impressions"              BIGINT NOT NULL DEFAULT 0,
  "clicks"                   BIGINT NOT NULL DEFAULT 0,
  "cost_micros"              BIGINT NOT NULL DEFAULT 0,
  "cost"                     NUMERIC(18,6) NOT NULL DEFAULT 0,
  "ctr"                      NUMERIC(12,8) NOT NULL DEFAULT 0,
  "average_cpc"              NUMERIC(18,6) NOT NULL DEFAULT 0,
  "interactions"             BIGINT NOT NULL DEFAULT 0,
  "conversions"              NUMERIC(18,4) NOT NULL DEFAULT 0,
  "conversions_value"        NUMERIC(18,4) NOT NULL DEFAULT 0,
  "all_conversions"          NUMERIC(18,4) NOT NULL DEFAULT 0,
  "all_conversions_value"    NUMERIC(18,4) NOT NULL DEFAULT 0,
  "view_through_conversions" BIGINT NOT NULL DEFAULT 0,
  "synced_at"                TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("stat_date", "customer_id", "campaign_id", "source", "ad_group_id", "criterion_id", "search_term", "search_term_match_type", "search_term_match_source")
);
CREATE INDEX IF NOT EXISTS "idx_gadsk_campaign" ON "data"."google_ads_daily_searchkey_metrics"("campaign_id");
CREATE INDEX IF NOT EXISTS "idx_gadsk_customer" ON "data"."google_ads_daily_searchkey_metrics"("customer_id");
-- 关联关键词表（按关键词看其带来的搜索词）
CREATE INDEX IF NOT EXISTS "idx_gadsk_keyword" ON "data"."google_ads_daily_searchkey_metrics"("ad_group_id", "criterion_id");
CREATE INDEX IF NOT EXISTS "idx_gadsk_term" ON "data"."google_ads_daily_searchkey_metrics"("search_term");
