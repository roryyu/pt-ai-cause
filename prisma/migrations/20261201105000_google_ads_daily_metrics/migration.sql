-- Google Ads 投放日指标落地表（data schema，日×客户账户×Campaign 粒度）
-- 由 lib/server/integrations/google-ads-sync.ts 同步写入（scripts/sync-google-ads-data.ts
-- 或 POST /api/v1/syncs/google-ads 触发）。data schema 不在 datasource.schemas 管理范围，
-- 故本迁移为手写原生 DDL；全部 IF NOT EXISTS，与同步模块 ensureTable 幂等共存
-- （开发库若已由同步建表，本迁移为空操作，仅补记 _prisma_migrations）。
-- 列口径：计数 BIGINT；金额 NUMERIC(18,6)（micros ÷1e6，账户币种，*_micros 列保留原值）；
-- 转化数/价值 NUMERIC(18,4)（可含小数归因信用）；rate/share/percentage NUMERIC(12,8)（0~1 比例）。

CREATE SCHEMA IF NOT EXISTS "data";

CREATE TABLE IF NOT EXISTS "data"."google_ads_daily_metrics" (
    "stat_date"                            DATE NOT NULL,
    "customer_id"                          TEXT NOT NULL,
    "campaign_id"                          TEXT NOT NULL,
    "customer_name"                        TEXT NOT NULL DEFAULT '',
    "currency_code"                        TEXT NOT NULL DEFAULT '',
    "time_zone"                            TEXT NOT NULL DEFAULT '',
    "campaign_name"                        TEXT NOT NULL DEFAULT '',
    "campaign_status"                      TEXT NOT NULL DEFAULT '',
    "advertising_channel_type"             TEXT NOT NULL DEFAULT '',
    "advertising_channel_sub_type"         TEXT NOT NULL DEFAULT '',
    "bidding_strategy_type"                TEXT NOT NULL DEFAULT '',
    "campaign_start_date_time"             TEXT NOT NULL DEFAULT '',
    "campaign_end_date_time"               TEXT NOT NULL DEFAULT '',
    "budget_amount_micros"                 BIGINT NOT NULL DEFAULT 0,
    "budget_amount"                        NUMERIC(18,6) NOT NULL DEFAULT 0,
    "impressions"                          BIGINT NOT NULL DEFAULT 0,
    "clicks"                               BIGINT NOT NULL DEFAULT 0,
    "cost_micros"                          BIGINT NOT NULL DEFAULT 0,
    "cost"                                 NUMERIC(18,6) NOT NULL DEFAULT 0,
    "ctr"                                  NUMERIC(12,8) NOT NULL DEFAULT 0,
    "average_cpc"                          NUMERIC(18,6) NOT NULL DEFAULT 0,
    "average_cpm"                          NUMERIC(18,6) NOT NULL DEFAULT 0,
    "interactions"                         BIGINT NOT NULL DEFAULT 0,
    "interaction_rate"                     NUMERIC(12,8) NOT NULL DEFAULT 0,
    "engagements"                          BIGINT NOT NULL DEFAULT 0,
    "conversions"                          NUMERIC(18,4) NOT NULL DEFAULT 0,
    "conversions_value"                    NUMERIC(18,4) NOT NULL DEFAULT 0,
    "all_conversions"                      NUMERIC(18,4) NOT NULL DEFAULT 0,
    "all_conversions_value"                NUMERIC(18,4) NOT NULL DEFAULT 0,
    "cross_device_conversions"             NUMERIC(18,4) NOT NULL DEFAULT 0,
    "view_through_conversions"             BIGINT NOT NULL DEFAULT 0,
    "cost_per_conversion"                  NUMERIC(18,6) NOT NULL DEFAULT 0,
    "cost_per_all_conversions"             NUMERIC(18,6) NOT NULL DEFAULT 0,
    "value_per_conversion"                 NUMERIC(18,6) NOT NULL DEFAULT 0,
    "value_per_all_conversions"            NUMERIC(18,6) NOT NULL DEFAULT 0,
    "video_trueview_views"                 BIGINT NOT NULL DEFAULT 0,
    "invalid_clicks"                       BIGINT NOT NULL DEFAULT 0,
    "invalid_click_rate"                   NUMERIC(12,8) NOT NULL DEFAULT 0,
    "active_view_impressions"              BIGINT NOT NULL DEFAULT 0,
    "active_view_measurable_impressions"   BIGINT NOT NULL DEFAULT 0,
    "active_view_measurability"            NUMERIC(12,8) NOT NULL DEFAULT 0,
    "absolute_top_impression_percentage"   NUMERIC(12,8) NOT NULL DEFAULT 0,
    "top_impression_percentage"            NUMERIC(12,8) NOT NULL DEFAULT 0,
    "search_impression_share"              NUMERIC(12,8) NOT NULL DEFAULT 0,
    "search_budget_lost_impression_share"  NUMERIC(12,8) NOT NULL DEFAULT 0,
    "search_rank_lost_impression_share"    NUMERIC(12,8) NOT NULL DEFAULT 0,
    "search_click_share"                   NUMERIC(12,8) NOT NULL DEFAULT 0,
    "content_impression_share"             NUMERIC(12,8) NOT NULL DEFAULT 0,
    "content_budget_lost_impression_share" NUMERIC(12,8) NOT NULL DEFAULT 0,
    "content_rank_lost_impression_share"   NUMERIC(12,8) NOT NULL DEFAULT 0,
    "synced_at"                            TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "google_ads_daily_metrics_pkey" PRIMARY KEY ("stat_date", "customer_id", "campaign_id")
);

CREATE INDEX IF NOT EXISTS "idx_gadm_campaign" ON "data"."google_ads_daily_metrics"("campaign_id");
CREATE INDEX IF NOT EXISTS "idx_gadm_customer" ON "data"."google_ads_daily_metrics"("customer_id");