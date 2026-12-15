/**
 * 每日数据报告的生成与 Lark 投递
 *
 * 职责边界：Decision 经 Lark 发「转化率告警」，Cause 经 Lark 发「数据分析日报」，两边各自持有 Lark 客户端与凭据。
 *
 * 投递流程（定时脚本 scripts/send-daily-reports.ts 与管理页「立即发送」共用 runDailyReportDelivery）：
 *   1. 按收件人订阅的报告（Google Ads / Adjust）只生成需要的报表：取数 → 大模型生成约 100 字综述
 *      （report-summary.ts，失败时规则兜底）→ 综述拼入 HTML → PDF
 *   2. 每个收件人（邮箱私聊，或 oc_ 开头的群 ID 发到群里），按订阅的报告逐份发送：该报告的综述文字 + 该报告 PDF
 *      （Google Ads 一条综述 + PDF，Adjust 一条综述 + PDF；综述与 PDF 第 1 页「报告综述」一致）
 *   3. 成功后在 .deliveries/lark-reports/<日期>/ 落标记文件，同日重跑跳过已送达的收件人（force 强制重发）
 * 去重：每条消息的 uuid 由「日期 + 收件人 + 消息类型」确定性生成，失败重试复用同一 uuid，
 * Lark 在 1 小时窗口内不会重复投递；跨天/重跑的去重靠标记文件。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ApiError } from "@/lib/server/api-error";
import { isChatId, type createLarkClient } from "@/lib/server/integrations/lark";
import { ADJUST_LAYOUT, loadAdjustDailyReport, renderAdjustDailyReportHtml } from "./adjust-daily-report";
import type { DailyReport } from "./daily-report-core";
import { GOOGLE_ADS_LAYOUT, loadGoogleAdsDailyReport, renderGoogleAdsDailyReportHtml } from "./google-ads-daily-report";
import { summarizeReport, type ReportSummary } from "./report-summary";

/** 标记文件根目录（服务器上 .deliveries 为持久化 bind mount） */
export const DEFAULT_MARKER_DIR = join(process.cwd(), ".deliveries", "lark-reports");

/** 报告标题（PDF、综述输入与 Lark 文字消息共用） */
const REPORT_TITLES: Record<ReportKind, string> = { google: "Google Ads 投放日报", adjust: "Adjust 投放日报" };

