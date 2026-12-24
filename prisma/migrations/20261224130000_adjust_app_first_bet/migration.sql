-- Adjust 应用包日表增加首次投注（FirstBet，2026-12-24）：「pt options」文字日报按渠道分类统计首投用。
-- 存量行先为 0，须重拉历史后才有数（见 doc/deploy20261224.md 第 5 节）；改列须与 adjust-sync.ts 两边同步。
ALTER TABLE "data"."adjust_daily_app_metrics" ADD COLUMN IF NOT EXISTS "first_bet_cnt" BIGINT NOT NULL DEFAULT 0;
