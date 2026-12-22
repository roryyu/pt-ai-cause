import { handleApiError, ok } from "@/lib/server/api-runtime";
import { requireAgentApiKey } from "@/lib/server/agent-api/auth";
import { agentContext } from "@/lib/server/agent-api/service";

export const runtime = "nodejs";

/** Agent 上下文：数据字典（含新鲜度/血缘）+ 算子目录 + 通路开关 + 业务时间（UTC+8） */
export async function GET(request: Request) {
  try {
    requireAgentApiKey(request);
    return ok(await agentContext());
  } catch (error) {
    return handleApiError(error);
  }
}