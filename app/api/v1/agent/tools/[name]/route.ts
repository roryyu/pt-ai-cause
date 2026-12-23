import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { requireAgentApiKey } from "@/lib/server/agent-api/auth";
import { runAgentTool } from "@/lib/server/agent-api/tools";

export const runtime = "nodejs";

/** 执行清单里的一个工具：请求体为工具参数，返回给模型的文本与可选结果表 */
export async function POST(request: Request, { params }: { params: Promise<{ name: string }> }) {
  try {
    requireAgentApiKey(request);
    return ok(await runAgentTool((await params).name, await readJson<unknown>(request)));
  } catch (error) {
    return handleApiError(error);
  }
}
