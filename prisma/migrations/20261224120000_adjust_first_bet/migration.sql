-- Adjust 主表增加两个事件计数（2026-12-24）：首次投注（FirstBet）、首充且投注（FirstDepositBet / FirstDeposit&Bet）。
-- 存量行先为 0，须重拉历史后才有数（见 doc/deploy20261224.md 第 5 节）。
-- adjust_daily_metrics 由 ensureTable 建表、可能尚不存在，故用 IF EXISTS；改列须与 adjust-sync.ts 两边同步。
ALTER TABLE IF EXISTS "data"."adjust_daily_metrics"
  ADD COLUMN IF NOT EXISTS "first_bet_cnt" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "first_deposit_bet_cnt" BIGINT NOT NULL DEFAULT 0;
