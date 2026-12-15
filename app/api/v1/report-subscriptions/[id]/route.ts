import { z } from "zod";
import { prisma } from "@/lib/db";
import { ApiError, handleApiError, ok, readJson, requireActor } from "@/lib/server/api-runtime";
import { normalizeRecipient } from "@/lib/server/reports/daily-report-delivery";
import { SUBSCRIPTION_SELECT } from "@/lib/server/reports/report-subscriptions";

export const runtime = "nodejs";

/** 修改订阅（部分字段）；合并后仍须至少订阅一份报告 */
const UpdateSubscriptionSchema = z
  .object({
    email: z.string().min(1).max(254),
    name: z.string().trim().max(100),
    googleReport: z.boolean(),
    adjustReport: z.boolean(),
    enabled: z.boolean(),
  })
  .partial();

/** PATCH /api/v1/report-subscriptions/:id — 修改邮箱、备注、订阅的报告或启用状态 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireActor(request);
    const { id } = await params;
    const input = UpdateSubscriptionSchema.parse(await readJson<unknown>(request));
    const current = await prisma.reportSubscription.findUnique({ where: { id }, select: { email: true, googleReport: true, adjustReport: true } });
    if (!current) throw new ApiError(404, "REPORT_SUBSCRIPTION_NOT_FOUND", "订阅不存在或已删除");

    const email = input.email === undefined ? undefined : normalizeRecipient(input.email);
    if (email && email !== current.email && (await prisma.reportSubscription.findUnique({ where: { email }, select: { id: true } }))) {
      throw new ApiError(409, "REPORT_SUBSCRIPTION_EXISTS", `${email} 已绑定`);
    }
    if (!(input.googleReport ?? current.googleReport) && !(input.adjustReport ?? current.adjustReport)) {
      throw new ApiError(400, "REPORT_SUBSCRIPTION_EMPTY", "至少选择一份报告");
    }
    const subscription = await prisma.reportSubscription.update({
      where: { id },
      data: { ...input, ...(email ? { email } : {}) },
      select: SUBSCRIPTION_SELECT,
    });
    return ok(subscription);
  } catch (error) {
    return handleApiError(error);
  }
}

/** DELETE /api/v1/report-subscriptions/:id — 解绑邮箱 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireActor(request);
    const { id } = await params;
    const { count } = await prisma.reportSubscription.deleteMany({ where: { id } });
    if (!count) throw new ApiError(404, "REPORT_SUBSCRIPTION_NOT_FOUND", "订阅不存在或已删除");
    return ok({ id });
  } catch (error) {
    return handleApiError(error);
  }
}
