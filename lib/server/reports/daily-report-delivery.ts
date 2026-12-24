/**
 * 每日投放日报的生成与 Lark 投递：六个项目各一份，互相独立
 *
 * 职责边界：Decision 经 Lark 发「转化率告警」，Cause 经 Lark 发「数据分析日报」，两边各自持有 Lark 客户端与凭据。
 *
 * 投递流程（定时脚本 scripts/send-daily-reports.ts 与管理页「立即发送」共用 runProjectDeliveries）：
 *   0. 按项目依次执行下列步骤，每个项目只发给选了它的收件人；某个项目失败不影响其他项目
 *   1. 当日都已送达则不取数；否则由 channel-overview.ts 一次取数，得到综述文字、总体情况图与详细数据 PDF
 *   2. 每个收件人（邮箱私聊，或 oc_ 开头的群 ID 发到群里）依次收到：综述 → 总体情况图 → 详细数据 PDF
 *      图片截图或上传失败时只跳过图片；日报生成失败（如缺数据）时全部待发收件人记为失败，补数后重跑即可
 *   3. 成功后在 .deliveries/lark-reports/<日期>/ 按「收件人 + 项目」落标记文件，同日重跑跳过已送达的（force 强制重发）
 * 去重：每条消息的 uuid 由「日期 + 项目 + 收件人 + 消息类型」确定性生成，失败重试复用同一 uuid，
 * Lark 在 1 小时窗口内不会重复投递；跨天/重跑的去重靠标记文件。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ApiError } from "@/lib/server/api-error";
import { ADJUST_PROJECTS, PT_GAMING, projectSlug, type AdjustProject } from "@/lib/server/integrations/adjust-projects";
import { isChatId, type createLarkClient } from "@/lib/server/integrations/lark";
import { renderChannelDetailHtml } from "./channel-detail-report";
import { loadChannelOverview, renderChannelOverviewHtml } from "./channel-overview";
import { H5_MISSING_NOTE, summarizeOverview, summaryTitle } from "./overview-summary";
import type { CompleteFn } from "./report-summary";

/** 标记文件根目录（服务器上 .deliveries 为持久化 bind mount） */
export const DEFAULT_MARKER_DIR = join(process.cwd(), ".deliveries", "lark-reports");

export type LarkReportClient = Pick<ReturnType<typeof createLarkClient>, "sendText" | "uploadFile" | "sendFile" | "uploadImage" | "sendImage">;

/** 待发送的日报：综述文字、详细数据 PDF 与总体情况图（截图失败时缺省） */
export interface DailyReport {
  project: AdjustProject;
  endDate: string;
  summary: string;
  pdf: { fileName: string; data: Uint8Array };
  image?: { fileName: string; data: Uint8Array };
}

export interface RenderOptions {
  log?: (msg: string) => void;
  /** PDF 打印与 PNG 截图实现（默认 pdf.ts 的无头浏览器），测试可注入 */
  renderPdfs?: (htmls: string[]) => Promise<Uint8Array[]>;
  renderPng?: (html: string, selector: string) => Promise<Uint8Array>;
  /** 综述的模型调用（默认经统一模型网关），测试可注入 */
  complete?: CompleteFn;
}

