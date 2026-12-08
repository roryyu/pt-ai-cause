-- Google Ads Campaign 目标 CPA（tCPA）日表（2026-12-08）。
-- 由 lib/server/integrations/google-ads-sync.ts 同步写入（每日：日报表 → 事件表 → 关键词表 → 素材表 → 搜索词表 → tCPA 表）；
-- 全部 IF NOT EXISTS，与 ensureTcpaTable 幂等共存，改列须两边同步（tests/google-ads-sync.test.ts 逐列核对）。
--
-- ─── tCPA 日表：日×客户账户×Campaign ───
-- 数据源：FROM campaign 的 metrics.average_target_cpa_micros（v26，按天，仅 Campaign 级可查）。
-- 层级：tCPA 是 Campaign 级出价设置，有两种设置位置，本指标都覆盖：
--   campaign.target_cpa.target_cpa_micros                    —— 出价策略 TARGET_CPA（旧式 / Demand Gen 等）
--   campaign.maximize_conversions.target_cpa_micros          —— 尽可能提高转化次数 + 设定目标 CPA（Search / PMax 常用）
--   ad_group 可单独覆盖（ad_group.target_cpa_micros），但极少使用，且历史值 API 不提供，本表不含。
-- 口径：
--   average_target_cpa —— 当日平均目标 CPA（账户币种）；当天改过目标时为当日流量加权平均
--                         （如 11-09 13:55 由 19 调到 19.5，当日记 19.337）；改目标当天偶有尚未生效记为无值的情况
--   只落当日实际有 tCPA 的行（GAQL 过滤 average_target_cpa_micros > 0）：
--     CPM / 点击出价、或只开「尽可能提高转化次数」未设目标的 Campaign 不入表
--   cost / conversions / cost_per_conversion 为当日实际值，用于与目标对比（实际 CPA = cost / conversions）
--   campaign_status / bidding_strategy_type 为同步当时的快照（非当日值），与日报表同口径
-- 关联：与 data.google_ads_daily_metrics 主键一致（stat_date, customer_id, campaign_id），可直接 JOIN。
CREATE TABLE IF NOT EXISTS "data"."google_ads_daily_campaign_tcpa_metrics" (
  "stat_date"                 DATE NOT NULL,
  "customer_id"               TEXT NOT NULL,
  "campaign_id"               TEXT NOT NULL,
  "currency_code"             TEXT NOT NULL DEFAULT '',
  "campaign_name"             TEXT NOT NULL DEFAULT '',
  "campaign_status"           TEXT NOT NULL DEFAULT '',
  "advertising_channel_type"  TEXT NOT NULL DEFAULT '',
  "bidding_strategy_type"     TEXT NOT NULL DEFAULT '',
  "average_target_cpa_micros" BIGINT NOT NULL DEFAULT 0,
  "average_target_cpa"        NUMERIC(18,6) NOT NULL DEFAULT 0,
  "impressions"               BIGINT NOT NULL DEFAULT 0,
  "clicks"                    BIGINT NOT NULL DEFAULT 0,
  "cost_micros"               BIGINT NOT NULL DEFAULT 0,
  "cost"                      NUMERIC(18,6) NOT NULL DEFAULT 0,
  "conversions"               NUMERIC(18,4) NOT NULL DEFAULT 0,
  "conversions_value"         NUMERIC(18,4) NOT NULL DEFAULT 0,
  "all_conversions"           NUMERIC(18,4) NOT NULL DEFAULT 0,
  "cost_per_conversion"       NUMERIC(18,6) NOT NULL DEFAULT 0,
  "synced_at"                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("stat_date", "customer_id", "campaign_id")
);
CREATE INDEX IF NOT EXISTS "idx_gadtcpa_campaign" ON "data"."google_ads_daily_campaign_tcpa_metrics"("campaign_id");
CREATE INDEX IF NOT EXISTS "idx_gadtcpa_customer" ON "data"."google_ads_daily_campaign_tcpa_metrics"("customer_id");
