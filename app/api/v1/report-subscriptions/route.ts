import { z } from "zod";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { ApiError, handleApiError, ok, readJson, requireActor } from "@/lib/server/api-runtime";
import { newId } from "@/lib/server/ids";
import { normalizeRecipient } from "@/lib/server/reports/daily-report-delivery";
import { SUBSCRIPTION_SELECT } from "@/lib/server/reports/report-subscriptions";

export const runtime = "nodejs";

/** 新增订阅：企业邮箱 + 订阅的报告（至少一份） */
const CreateSubscriptionSchema = z
  .object({
    email: z.string().min(1, "邮箱或群 ID 不能为空").max(254),
    name: z.string().trim().max(100).default(""),
    googleReport: z.boolean().default(true),
    adjustReport: z.boolean().default(true),
    enabled: z.boolean().default(true),
  })
  .refine((d) => d.googleReport || d.adjustReport, { message: "至少选择一份报告", path: ["googleReport"] });

/**
 * GET /api/v1/report-subscriptions — 每日数据报告订阅列表
 * 附带 Lark 配置状态：larkConfigured（凭据是否齐全，决定能否「立即发送」）、scheduleEnabled（定时发送开关）
 */
export async function GET(request: Request) {
  try {
    await requireActor(request);
    const subscriptions = await prisma.reportSubscription.findMany({ orderBy: { createdAt: "asc" }, select: SUBSCRIPTION_SELECT });
    return ok({
      subscriptions,
      larkConfigured: Boolean(env.LARK_APP_ID && env.LARK_APP_SECRET),
      scheduleEnabled: env.LARK_REPORT_ENABLED,
    });
  } catch (error) {
    return handleApiError(error);
  }
}

/**
 * POST /api/v1/report-subscriptions — 绑定一个接收日报的企业邮箱
 * 邮箱统一小写，重复绑定返回 409
 */
export async function POST(request: Request) {
  try {
    const actor = await requireActor(request);
    const input = CreateSubscriptionSchema.parse(await readJson<unknown>(request));
    const email = normalizeRecipient(input.email);
    if (await prisma.reportSubscription.findUnique({ where: { email }, select: { id: true } })) {
      throw new ApiError(409, "REPORT_SUBSCRIPTION_EXISTS", `${email} 已绑定`);
    }
    const subscription = await prisma.reportSubscription.create({
      data: {
        id: newId("report_sub"),
        email,
        name: input.name,
        googleReport: input.googleReport,
        adjustReport: input.adjustReport,
        enabled: input.enabled,
        createdBy: actor.id,
      },
      select: SUBSCRIPTION_SELECT,
    });
    return ok(subscription, 201);
  } catch (error) {
    return handleApiError(error);
  }
}
