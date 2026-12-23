-- Adjust 应用包日表（2026-12-23）：日 × 应用包(app) × 渠道(network)。
-- 由 lib/server/integrations/adjust-sync.ts 与 data.adjust_daily_metrics 同批写入；
-- 用途：渠道总体情况表按「network + app 包名」归类（规则见 lib/server/reports/adjust-channel-rules.ts）。
-- 为何单独建表：data.adjust_daily_metrics 的 5 维主键不含 app，加入会使行数成倍增长并影响现有消费方。
-- IF NOT EXISTS，与 ensureAppTable 幂等共存，改列须两边同步。
CREATE TABLE IF NOT EXISTS "data"."adjust_daily_app_metrics" (
  "stat_date"         DATE NOT NULL,
  "app"               TEXT NOT NULL,
  "network"           TEXT NOT NULL,
  "installs"          BIGINT NOT NULL DEFAULT 0,
  "register_cnt"      BIGINT NOT NULL DEFAULT 0,
  "first_deposit_cnt" BIGINT NOT NULL DEFAULT 0,
  "synced_at"         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY ("stat_date", "app", "network")
);
