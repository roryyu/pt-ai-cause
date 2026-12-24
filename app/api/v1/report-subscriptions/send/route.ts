import { after } from "next/server";
import { z } from "zod";
import { handleApiError, ok, readJson, requireActor } from "@/lib/server/api-runtime";
import { yesterdayUtc8 } from "@/lib/server/reports/daily-report-core";
import { startManualDelivery } from "@/lib/server/reports/report-subscriptions";

export const runtime = "nodejs";
/** 响应后在后台生成并发送；按企业邮箱查找收件人较慢，可能需要几分钟 */
export const maxDuration = 600;

const SendSchema = z.object({
  /** 指定订阅（单行「立即发送」）；缺省为全部启用的订阅 */
  ids: z.array(z.string().min(1)).min(1).max(200).optional(),
  /** 统计截止日（默认 UTC+8 昨天） */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/**
 * POST /api/v1/report-subscriptions/send — 立即发送每日数据报告
 *
 * 与定时发送同一投递链路（按收件人所选日报逐份发送：综述 → 总体情况图 → 详细数据 PDF；「pt options」只有一条文字），但忽略「当日已发送」标记强制重发；
 * 校验后立即返回 202（ids 为本次受理的订阅），后台发送，结果逐个回写订阅的最近状态（sending → sent / failed）。
 * 正在发送的订阅不会重复受理，全部都在发送时返回 409 REPORT_SENDING。未配置 Lark 凭据返回 503 LARK_NOT_CONFIGURED。
 */
export async function POST(request: Request) {
  try {
    await requireActor(request);
    const input = SendSchema.parse(await readJson<unknown>(request).catch(() => ({})));
    const endDate = input.date ?? yesterdayUtc8();
    const { ids, run } = await startManualDelivery(endDate, input.ids);
    after(run);
    return ok({ endDate, ids }, 202);
  } catch (error) {
    return handleApiError(error);
  }
}
