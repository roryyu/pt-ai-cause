-- Adjust 两张日表增加项目字段（2026-12-24）：接入三个 Adjust 账户，按六个项目区分
-- （PT Gaming / Nustar / Okada / FBM / Hann / NWR，定义见 lib/server/integrations/adjust-projects.ts）。
-- 迁移前只同步过 PlayMate 账户，存量行全部属于 PT Gaming；写入方必须显式给出项目，故回填后去掉默认值。
-- 归因口径同时由动态归因改为首次归因：存量数据仍是旧口径，迁移后须按库内最早日期起重拉一遍（见 doc/sync.md 4.4）。
-- adjust_daily_metrics 由 ensureTable 建表、可能尚不存在，故用 IF EXISTS；改列须与 adjust-sync.ts 两边同步。
ALTER TABLE IF EXISTS "data"."adjust_daily_metrics" ADD COLUMN IF NOT EXISTS "project" TEXT NOT NULL DEFAULT 'PT Gaming';
ALTER TABLE IF EXISTS "data"."adjust_daily_metrics" ALTER COLUMN "project" DROP DEFAULT;
ALTER TABLE IF EXISTS "data"."adjust_daily_metrics" DROP CONSTRAINT IF EXISTS "adjust_daily_metrics_pkey";
ALTER TABLE IF EXISTS "data"."adjust_daily_metrics"
  ADD CONSTRAINT "adjust_daily_metrics_pkey" PRIMARY KEY ("project", "stat_date", "network", "country_code", "os_name", "campaign_network");

ALTER TABLE "data"."adjust_daily_app_metrics" ADD COLUMN IF NOT EXISTS "project" TEXT NOT NULL DEFAULT 'PT Gaming';
ALTER TABLE "data"."adjust_daily_app_metrics" ALTER COLUMN "project" DROP DEFAULT;
ALTER TABLE "data"."adjust_daily_app_metrics" DROP CONSTRAINT IF EXISTS "adjust_daily_app_metrics_pkey";
ALTER TABLE "data"."adjust_daily_app_metrics"
  ADD CONSTRAINT "adjust_daily_app_metrics_pkey" PRIMARY KEY ("project", "stat_date", "app", "network");
