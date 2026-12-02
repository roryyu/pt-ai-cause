-- Google Ads 事件转化次数列（日×客户账户×Campaign 粒度不变）
-- firstdeposit_s2s：转化动作 Firstdeposit-s2s(7350359503) 的 all_conversions 次数
-- register_s2s：转化动作 Register-s2s(7336832633) 的 all_conversions 次数
-- 口径为匹配到广告互动的回传事件全量（可含小数归因信用），故 NUMERIC(18,4)，与 conversions 列一致。
-- 由 lib/server/integrations/google-ads-sync.ts 同步写入；IF NOT EXISTS 与 ensureTable 幂等共存。

ALTER TABLE "data"."google_ads_daily_metrics" ADD COLUMN IF NOT EXISTS "firstdeposit_s2s" NUMERIC(18,4) NOT NULL DEFAULT 0;
ALTER TABLE "data"."google_ads_daily_metrics" ADD COLUMN IF NOT EXISTS "register_s2s" NUMERIC(18,4) NOT NULL DEFAULT 0;