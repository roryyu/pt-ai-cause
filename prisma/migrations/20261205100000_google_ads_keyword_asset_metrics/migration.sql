-- Google Ads 关键词 / 素材日表（2026-12-05）。
-- 由 lib/server/integrations/google-ads-sync.ts 同步写入（每日：日报表 → 事件表 → 关键词表 → 素材表）；
-- 全部 IF NOT EXISTS，与 ensureKeywordTable / ensureAssetTable 幂等共存，改列须两边同步。
-- 两表均只落「当日有展示」的行（GAQL 过滤 metrics.impressions > 0，过滤掉占多数的零值行）。

-- ─── 关键词日表：日×客户账户×Campaign×广告组×关键词（keyword_view，仅 Search 广告系列有关键词） ───
-- quality_score / creative_quality_score / post_click_quality_score / search_predicted_ctr 为同步当时的快照（非历史值），
-- historical_quality_score 为当日历史质量得分（无值为 0）；effective_cpc_bid 为关键词有效 CPC 出价快照（账户币种）。
-- search_impression_share 等份额为 0~1 比例，Google 对 <10% 返回 0.0999。
CREATE TABLE IF NOT EXISTS "data"."google_ads_daily_keyword_metrics" (
  "stat_date"                          DATE NOT NULL,
  "customer_id"                        TEXT NOT NULL,
  "campaign_id"                        TEXT NOT NULL,
  "ad_group_id"                        TEXT NOT NULL,
  "criterion_id"                       TEXT NOT NULL,
  "currency_code"                      TEXT NOT NULL DEFAULT '',
  "campaign_name"                      TEXT NOT NULL DEFAULT '',
  "advertising_channel_type"           TEXT NOT NULL DEFAULT '',
  "ad_group_name"                      TEXT NOT NULL DEFAULT '',
  "ad_group_status"                    TEXT NOT NULL DEFAULT '',
  "keyword_text"                       TEXT NOT NULL DEFAULT '',
  "match_type"                         TEXT NOT NULL DEFAULT '',
  "criterion_status"                   TEXT NOT NULL DEFAULT '',
  "quality_score"                      INTEGER NOT NULL DEFAULT 0,
  "creative_quality_score"             TEXT NOT NULL DEFAULT '',
  "post_click_quality_score"           TEXT NOT NULL DEFAULT '',
  "search_predicted_ctr"               TEXT NOT NULL DEFAULT '',
  "historical_quality_score"           INTEGER NOT NULL DEFAULT 0,
  "effective_cpc_bid"                  NUMERIC(18,6) NOT NULL DEFAULT 0,
  "impressions"                        BIGINT NOT NULL DEFAULT 0,
  "clicks"                             BIGINT NOT NULL DEFAULT 0,
  "cost_micros"                        BIGINT NOT NULL DEFAULT 0,
  "cost"                               NUMERIC(18,6) NOT NULL DEFAULT 0,
  "ctr"                                NUMERIC(12,8) NOT NULL DEFAULT 0,
  "average_cpc"                        NUMERIC(18,6) NOT NULL DEFAULT 0,
  "interactions"                       BIGINT NOT NULL DEFAULT 0,
  "conversions"                        NUMERIC(18,4) NOT NULL DEFAULT 0,
  "conversions_value"                  NUMERIC(18,4) NOT NULL DEFAULT 0,
  "all_conversions"                    NUMERIC(18,4) NOT NULL DEFAULT 0,
  "all_conversions_value"              NUMERIC(18,4) NOT NULL DEFAULT 0,
  "view_through_conversions"           BIGINT NOT NULL DEFAULT 0,
  "cost_per_conversion"                NUMERIC(18,6) NOT NULL DEFAULT 0,
  "search_impression_share"            NUMERIC(12,8) NOT NULL DEFAULT 0,
  "search_rank_lost_impression_share"  NUMERIC(12,8) NOT NULL DEFAULT 0,
  "absolute_top_impression_percentage" NUMERIC(12,8) NOT NULL DEFAULT 0,
  "top_impression_percentage"          NUMERIC(12,8) NOT NULL DEFAULT 0,
  "synced_at"                          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("stat_date", "customer_id", "campaign_id", "ad_group_id", "criterion_id")
);
CREATE INDEX IF NOT EXISTS "idx_gadkm_campaign" ON "data"."google_ads_daily_keyword_metrics"("campaign_id");
CREATE INDEX IF NOT EXISTS "idx_gadkm_customer" ON "data"."google_ads_daily_keyword_metrics"("customer_id");
CREATE INDEX IF NOT EXISTS "idx_gadkm_keyword" ON "data"."google_ads_daily_keyword_metrics"("keyword_text");

