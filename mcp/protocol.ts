import { googleAdsReportScopeSchema, type GoogleAdsReport, type ReportDay } from "@/lib/server/connectors/google-ads";
import { z } from "zod";
import { responseSchemaSpec } from "@/lib/server/agents/response-schema";
import type { TablePayload } from "@/lib/server/agents/events";
import {
  googleAdsDetailScopeSchema, GOOGLE_ADS_DETAIL_MAX_LIMIT, GOOGLE_ADS_SEARCHKEY_MAX_DAYS, type GoogleAdsDetailResult,
} from "@/lib/server/integrations/google-ads-detail-scope";

/**
 * MCP 工具协议（纯 zod，无服务端依赖）：工具入参形状与返回 payload 类型。
 * 与 dsh 插件 pt-ai-dsh-stack/plugins/cause 的工具白名单一一对应：
 *   ask → mcp__cause__ask；deep_research → mcp__cause__deep_research
 */

/** 任务问答入参（口径同 POST /api/v1/ask） */
export const askToolShape = {
  question: z.string().min(1).max(2000).describe("用户问题原文（数据分析 / 研究 / 直接回答由系统自动路由）"),
  parentQuestionId: z.string().optional().describe("多轮追问：上一轮问答返回的 questionId，取其会话上下文"),
  dataSourceIds: z.array(z.string()).optional().describe("限定分析的数据源 ID；不传用全部已接入数据源"),
  workspaceId: z.string().optional().describe("工作区 ID（可选）"),
  includeDailyChart: z.boolean().optional().describe("随本次分析尝试返回一张有查询表格支持的日趋势图"),
  googleAdsReport: googleAdsReportScopeSchema.optional()
    .describe("按已授权 Google Ads 客户及单一广告系列查询首尾包含的明确日期范围，返回数据回执；数据来自每日同步的本地表（T+1），范围超出已同步日期时返回 incomplete"),
  googleAdsDetail: googleAdsDetailScopeSchema.optional()
    .describe("Google Ads 明细直查（不经 LLM）：按表（daily/event/keyword/asset/searchkey/tcpa/budget）+ 日期窗口（+ 可选账户/Campaign）逐行返回本地同步表原始明细，limit/offset 分页取全量；question 仅作记录"),
  includeTables: z.boolean().optional().describe("随结果返回本次分析的原始查询表格（tables，含列与行），供调用方直接取明细数值"),
  responseSchema: responseSchemaSpec
    .optional()
    .describe("结构化返回契约（可选，供定时同步等机器消费）：传入后从原始查询表格抽取符合字段规格的行数组，随结果 structured.rows 返回"),
};

/** 深度研究入参（口径同 POST /api/v1/research） */
export const researchToolShape = {
  question: z.string().min(4).max(2000).describe("研究问题（至少 4 个字）"),
  depth: z.enum(["standard", "deep"]).default("standard").describe("抓取深度：standard 每子问题深读 2 页，deep 深读 3 页"),
  sourceQuestionId: z.string().optional().describe("来源任务问答的 questionId：其结论作为研究背景注入"),
  workspaceId: z.string().optional().describe("工作区 ID（可选）"),
};

export const askToolInputSchema = z.object(askToolShape);
export const researchToolInputSchema = z.object(researchToolShape);
/** 调用方入参（z.input：depth 可省略，MCP 协议层按 zod default 补 standard） */
export type AskTaskInput = z.input<typeof askToolInputSchema>;
export type ResearchTaskInput = z.input<typeof researchToolInputSchema>;

/** 引用条目（编号与回答/报告正文中的 [n] 对应） */
export interface McpCitation {
  no: number;
  title: string;
  url: string;
}

export interface DailyChart {
  title: string;
  labels: string[];
  days: Array<{ date: string; values: number[] }>;
}

