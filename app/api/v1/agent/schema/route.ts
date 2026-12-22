import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { requireAgentApiKey } from "@/lib/server/agent-api/auth";
import { agentInspectSchema } from "@/lib/server/agent-api/service";

export const runtime = "nodejs";

const BodySchema = z.object({
  table: z.string().min(1).max(200).optional(),
});

/** 库表结构：不传 table 返回可见表概览；传 table 返回该表列结构（受限模式仅白名单表可见） */
export async function POST(request: Request) {
  try {
    requireAgentApiKey(request);
    const input = BodySchema.parse(await readJson<unknown>(request).catch(() => ({})));
    return ok(await agentInspectSchema(input.table, "google_ads"));
  } catch (error) {
    return handleApiError(error);
  }
}