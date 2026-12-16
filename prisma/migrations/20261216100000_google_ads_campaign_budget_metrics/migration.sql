-- Google Ads Campaign 预算日表（2026-12-16）。
-- 由 lib/server/integrations/google-ads-sync.ts 同步写入（每日：日报表 → 事件表 → 关键词表 → 素材表 → 搜索词表 → tCPA 表 → 预算表）；
-- 全部 IF NOT EXISTS，与 ensureBudgetTable 幂等共存，改列须两边同步（tests/google-ads-sync.test.ts 逐列核对）。
--
-- ─── 预算日表：日×客户账户×Campaign ───
-- 数据源：FROM campaign 按 segments.date 分段 + campaign_budget.*（v26）。
-- 关键口径：campaign_budget.* 是查询当时的当前值，按过去日期查询也返回今天的预算，
--   所以当日预算 = 当前值 + change_event 近 30 天预算变更记录倒推（取当日结束时的预算）：
--   budget_amount_source = change_history —— 近 30 天内，按变更记录精确还原
--                        = estimated      —— 早于 30 天（或变更记录拉取失败 / 窗口内新建的预算），取已知最早值，可能不准
--   budget_change_count —— 当日调整预算的次数（一天内多次调整时 budget_amount 为当日最后的值）
-- budget_utilization = cost / budget_amount（仅 DAILY 周期且预算 > 0；共享预算按整笔预算算，仅供参考；可超过 1，Google 允许单日超支）
-- 预算名称 / 周期 / 投放方式 / 共享 / 引用数 / 总预算 / 推荐预算、campaign_status / bidding_strategy_type 为同步当时的快照。
-- 只落当日有投放数据的 Campaign（Google 省略无指标日），与日报表一致。
-- 关联：与 data.google_ads_daily_metrics 主键一致（stat_date, customer_id, campaign_id），可直接 JOIN；
--       日报表的 budget_amount 是同步当时的预算快照，历史预算以本表为准。
CREATE TABLE IF NOT EXISTS "data"."google_ads_daily_campaign_budget_metrics" (
  "stat_date"                                DATE NOT NULL,
  "customer_id"                              TEXT NOT NULL,
  "campaign_id"                              TEXT NOT NULL,
  "currency_code"                            TEXT NOT NULL DEFAULT '',
  "campaign_name"                            TEXT NOT NULL DEFAULT '',
  "campaign_status"                          TEXT NOT NULL DEFAULT '',
  "advertising_channel_type"                 TEXT NOT NULL DEFAULT '',
  "bidding_strategy_type"                    TEXT NOT NULL DEFAULT '',
  "budget_id"                                TEXT NOT NULL DEFAULT '',
  "budget_name"                              TEXT NOT NULL DEFAULT '',
  "budget_status"                            TEXT NOT NULL DEFAULT '',
  "budget_period"                            TEXT NOT NULL DEFAULT '',
  "budget_type"                              TEXT NOT NULL DEFAULT '',
  "budget_delivery_method"                   TEXT NOT NULL DEFAULT '',
  "budget_explicitly_shared"                 TEXT NOT NULL DEFAULT '',
  "budget_reference_count"                   INTEGER NOT NULL DEFAULT 0,
  "budget_amount_micros"                     BIGINT NOT NULL DEFAULT 0,
  "budget_amount"                            NUMERIC(18,6) NOT NULL DEFAULT 0,
  "budget_amount_source"                     TEXT NOT NULL DEFAULT '',
  "budget_change_count"                      INTEGER NOT NULL DEFAULT 0,
  "total_budget_amount_micros"               BIGINT NOT NULL DEFAULT 0,
  "total_budget_amount"                      NUMERIC(18,6) NOT NULL DEFAULT 0,
  "recommended_budget_amount_micros"         BIGINT NOT NULL DEFAULT 0,
  "recommended_budget_amount"                NUMERIC(18,6) NOT NULL DEFAULT 0,
  "impressions"                              BIGINT NOT NULL DEFAULT 0,
  "clicks"                                   BIGINT NOT NULL DEFAULT 0,
  "cost_micros"                              BIGINT NOT NULL DEFAULT 0,
  "cost"                                     NUMERIC(18,6) NOT NULL DEFAULT 0,
  "conversions"                              NUMERIC(18,4) NOT NULL DEFAULT 0,
  "budget_utilization"                       NUMERIC(12,8) NOT NULL DEFAULT 0,
  "search_budget_lost_impression_share"      NUMERIC(12,8) NOT NULL DEFAULT 0,
  "search_budget_lost_top_impression_share"  NUMERIC(12,8) NOT NULL DEFAULT 0,
  "content_budget_lost_impression_share"     NUMERIC(12,8) NOT NULL DEFAULT 0,
  "synced_at"                                TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("stat_date", "customer_id", "campaign_id")
);
CREATE INDEX IF NOT EXISTS "idx_gadbudget_campaign" ON "data"."google_ads_daily_campaign_budget_metrics"("campaign_id");
CREATE INDEX IF NOT EXISTS "idx_gadbudget_customer" ON "data"."google_ads_daily_campaign_budget_metrics"("customer_id");
