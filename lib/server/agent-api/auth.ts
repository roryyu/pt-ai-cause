import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { ApiError } from "@/lib/server/api-error";

/**
 * Agent API 鉴权（/api/v1/agent/*）：Authorization: Bearer <CAUSE_AGENT_API_KEY>，恒定时间比较。
 * 与 mcp/auth.ts 同模式：服务身份走令牌，不走浏览器会话；密钥不写入日志。
 * 未配置 CAUSE_AGENT_API_KEY 时整组接口停用（fail-closed，503）。
 */
export function requireAgentApiKey(request: Request): void {
  const expectedKey = env.CAUSE_AGENT_API_KEY;
  if (!expectedKey) {
    throw new ApiError(503, "AGENT_API_DISABLED", "Agent API 未启用（服务端缺少 CAUSE_AGENT_API_KEY）", true);
  }
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) throw new ApiError(401, "UNAUTHORIZED", "Agent API 鉴权失败", false);
  const presented = Buffer.from(match[1]!, "utf8");
  const expected = Buffer.from(expectedKey, "utf8");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    throw new ApiError(401, "UNAUTHORIZED", "Agent API 鉴权失败", false);
  }
}