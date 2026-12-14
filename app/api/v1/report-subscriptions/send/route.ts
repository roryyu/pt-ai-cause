import { z } from "zod";
import { handleApiError, ok, readJson, requireActor } from "@/lib/server/api-runtime";
import { yesterdayUtc8 } from "@/lib/server/reports/daily-report-core";
import { deliverToSubscriptions } from "@/lib/server/reports/report-subscriptions";

export const runtime = "nodejs";
/** 生成两份 PDF + Lark 上传发送，通常 5~20 秒 */
export const maxDuration = 120;

const SendSchema = z.object({
  /** 指定订阅（单行「立即发送」）；缺省为全部启用的订阅 */
  ids: z.array(z.string().min(1)).min(1).max(200).optional(),
  /** 统计截止日（默认 UTC+8 昨天） */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/**
 * POST /api/v1/report-subscriptions/send — 立即发送每日数据报告
 *
 * 与定时发送同一投递链路（按订阅生成 PDF → Lark 私聊摘要 + PDF），但忽略「当日已发送」标记强制重发；
 * 发送结果逐个回写订阅的最近状态，并在响应中返回。未配置 Lark 凭据返回 503 LARK_NOT_CONFIGURED。
 */
export async function POST(request: Request) {
  try {
    await requireActor(request);
    const input = SendSchema.parse(await readJson<unknown>(request).catch(() => ({})));
    const endDate = input.date ?? yesterdayUtc8();
    const results = await deliverToSubscriptions({ endDate, ids: input.ids, force: true });
    return ok({ endDate, results });
  } catch (error) {
    return handleApiError(error);
  }
}