-- ─── 素材日表：日×客户账户×Campaign×来源×容器×广告×素材×素材位 ───
-- source 区分三个上游资源（粒度不同，统一落一表）：
--   AD_ASSET    ad_group_ad_asset_view：Search（RSA 文案）/ Demand Gen / App / Display，容器 = ad_group_id + ad_id
--   ASSET_GROUP asset_group_asset：Performance Max，容器 = asset_group_id（无广告组/广告，ad_group_id/ad_id 为空串）
--   VIDEO       video：Video 广告系列（不在 ad_group_ad_asset_view 内），容器 = ad_group_id + ad_id；
--               该来源无素材 ID，asset_id 记 YouTube 视频 ID，field_type / asset_type 记 YOUTUBE_VIDEO
-- 口径：同一广告下各素材的指标「不可相加」—— 每行是该素材参与展示的那部分流量，固定素材（LOGO/BUSINESS_NAME 等）
-- 往往等于整条广告的指标；排名请在同 field_type 内比较。跨来源按视频聚合用 youtube_video_id。
-- performance_label 仅 AD_ASSET（主要为 App 广告系列，BEST/GOOD/LOW/LEARNING/PENDING）；
-- primary_status 仅 ASSET_GROUP（v26 已移除 asset_group_asset.performance_label）；
-- video_quartile_* 仅 VIDEO（0~1 比例）。
CREATE TABLE IF NOT EXISTS "data"."google_ads_daily_asset_metrics" (
  "stat_date"                DATE NOT NULL,
  "customer_id"              TEXT NOT NULL,
  "campaign_id"              TEXT NOT NULL,
  "source"                   TEXT NOT NULL,
  "ad_group_id"              TEXT NOT NULL DEFAULT '',
  "asset_group_id"           TEXT NOT NULL DEFAULT '',
  "ad_id"                    TEXT NOT NULL DEFAULT '',
  "asset_id"                 TEXT NOT NULL,
  "field_type"               TEXT NOT NULL,
  "currency_code"            TEXT NOT NULL DEFAULT '',
  "campaign_name"            TEXT NOT NULL DEFAULT '',
  "advertising_channel_type" TEXT NOT NULL DEFAULT '',
  "ad_group_name"            TEXT NOT NULL DEFAULT '',
  "asset_group_name"         TEXT NOT NULL DEFAULT '',
  "ad_type"                  TEXT NOT NULL DEFAULT '',
  "ad_name"                  TEXT NOT NULL DEFAULT '',
  "asset_type"               TEXT NOT NULL DEFAULT '',
  "asset_name"               TEXT NOT NULL DEFAULT '',
  "asset_text"               TEXT NOT NULL DEFAULT '',
  "image_url"                TEXT NOT NULL DEFAULT '',
  "image_width"              INTEGER NOT NULL DEFAULT 0,
  "image_height"             INTEGER NOT NULL DEFAULT 0,
  "youtube_video_id"         TEXT NOT NULL DEFAULT '',
  "youtube_video_title"      TEXT NOT NULL DEFAULT '',
  "video_duration_millis"    BIGINT NOT NULL DEFAULT 0,
  "asset_source"             TEXT NOT NULL DEFAULT '',
  "pinned_field"             TEXT NOT NULL DEFAULT '',
  "performance_label"        TEXT NOT NULL DEFAULT '',
  "primary_status"           TEXT NOT NULL DEFAULT '',
  "impressions"              BIGINT NOT NULL DEFAULT 0,
  "clicks"                   BIGINT NOT NULL DEFAULT 0,
  "cost_micros"              BIGINT NOT NULL DEFAULT 0,
  "cost"                     NUMERIC(18,6) NOT NULL DEFAULT 0,
  "ctr"                      NUMERIC(12,8) NOT NULL DEFAULT 0,
  "interactions"             BIGINT NOT NULL DEFAULT 0,
  "engagements"              BIGINT NOT NULL DEFAULT 0,
  "conversions"              NUMERIC(18,4) NOT NULL DEFAULT 0,
  "conversions_value"        NUMERIC(18,4) NOT NULL DEFAULT 0,
  "all_conversions"          NUMERIC(18,4) NOT NULL DEFAULT 0,
  "all_conversions_value"    NUMERIC(18,4) NOT NULL DEFAULT 0,
  "view_through_conversions" BIGINT NOT NULL DEFAULT 0,
  "video_trueview_views"     BIGINT NOT NULL DEFAULT 0,
  "video_quartile_p25_rate"  NUMERIC(12,8) NOT NULL DEFAULT 0,
  "video_quartile_p50_rate"  NUMERIC(12,8) NOT NULL DEFAULT 0,
  "video_quartile_p75_rate"  NUMERIC(12,8) NOT NULL DEFAULT 0,
  "video_quartile_p100_rate" NUMERIC(12,8) NOT NULL DEFAULT 0,
  "synced_at"                TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("stat_date", "customer_id", "campaign_id", "source", "ad_group_id", "asset_group_id", "ad_id", "asset_id", "field_type")
);
CREATE INDEX IF NOT EXISTS "idx_gadam_campaign" ON "data"."google_ads_daily_asset_metrics"("campaign_id");
CREATE INDEX IF NOT EXISTS "idx_gadam_customer" ON "data"."google_ads_daily_asset_metrics"("customer_id");
CREATE INDEX IF NOT EXISTS "idx_gadam_asset" ON "data"."google_ads_daily_asset_metrics"("asset_id");
CREATE INDEX IF NOT EXISTS "idx_gadam_video" ON "data"."google_ads_daily_asset_metrics"("youtube_video_id");