/** 报告种类（发送顺序即此顺序） */
export const REPORT_KINDS = ["google", "adjust"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export const REPORT_LABELS: Record<ReportKind, string> = { google: "Google Ads", adjust: "Adjust" };

export type LarkReportClient = Pick<ReturnType<typeof createLarkClient>, "sendText" | "uploadFile" | "sendFile">;

/** 投递目标：收件人邮箱 + 订阅的报告 */
export interface DeliveryTarget {
  email: string;
  reports: ReportKind[];
}

/** 一份已生成的报表 */
export interface BuiltReport {
  kind: ReportKind;
  report: DailyReport;
  html: string;
  fileName: string;
  /** 报告综述（大模型生成或规则兜底；Lark 文字消息正文，与 PDF 第 1 页一致） */
  summary: ReportSummary;
}

/** 一份待发送的报表（含 PDF 字节） */
export interface ReportWithPdf extends BuiltReport {
  pdf: Uint8Array;
}

/** 综述来源日志：AI 生成或规则兜底（附原因） */
export function summaryLog(b: Pick<BuiltReport, "kind" | "summary">): string {
  return b.summary.source === "ai"
    ? `${REPORT_LABELS[b.kind]} 综述：大模型生成`
    : `${REPORT_LABELS[b.kind]} 综述：规则兜底（${b.summary.reason ?? "未知原因"}）`;
}

/** 取数、生成综述并渲染指定的报表（缺省两份），按 REPORT_KINDS 顺序返回；两份报告并行生成 */
export async function buildDailyReports(
  endDate: string,
  kinds: readonly ReportKind[] = REPORT_KINDS,
  summarize: typeof summarizeReport = summarizeReport,
): Promise<BuiltReport[]> {
  const jobs: Array<Promise<BuiltReport>> = [];
  if (kinds.includes("google")) {
    jobs.push((async () => {
      const report = await loadGoogleAdsDailyReport(endDate);
      const summary = await summarize(REPORT_TITLES.google, report, GOOGLE_ADS_LAYOUT);
      return { kind: "google", report, summary, html: renderGoogleAdsDailyReportHtml(report, summary.text), fileName: `google-ads-daily-${endDate}.pdf` };
    })());
  }
  if (kinds.includes("adjust")) {
    jobs.push((async () => {
      const report = await loadAdjustDailyReport(endDate);
      const summary = await summarize(REPORT_TITLES.adjust, report, ADJUST_LAYOUT);
      return { kind: "adjust", report, summary, html: renderAdjustDailyReportHtml(report, summary.text), fileName: `adjust-daily-${endDate}.pdf` };
    })());
  }
  return Promise.all(jobs);
}

/** 规范化收件人：Lark 群 ID（oc_ 开头）原样保留；邮箱去空白、转小写并校验。非法时抛 400 */
export function normalizeRecipient(raw: string): string {
  const value = raw.trim();
  if (isChatId(value)) return value;
  const email = value.toLowerCase();
  if (!z.email().safeParse(email).success) {
    throw new ApiError(400, "LARK_REPORT_RECIPIENT_INVALID", `收件人须为邮箱或 Lark 群 ID（oc_ 开头）：${raw}`);
  }
  return email;
}

/** 解析逗号/分号/空白分隔的收件人（邮箱或群 ID）：去重，非法项直接报错（配置错误不应静默忽略） */
export function parseRecipients(raw: string | undefined): string[] {
  const list = (raw ?? "").split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((e) => !isChatId(e) && !z.email().safeParse(e.toLowerCase()).success);
  if (bad.length) throw new ApiError(400, "LARK_REPORT_RECIPIENT_INVALID", `收件人须为邮箱或 Lark 群 ID（oc_ 开头）：${bad.join(", ")}`);
  return [...new Set(list.map(normalizeRecipient))];
}

/** 确定性 uuid（36 位，8-4-4-4-12 形态），同一输入重试时 Lark 可去重 */
export function reportUuid(...parts: string[]): string {
  const h = createHash("sha256").update(parts.join("|")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const SCOPE_TEXT: Record<ReportKind, (r: DailyReport) => string> = {
  google: (r) => `${r.campaignCount} 个运行中 Campaign`,
  adjust: (r) => `${r.campaignCount} 个渠道（已排除 Google 渠道）`,
};

/** 单份报告的 Lark 文字消息：标题 + 统计周期 + 报告综述（紧接着发送该报告 PDF） */
export function buildReportText(b: Pick<BuiltReport, "kind" | "report" | "summary">): string {
  const { current, previous } = b.report.windows;
  return [
    `【${REPORT_TITLES[b.kind]}】数据截至 ${b.report.endDate}`,
    `统计周期：${current.from} ~ ${current.to}（近 14 天），对比 ${previous.from} ~ ${previous.to}；范围：${SCOPE_TEXT[b.kind](b.report)}`,
    "",
    "报告综述：",
    b.summary.text,
    "",
    "详见下方 PDF 报告。",
  ].join("\n");
}

export interface RecipientResult {
  email: string;
  status: "sent" | "skipped" | "failed";
  reports: ReportKind[];
  messageIds?: string[];
  error?: string;
}

export interface SendOptions {
  endDate: string;
  targets: DeliveryTarget[];
  /** 已生成的报表（须覆盖 targets 订阅的全部种类） */
  reports: ReportWithPdf[];
  client: LarkReportClient;
  markerDir?: string;
  /** 忽略标记文件强制重发（uuid 加盐，避免被 Lark 1 小时去重吞掉） */
  force?: boolean;
  /** 单条消息最多尝试次数（仅对可重试错误生效） */
  maxAttempts?: number;
  /** 重试等待（毫秒），测试时可置 0 */
  backoffMs?: number;
  log?: (msg: string) => void;
  now?: () => Date;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const errorText = (e: unknown) => (e instanceof ApiError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e));
const markerPath = (dir: string, date: string, email: string) =>
  join(dir, date, `${createHash("sha256").update(email).digest("hex").slice(0, 16)}.json`);

async function alreadySent(path: string): Promise<boolean> {
  try {
    return JSON.parse(await readFile(path, "utf8"))?.status === "sent";
  } catch {
    return false;
  }
}

/** 订阅种类按 REPORT_KINDS 顺序去重 */
const orderedKinds = (kinds: readonly ReportKind[]) => REPORT_KINDS.filter((k) => kinds.includes(k));

/** 向全部收件人按订阅逐份发送「综述文字 + PDF」；单个收件人失败不影响其他人 */
export async function sendDailyReports(opts: SendOptions): Promise<RecipientResult[]> {
  const dir = opts.markerDir ?? DEFAULT_MARKER_DIR;
  const log = opts.log ?? (() => {});
  const maxAttempts = opts.maxAttempts ?? 3;
  const backoff = opts.backoffMs ?? 5_000;
  const now = opts.now ?? (() => new Date());
  const salt = opts.force ? `force:${now().toISOString()}` : "";
  const byKind = new Map(opts.reports.map((r) => [r.kind, r]));

  /** 可重试错误按指数退避重试，重试复用同一 uuid */
  async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const retryable = e instanceof ApiError && e.retryable;
        if (!retryable || attempt >= maxAttempts) throw e;
        log(`   ${label} 第 ${attempt} 次失败（${errorText(e)}），${(backoff * attempt) / 1000}s 后重试`);
        await sleep(backoff * attempt);
      }
    }
  }

  const results: RecipientResult[] = [];
  const pending: DeliveryTarget[] = [];
  for (const t of opts.targets) {
    const reports = orderedKinds(t.reports);
    if (!reports.length) {
      results.push({ email: t.email, status: "skipped", reports, error: "未订阅任何报告" });
    } else if (!opts.force && (await alreadySent(markerPath(dir, opts.endDate, t.email)))) {
      log(`→ ${t.email}：${opts.endDate} 已发送过，跳过（force 可重发）`);
      results.push({ email: t.email, status: "skipped", reports });
    } else pending.push({ email: t.email, reports });
  }
  // 按传入收件人顺序返回（跳过的先入列，这里还原顺序便于调用方逐行对应）
  const order = new Map(opts.targets.map((t, i) => [t.email, i]));
  const inTargetOrder = () => results.sort((a, b) => order.get(a.email)! - order.get(b.email)!);
  if (!pending.length) return inTargetOrder();

  // 只上传待发收件人需要的文件，每份只传一次，file_key 发给所有收件人
  const fileKeys = new Map<ReportKind, string>();
  for (const kind of orderedKinds(pending.flatMap((t) => t.reports))) {
    const r = byKind.get(kind);
    if (!r) throw new Error(`缺少 ${REPORT_LABELS[kind]} 报表`);
    fileKeys.set(kind, await withRetry(`上传 ${r.fileName}`, () => opts.client.uploadFile({ fileName: r.fileName, fileType: "pdf", data: r.pdf })));
  }

  for (const t of pending) {
    try {
      const ids: string[] = [];
      // 逐份发送：该报告综述文字 → 该报告 PDF，Lark 会话里两份报告各自成组
      for (const kind of t.reports) {
        const r = byKind.get(kind)!;
        const text = buildReportText(r);
        const sentText = await withRetry(`${t.email} ${REPORT_LABELS[kind]} 综述`, () =>
          opts.client.sendText({ email: t.email, text, uuid: reportUuid("cause-daily-report", opts.endDate, t.email, `text:${kind}`, salt) }));
        ids.push(sentText.messageId);
        const sent = await withRetry(`${t.email} ${r.fileName}`, () =>
          opts.client.sendFile({ email: t.email, fileKey: fileKeys.get(kind)!, uuid: reportUuid("cause-daily-report", opts.endDate, t.email, kind, salt) }));
        ids.push(sent.messageId);
      }
      await mkdir(join(dir, opts.endDate), { recursive: true });
      await writeFile(
        markerPath(dir, opts.endDate, t.email),
        JSON.stringify({ status: "sent", email: t.email, endDate: opts.endDate, reports: t.reports, sentAt: now().toISOString(), messageIds: ids }, null, 2),
      );
      log(`✅ ${t.email}：已发送 ${t.reports.map((k) => `${REPORT_LABELS[k]} 综述 + PDF`).join("，")}`);
      results.push({ email: t.email, status: "sent", reports: t.reports, messageIds: ids });
    } catch (e) {
      log(`❌ ${t.email}：发送失败（${errorText(e)}）`);
      results.push({ email: t.email, status: "failed", reports: t.reports, error: errorText(e) });
    }
  }
  return inTargetOrder();
}

export interface RunDeliveryOptions extends Omit<SendOptions, "reports"> {
  /** PDF 打印实现（默认 pdf.ts 的无头浏览器），测试可注入 */
  renderPdfs?: (htmls: string[]) => Promise<Uint8Array[]>;
}

/** 一站式投递：按订阅生成所需报表 → 打印 PDF → 发送（定时脚本与「立即发送」共用） */
export async function runDailyReportDelivery(opts: RunDeliveryOptions): Promise<RecipientResult[]> {
  const kinds = orderedKinds(opts.targets.flatMap((t) => t.reports));
  if (!kinds.length) return sendDailyReports({ ...opts, reports: [] });
  const built = await buildDailyReports(opts.endDate, kinds);
  for (const b of built) opts.log?.(summaryLog(b));
  const render = opts.renderPdfs ?? (await import("./pdf")).renderPdfs;
  const pdfs = await render(built.map((b) => b.html));
  return sendDailyReports({ ...opts, reports: built.map((b, i) => ({ ...b, pdf: pdfs[i]! })) });
}
