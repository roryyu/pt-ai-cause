/**
 * 每日数据报告订阅（cause.report_subscriptions）与按订阅投递
 *
 * 管理页维护「企业邮箱 + 订阅的报告」；定时脚本发送全部启用的订阅，
 * 管理页「立即发送」可指定订阅（含未启用的），发送结果回写最近一次状态。
 */
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { ApiError } from "@/lib/server/api-error";
import { createLarkClient } from "@/lib/server/integrations/lark";
import {
  runDailyReportDelivery,
  type DeliveryTarget,
  type LarkReportClient,
  type RecipientResult,
  type ReportKind,
} from "./daily-report-delivery";

/** 订阅列表出口字段（不含内部字段） */
export const SUBSCRIPTION_SELECT = {
  id: true,
  email: true,
  name: true,
  googleReport: true,
  adjustReport: true,
  enabled: true,
  lastSentAt: true,
  lastStatus: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} as const;

export interface SubscriptionRow {
  id: string;
  email: string;
  googleReport: boolean;
  adjustReport: boolean;
}

/** 订阅 → 投递目标（未勾选任何报告的订阅 reports 为空，发送时记为跳过） */
export function toTarget(s: SubscriptionRow): DeliveryTarget {
  const reports: ReportKind[] = [];
  if (s.googleReport) reports.push("google");
  if (s.adjustReport) reports.push("adjust");
  return { email: s.email, reports };
}

/** 按 env 凭据创建 Lark 客户端；未配置时抛 503（管理页据此提示） */
export function larkClientFromEnv(): LarkReportClient {
  if (!env.LARK_APP_ID || !env.LARK_APP_SECRET) {
    throw new ApiError(503, "LARK_NOT_CONFIGURED", "未配置 Lark 应用凭据（LARK_APP_ID / LARK_APP_SECRET），无法发送");
  }
  return createLarkClient({ appId: env.LARK_APP_ID, appSecret: env.LARK_APP_SECRET });
}

export interface DeliverOptions {
  endDate: string;
  /** 指定订阅 ID（立即发送）；缺省为全部启用的订阅（定时发送） */
  ids?: string[];
  force?: boolean;
  client?: LarkReportClient;
  log?: (msg: string) => void;
  renderPdfs?: (htmls: string[]) => Promise<Uint8Array[]>;
}

export interface SubscriptionDeliveryResult extends RecipientResult {
  id: string;
}

/** 按订阅发送日报并回写最近一次发送结果 */
export async function deliverToSubscriptions(opts: DeliverOptions): Promise<SubscriptionDeliveryResult[]> {
  const subs = await prisma.reportSubscription.findMany({
    where: opts.ids ? { id: { in: opts.ids } } : { enabled: true },
    orderBy: { createdAt: "asc" },
    select: { id: true, email: true, googleReport: true, adjustReport: true },
  });
  if (opts.ids && subs.length !== new Set(opts.ids).size) throw new ApiError(404, "REPORT_SUBSCRIPTION_NOT_FOUND", "部分订阅不存在或已删除");
  if (!subs.length) return [];

  const client = opts.client ?? larkClientFromEnv();
  const results = await runDailyReportDelivery({
    endDate: opts.endDate,
    targets: subs.map(toTarget),
    client,
    force: opts.force,
    log: opts.log,
    renderPdfs: opts.renderPdfs,
  });

  const idByEmail = new Map(subs.map((s) => [s.email, s.id]));
  const now = new Date();
  const out = results.map((r) => ({ ...r, id: idByEmail.get(r.email)! }));
  await Promise.all(
    out.map((r) =>
      prisma.reportSubscription.update({
        where: { id: r.id },
        data: {
          lastStatus: r.status,
          lastError: r.error ?? null,
          ...(r.status === "sent" ? { lastSentAt: now } : {}),
        },
      }),
    ),
  );
  return out;
}
