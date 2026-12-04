-- Google Ads 事件转化独立表：日×客户账户×Campaign×转化动作 4 维主键。
-- 事件（转化动作）会持续新增，同步按 segments.conversion_action 分段拉全部动作，不再枚举固定动作。
-- action：转化动作 ID（资源名末段）；action_name：动作名快照；action_aliasname：Google 类别中文别称。
-- conversions / all_conversions 可含小数归因信用，NUMERIC(18,4) 与日报表 conversions 列一致。
-- 由 lib/server/integrations/google-ads-sync.ts 同步写入（每日先日报表后本表）；
-- IF NOT EXISTS 与 ensureEventTable 幂等共存。

CREATE TABLE IF NOT EXISTS "data"."google_ads_daily_event_metrics" (
  "stat_date"        DATE NOT NULL,
  "customer_id"      TEXT NOT NULL,
  "campaign_id"      TEXT NOT NULL,
  "action"           TEXT NOT NULL,
  "campaign_name"    TEXT NOT NULL DEFAULT '',
  "action_name"      TEXT NOT NULL DEFAULT '',
  "action_aliasname" TEXT NOT NULL DEFAULT '',
  "conversions"      NUMERIC(18,4) NOT NULL DEFAULT 0,
  "all_conversions"  NUMERIC(18,4) NOT NULL DEFAULT 0,
  "synced_at"        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("stat_date", "customer_id", "campaign_id", "action")
);
CREATE INDEX IF NOT EXISTS "idx_gadem_campaign" ON "data"."google_ads_daily_event_metrics"("campaign_id");
CREATE INDEX IF NOT EXISTS "idx_gadem_customer" ON "data"."google_ads_daily_event_metrics"("customer_id");

-- 旧 S2S 事件列逻辑删除（历史值不迁移，需要时按区间重跑同步回填事件表）
ALTER TABLE "data"."google_ads_daily_metrics" DROP COLUMN IF EXISTS "firstdeposit_s2s";
ALTER TABLE "data"."google_ads_daily_metrics" DROP COLUMN IF EXISTS "register_s2s";