/** 一次取数并生成某项目的日报；缺数据或 PDF 打印失败时抛错；截图失败只记日志；综述的模型调用失败时用规则版 */
export async function buildDailyReport(endDate: string, project: AdjustProject, opts: RenderOptions = {}): Promise<DailyReport> {
  const o = await loadChannelOverview(endDate, project);
  // 图和 PDF 都不带文字说明，未匹配来源只记日志，便于补充渠道规则
  if (o.h5Missing) opts.log?.(`⚠️ ${project} 昨日没有 Google Ads-H5 数据（此前有）：可能停投，也可能该账号同步失败，请核对同步日志`);
  if (o.pending.names.length) opts.log?.(`⚠️ 未匹配来源 ${o.pending.names.length} 个未计入日报：${o.pending.names.join("、")}`);
  const renderPdfs = opts.renderPdfs ?? (await import("./pdf")).renderPdfs;
  const renderPng = opts.renderPng ?? (await import("./pdf")).renderPng;
  // 模型较慢，与打印同时进行
  const [[pdf], summary] = await Promise.all([renderPdfs([renderChannelDetailHtml(o)]), summarizeOverview(o, opts.complete)]);
  if (summary.source === "rule") opts.log?.(`⚠️ ${project} 综述未用大模型，改用规则版：${summary.reason}`);
  let image: DailyReport["image"];
  try {
    image = { fileName: `${projectSlug(project)}-channel-overview-${endDate}.png`, data: await renderPng(renderChannelOverviewHtml(o), "#overview") };
  } catch (e) {
    opts.log?.(`⚠️ 总体情况图截图失败，本次不发送该图：${errorText(e)}`);
  }
  return {
    project, endDate, summary: o.h5Missing ? `${summary.text}\n\n${H5_MISSING_NOTE}` : summary.text, image,
    pdf: { fileName: `${projectSlug(project)}-channel-detail-${endDate}.pdf`, data: pdf! },
  };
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

/** Lark 文字消息：标题 + 综述 + 结尾提示（紧接着发送总体情况图与 PDF） */
export function buildReportText(r: Pick<DailyReport, "project" | "endDate" | "summary">, withImage: boolean): string {
  const footer = withImage ? "渠道总体情况见下图，详细数据见 PDF。" : "详细数据见下方 PDF。";
  return [summaryTitle(r.project, r.endDate), r.summary, "", footer].join("\n");
}

export interface RecipientResult {
  email: string;
  status: "sent" | "skipped" | "failed";
  messageIds?: string[];
  error?: string;
}

export interface RunDeliveryOptions extends RenderOptions {
  endDate: string;
  project: AdjustProject;
  /** 收件人：邮箱或 Lark 群 ID */
  recipients: string[];
  client: LarkReportClient;
  markerDir?: string;
  /** 忽略标记文件强制重发（uuid 加盐，避免被 Lark 1 小时去重吞掉） */
  force?: boolean;
  /** 单条消息最多尝试次数（仅对可重试错误生效） */
  maxAttempts?: number;
  /** 重试等待（毫秒），测试时可置 0 */
  backoffMs?: number;
  now?: () => Date;
  /** 日报生成实现（默认 buildDailyReport），测试可注入 */
  build?: (endDate: string, project: AdjustProject, opts: RenderOptions) => Promise<DailyReport>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const errorText = (e: unknown) => (e instanceof ApiError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e));
/** 标记文件：PT Gaming 沿用只含收件人的旧文件名，升级当天重跑不会重发 */
const markerPath = (dir: string, date: string, project: AdjustProject, email: string) =>
  join(dir, date, `${createHash("sha256").update(project === PT_GAMING ? email : `${email}|${project}`).digest("hex").slice(0, 16)}.json`);

async function alreadySent(path: string): Promise<boolean> {
  try {
    return JSON.parse(await readFile(path, "utf8"))?.status === "sent";
  } catch {
    return false;
  }
}

/** 生成一个项目的日报并逐个发送「综述 → 总体情况图 → PDF」；单个收件人失败不影响其他人，结果按传入顺序返回 */
export async function runDailyReportDelivery(opts: RunDeliveryOptions): Promise<RecipientResult[]> {
  const { endDate, project, client } = opts;
  const dir = opts.markerDir ?? DEFAULT_MARKER_DIR;
  const log = opts.log ?? (() => {});
  const maxAttempts = opts.maxAttempts ?? 3;
  const backoff = opts.backoffMs ?? 5_000;
  const now = opts.now ?? (() => new Date());
  const salt = opts.force ? `force:${now().toISOString()}` : "";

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

  const results = new Map<string, RecipientResult>();
  const inOrder = () => opts.recipients.map((email) => results.get(email)!);
  const pending: string[] = [];
  for (const email of opts.recipients) {
    if (!opts.force && (await alreadySent(markerPath(dir, endDate, project, email)))) {
      log(`→ ${email}：${endDate} ${project} 已发送过，跳过（force 可重发）`);
      results.set(email, { email, status: "skipped" });
    } else pending.push(email);
  }
  if (!pending.length) return inOrder();

  let report: DailyReport;
  try {
    report = await (opts.build ?? buildDailyReport)(endDate, project, opts);
  } catch (e) {
    const error = `日报生成失败：${errorText(e)}`;
    log(`❌ ${error}`);
    for (const email of pending) results.set(email, { email, status: "failed", error });
    return inOrder();
  }

  // 文件与图片各上传一次，key 发给所有收件人；图片上传失败不拖累综述与 PDF
  const { pdf, image } = report;
  const fileKey = await withRetry(`上传 ${pdf.fileName}`, () => client.uploadFile({ fileName: pdf.fileName, fileType: "pdf", data: pdf.data }));
  let imageKey: string | undefined;
  if (image) {
    try {
      imageKey = await withRetry(`上传 ${image.fileName}`, () => client.uploadImage(image));
    } catch (e) {
      log(`⚠️ ${image.fileName} 上传失败，本次不发送该图：${errorText(e)}`);
    }
  }
  const text = buildReportText(report, imageKey !== undefined);

  for (const email of pending) {
    const uuid = (type: string) => reportUuid("cause-daily-report", endDate, project, email, type, salt);
    try {
      const messageIds = [(await withRetry(`${email} 综述`, () => client.sendText({ email, text, uuid: uuid("text") }))).messageId];
      if (imageKey) {
        const key = imageKey;
        messageIds.push((await withRetry(`${email} 总体情况图`, () => client.sendImage({ email, imageKey: key, uuid: uuid("image") }))).messageId);
      }
      messageIds.push((await withRetry(`${email} PDF`, () => client.sendFile({ email, fileKey, uuid: uuid("pdf") }))).messageId);
      await mkdir(join(dir, endDate), { recursive: true });
      await writeFile(markerPath(dir, endDate, project, email), JSON.stringify({ status: "sent", project, email, endDate, sentAt: now().toISOString(), messageIds }, null, 2));
      log(`✅ ${email}：${project} 已发送综述${imageKey ? " + 总体情况图" : ""} + PDF`);
      results.set(email, { email, status: "sent", messageIds });
    } catch (e) {
      log(`❌ ${email}：${project} 发送失败（${errorText(e)}）`);
      results.set(email, { email, status: "failed", error: errorText(e) });
    }
  }
  return inOrder();
}

/** 收件人及其选择的项目 */
export interface ProjectRecipient {
  email: string;
  projects: readonly AdjustProject[];
}

/** 某收件人各项目的发送结果；status 为汇总：有失败即 failed，否则有送达即 sent */
export interface ProjectDeliveryResult {
  email: string;
  status: RecipientResult["status"];
  error?: string;
  projects: Array<Omit<RecipientResult, "email"> & { project: AdjustProject }>;
}

/** 依次执行各项目的日报任务，每个项目只发给选了它的收件人；没有人选的项目不取数 */
export async function runProjectDeliveries(
  opts: Omit<RunDeliveryOptions, "project" | "recipients"> & { recipients: readonly ProjectRecipient[] },
): Promise<ProjectDeliveryResult[]> {
  const byEmail = new Map<string, ProjectDeliveryResult["projects"]>(opts.recipients.map((r) => [r.email, []]));
  for (const project of ADJUST_PROJECTS) {
    const emails = opts.recipients.filter((r) => r.projects.includes(project)).map((r) => r.email);
    if (!emails.length) continue;
    opts.log?.(`【${project}】收件人 ${emails.length} 个`);
    let results: RecipientResult[];
    try {
      results = await runDailyReportDelivery({ ...opts, project, recipients: emails });
    } catch (e) {
      // 如 PDF 上传失败：只算这个项目失败，继续下一个
      opts.log?.(`❌ ${project} 发送失败：${errorText(e)}`);
      results = emails.map((email) => ({ email, status: "failed", error: errorText(e) }));
    }
    for (const { email, ...r } of results) byEmail.get(email)!.push({ project, ...r });
  }
  return [...byEmail].map(([email, projects]) => {
    const failed = projects.filter((p) => p.status === "failed");
    return {
      email,
      projects,
      status: failed.length ? "failed" : projects.some((p) => p.status === "sent") ? "sent" : "skipped",
      ...(failed.length ? { error: failed.map((p) => `${p.project}：${p.error}`).join("；") } : {}),
    };
  });
}
