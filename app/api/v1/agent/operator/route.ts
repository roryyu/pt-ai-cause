import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { requireAgentApiKey } from "@/lib/server/agent-api/auth";
import { agentRunOperator, GOOGLE_ADS_OPERATOR_IDS } from "@/lib/server/agent-api/service";

export const runtime = "nodejs";

const BodySchema = z.object({
  operatorId: z.enum(GOOGLE_ADS_OPERATOR_IDS),
  input: z.record(z.string(), z.unknown()).default({}),
});

/** 数据分析算子（aggregate/timeseries/anomaly/filter）：仅可寻址 google_ads_daily_* 七张表的语义模型 */
export async function POST(request: Request) {
  try {
    requireAgentApiKey(request);
    const body = BodySchema.parse(await readJson<unknown>(request));
    return ok(await agentRunOperator(body.operatorId, body.input, "google_ads"));
  } catch (error) {
    return handleApiError(error);
  }
}