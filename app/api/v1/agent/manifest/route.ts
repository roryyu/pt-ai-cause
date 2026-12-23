import { handleApiError, ok } from "@/lib/server/api-runtime";
import { requireAgentApiKey } from "@/lib/server/agent-api/auth";
import { agentManifest } from "@/lib/server/agent-api/tools";

export const runtime = "nodejs";

/** 能力清单：技能描述、命令与工具定义，供 DSH 通用插件注册 */
export async function GET(request: Request) {
  try {
    requireAgentApiKey(request);
    return ok(await agentManifest());
  } catch (error) {
    return handleApiError(error);
  }
}
