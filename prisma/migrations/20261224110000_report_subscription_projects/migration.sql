-- 报告订阅按收件人选择项目：每个项目单独一份投放日报
-- 存量收件人默认只收 PT Gaming，与改版前一致

ALTER TABLE "report_subscriptions" ADD COLUMN IF NOT EXISTS "projects" TEXT[] NOT NULL DEFAULT ARRAY['PT Gaming']::TEXT[];
