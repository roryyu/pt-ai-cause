/**
 * 每日数据报告订阅（cause.report_subscriptions）与按订阅投递
 *
 * 管理页维护收件人（企业邮箱或 Lark 群 ID）及其接收的日报；定时脚本发送全部启用的订阅，
 * 管理页「立即发送」可指定订阅（含未启用的），先受理再后台发送；两者的结果都回写最近一次状态。
 */
import { z } from "zod";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { ApiError } from "@/lib/server/api-error";
import { PT_GAMING } from "@/lib/server/integrations/adjust-projects";
import { createLarkClient } from "@/lib/server/integrations/lark";
import {
  DAILY_REPORTS,
  errorText,
  runProjectDeliveries,
  type DailyReportName,
  type LarkReportClient,
  type ProjectDeliveryResult,
} from "./daily-report-delivery";

/** 接收的日报（六个项目与「pt options」）：至少一个，去重并按固定顺序保存 */
export const ProjectsSchema = z
  .array(z.enum(DAILY_REPORTS))
  .min(1, "至少选择一份日报")
  .transform((list) => DAILY_REPORTS.filter((p) => list.includes(p)));
export const DEFAULT_PROJECTS: DailyReportName[] = [PT_GAMING];

/** 订阅列表出口字段（不含内部字段） */
export const SUBSCRIPTION_SELECT = {
  id: true,
  email: true,
  name: true,
  projects: true,
  enabled: true,
  lastSentAt: true,
  lastStatus: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} as const;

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
  /** 只处理这些日报（与收件人所选取交集）；缺省为收件人所选的全部 */
  projects?: readonly DailyReportName[];
  force?: boolean;
  client?: LarkReportClient;
  log?: (msg: string) => void;
  renderPdfs?: (htmls: string[]) => Promise<Uint8Array[]>;
}

export interface SubscriptionDeliveryResult extends ProjectDeliveryResult {
  id: string;
}

interface Target {
  id: string;
  email: string;
  projects: string[];
}
const TARGET_SELECT = { id: true, email: true, projects: true } as const;

/** 取待发送的订阅：指定 ids，或全部启用的订阅 */
async function findTargets(ids?: string[]): Promise<Target[]> {
  const subs = await prisma.reportSubscription.findMany({
    where: ids ? { id: { in: ids } } : { enabled: true },
    orderBy: { createdAt: "asc" },
    select: TARGET_SELECT,
  });
  if (ids && subs.length !== new Set(ids).size) throw new ApiError(404, "REPORT_SUBSCRIPTION_NOT_FOUND", "部分订阅不存在或已删除");
  return subs;
}

/** 发送并回写最近一次结果 */
async function deliverAndRecord(subs: Target[], client: LarkReportClient, opts: Omit<DeliverOptions, "ids" | "client">): Promise<SubscriptionDeliveryResult[]> {
  const wanted = opts.projects ?? DAILY_REPORTS;
  const recipients = subs
    .map((s) => ({ email: s.email, projects: wanted.filter((p) => s.projects.includes(p)) }))
    .filter((r) => r.projects.length > 0);
  const results = await runProjectDeliveries({
    endDate: opts.endDate,
    recipients,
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
          // 部分项目失败时仍有项目送达
          ...(r.projects.some((p) => p.status === "sent") ? { lastSentAt: now } : {}),
        },
      }),
    ),
  );
  return out;
}

/** 按订阅发送日报并回写最近一次发送结果（定时脚本：等待全部发完） */
export async function deliverToSubscriptions(opts: DeliverOptions): Promise<SubscriptionDeliveryResult[]> {
  const subs = await findTargets(opts.ids);
  if (!subs.length) return [];
  return deliverAndRecord(subs, opts.client ?? larkClientFromEnv(), opts);
}

/** 「发送中」超过此时长视为中断（如发送途中服务重启），允许重新发送 */
const SENDING_STALE_MS = 10 * 60_000;

/** 列表出口：中断的「发送中」显示为失败，避免一直卡住 */
export function presentSubscription<T extends { lastStatus?: string | null; lastError?: string | null; updatedAt?: Date }>(s: T): T {
  if (s.lastStatus !== "sending" || !s.updatedAt || Date.now() - s.updatedAt.getTime() < SENDING_STALE_MS) return s;
  return { ...s, lastStatus: "failed", lastError: "发送中断，可能未送达，请确认后重新发送" };
}

/**
 * 受理「立即发送」：校验后把订阅标为「发送中」并立即返回，由调用方在响应后执行 run。
 * 标记是条件更新，正在发送的订阅不会被重复受理；全部都在发送时返回 409。
 */
export async function startManualDelivery(endDate: string, ids?: string[]): Promise<{ ids: string[]; run: () => Promise<void> }> {
  const subs = await findTargets(ids);
  if (!subs.length) return { ids: [], run: async () => {} };
  const client = larkClientFromEnv();
  const claimed = await prisma.reportSubscription.updateManyAndReturn({
    where: {
      id: { in: subs.map((s) => s.id) },
      OR: [{ lastStatus: null }, { lastStatus: { not: "sending" } }, { updatedAt: { lt: new Date(Date.now() - SENDING_STALE_MS) } }],
    },
    data: { lastStatus: "sending", lastError: null },
    select: TARGET_SELECT,
  });
  if (!claimed.length) throw new ApiError(409, "REPORT_SENDING", "正在发送中，请勿重复点击");
  const claimedIds = claimed.map((s) => s.id);
  return {
    ids: claimedIds,
    run: async () => {
      try {
        await deliverAndRecord(claimed, client, { endDate, force: true, log: (m) => console.log(`[daily-report] ${m}`) });
      } catch (e) {
        // 响应已返回，异常只能写回状态供页面展示
        console.error("[daily-report] 立即发送失败", e);
        await prisma.reportSubscription.updateMany({
          where: { id: { in: claimedIds }, lastStatus: "sending" },
          data: { lastStatus: "failed", lastError: errorText(e) },
        });
      }
    },
  };
}
