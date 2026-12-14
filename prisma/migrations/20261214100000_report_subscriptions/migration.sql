-- 每日数据报告订阅：经 Lark 私聊接收 PDF 日报的企业邮箱与订阅的报告（Google Ads / Adjust）
-- 定时发送（scripts/send-daily-reports.ts）与管理页「立即发送」共用，最近一次发送结果回写本表

-- CreateTable
CREATE TABLE IF NOT EXISTS "report_subscriptions" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT '',
    "google_report" BOOLEAN NOT NULL DEFAULT true,
    "adjust_report" BOOLEAN NOT NULL DEFAULT true,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "last_sent_at" TIMESTAMPTZ(3),
    "last_status" TEXT,
    "last_error" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "report_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "report_subscriptions_email_key" ON "report_subscriptions"("email");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "report_subscriptions_enabled_idx" ON "report_subscriptions"("enabled");