/** 任务问答返回：完整答案在 answer，按需投影一张经过核对的日趋势图。 */
export interface AskTaskResult {
  questionId: string;
  status: "completed";
  route: "direct" | "data_analysis" | "research";
  answer: string;
  chartCount: number;
  dailyChart?: DailyChart;
  googleAdsReport?: GoogleAdsReport;
  googleAdsDaily?: ReportDay[];
  /** googleAdsDetail 直查结果（逐行明细 + 分页） */
  googleAdsDetail?: GoogleAdsDetailResult;
  tableCount: number;
  /** includeTables 时返回的原始查询表格 */
  tables?: TablePayload[];
  citations: McpCitation[];
  critique: { score: number; passed: boolean } | null;
  elapsedMs: number;
  /** 传入 responseSchema 时的结构化行数据；未传或抽取失败为 null */
  structured: { rows: Record<string, unknown>[] } | null;
  /** 结构化抽取失败原因（仅传入 responseSchema 且失败时存在）；答案本身不受影响 */
  structuredError?: string;
}

/** 深度研究返回：完整报告在 report；子问题明细与证据落库可回看 */
export interface ResearchTaskResult {
  questionId: string;
  taskId: string;
  status: "completed";
  objective: string;
  report: string;
  subQuestionCount: number;
  citations: McpCitation[];
  elapsedMs: number;
}

export const ASK_TOOL_DESCRIPTION = [
  "（任务）Cause 归因平台的任务问答：对已接入的投放数据做自然语言分析（自动路由数据分析 / 研究 / 直接回答），同步返回最终答案。",
  "会在 Cause 系统创建问答记录（questionId 可用于追问或发起深度研究）。耗时通常 10 秒～2 分钟。",
  "可选 responseSchema（fields: name/type/required/description）：传入后额外返回 structured.rows（从原始查询表格抽取的扁平行数组，经严格校验）；抽取失败时 structured 为 null 并附 structuredError，答案不受影响。",
  "可选 includeDailyChart：只从本次问答的已有日图和对应查询表格投影 dailyChart；明确日期报表可同时返回同次查询的逐日花费、展示、点击（googleAdsDaily）；证据不匹配时省略。",
  "可选 googleAdsReport：按已授权的单一广告系列和明确日期返回报表（数据来自每日同步本地表，T+1；超出已同步范围返回 incomplete），可随 includeDailyChart 投影，不能与 responseSchema 同用。",
  `可选 googleAdsDetail：直接逐行返回 Google Ads 本地同步明细（不经 LLM，数值为原值）。table 取 daily 日报 / event 转化事件 / keyword 关键词 / asset 素材 / searchkey 搜索词 / tcpa Campaign 目标CPA / budget Campaign 预算；必填 startDate/endDate，可选 customerId、campaignIds；按主键排序，每页 limit≤${GOOGLE_ADS_DETAIL_MAX_LIMIT} 行，用返回的 nextOffset 续页直到为 null 即取全；searchkey 窗口≤${GOOGLE_ADS_SEARCHKEY_MAX_DAYS} 天。不能与 googleAdsReport、responseSchema、数据源、工作区或追问同用。`,
  "自然语言问答同样可分析 Google Ads 全部明细表（日报/转化事件/关键词/素材/搜索词/tCPA/预算），可选 includeTables 返回原始查询表格（MCP 单表最多 300 行）。",
  "返回 JSON：questionId、route、answer（Markdown 全文）、chartCount、tableCount、citations、critique、elapsedMs、structured；googleAdsDetail / tables 按需出现。",
].join("\n");

export const RESEARCH_TOOL_DESCRIPTION = [
  "（任务）Cause 归因平台的深度研究：规划子问题 → 并行检索与深读 → 证据抽取 → 流式成稿，同步返回完整研究报告。",
  "会在 Cause 系统创建研究记录（questionId / taskId）。耗时通常 2～10 分钟，请耐心等待，不要中途重复发起。",
  "返回 JSON：questionId、taskId、objective、report（Markdown 全文）、subQuestionCount、citations、elapsedMs。",
].join("\n");
