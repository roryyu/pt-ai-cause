import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { requireAgentApiKey } from "@/lib/server/agent-api/auth";
import { agentInstructions } from "@/lib/server/agent-api/instructions";
import { agentContext } from "@/lib/server/agent-api/service";

export const runtime = "nodejs";

const BodySchema = z.object({
  question: z.string().min(1).optional(),
});

/** 开始一次分析：返回完整任务规则（含数据字典与业务日期）；question 仅命令入口携带 */
export async function POST(request: Request) {
  try {
    requireAgentApiKey(request);
    const { question } = BodySchema.parse(await readJson<unknown>(request));
    return ok({ instructions: agentInstructions(question, await agentContext()) });
  } catch (error) {
    return handleApiError(error);
  }
}
