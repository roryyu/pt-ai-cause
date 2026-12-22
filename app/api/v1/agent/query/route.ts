import { z } from "zod";
import { handleApiError, ok, readJson } from "@/lib/server/api-runtime";
import { requireAgentApiKey } from "@/lib/server/agent-api/auth";
import { agentSqlQuery } from "@/lib/server/agent-api/service";

export const runtime = "nodejs";

const BodySchema = z.object({
  sql: z.string().min(1).max(20_000),
});

/** 只读 SQL 查询（data schema）：护栏服务端强制（Adjust 排除 / 大表日期+聚合+LIMIT / 受限白名单） */
export async function POST(request: Request) {
  try {
    requireAgentApiKey(request);
    const input = BodySchema.parse(await readJson<unknown>(request));
    return ok(await agentSqlQuery(input.sql, "google_ads"));
  } catch (error) {
    return handleApiError(error);
  }
}