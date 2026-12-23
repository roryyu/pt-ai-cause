import { z } from "zod";
import { ApiError } from "@/lib/server/api-error";
import { AGENT_COMMAND, AGENT_SKILL } from "@/lib/server/agent-api/instructions";
import {
  agentContext, agentInspectSchema, agentOperatorDescription, agentRunOperator, agentSqlQuery, GOOGLE_ADS_OPERATOR_IDS,
  type AgentOperatorResult, type AgentSqlResult,
} from "@/lib/server/agent-api/service";

/**
 * 供外部 Agent 使用的取数工具：定义（写进 manifest）与执行在同一处，参数 schema 同时用于声明和校验。
 * 数据范围固定为 google_ads；护栏在 service.ts 强制。接口约定见 pt-ai-dsh-new/plugins/business-connector/README.md。
 */

/** 工具结果：text 给模型看；output 是可选的结果表，由调用方渲染给用户 */
export interface AgentToolResult {
  text: string;
  output?: {
    kind: "table"; origin: "query" | "operator"; title: string;
    columns: string[]; rows: Record<string, unknown>[]; note: string;
  };
}

interface AgentTool<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string | (() => Promise<string>);
  input: S;
  run(args: z.output<S>): Promise<AgentToolResult>;
}
const tool = <S extends z.ZodType>(definition: AgentTool<S>) => definition as unknown as AgentTool;

/** 超过 60 行的结果不展示给用户，与 cause 问答页一致 */
const RESULT_TABLE_MAX_ROWS = 60;

function markdownTable(columns: string[], rows: Record<string, unknown>[], maxRows: number): string {
  if (columns.length === 0) return "（无列）";
  const cell = (value: unknown) => value == null ? "" : String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const note = rows.length > maxRows ? `\n\n（共 ${rows.length} 行，仅展示前 ${maxRows} 行）` : "";
  return [
    line(columns.map(cell)), line(columns.map(() => "---")),
    ...rows.slice(0, maxRows).map((row) => line(columns.map((c) => cell(row[c])))),
  ].join("\n") + note;
}

/** 取数结果 → 工具结果；护栏拒绝是正常结果，把原因交给模型修正 */
function tableResult(origin: "query" | "operator", title: string, r: AgentSqlResult | AgentOperatorResult): AgentToolResult {
  if (!r.ok) return { text: `查询被拒绝或失败：${r.error}${r.hint ? `\n提示：${r.hint}` : ""}` };
  const truncated = "truncated" in r && r.truncated ? " · 已截断" : "";
  const notes = "notes" in r && r.notes.length > 0 ? `\n${r.notes.join("\n")}` : "";
  const text = `${r.rowCount} 行（${r.elapsedMs}ms）${truncated}\n${markdownTable(r.columns, r.rows, 100)}${notes}`;
  if (r.rows.length === 0 || r.rows.length > RESULT_TABLE_MAX_ROWS) return { text };
  return { text, output: { kind: "table", origin, title, columns: r.columns, rows: r.rows, note: `${r.elapsedMs}ms${truncated}` } };
}

const TOOLS: AgentTool[] = [
  tool({
    name: "cause_data_catalog",
    title: "Cause 数据字典",
    description: "重新拉取 Google Ads 日指标表的数据字典（列、指标、数据范围）与当前业务时间。任务消息已附带一份；怀疑数据范围变化时再调。",
    input: z.object({}),
    run: async () => {
      const c = await agentContext();
      return { text: `当前时间：${c.currentTime}；业务日期：${c.businessDate}\n\n${c.tablesHint}` };
    },
  }),
  tool({
    name: "cause_inspect_schema",
    title: "Cause 表结构",
    description: "查看 google_ads_daily_* 日指标表的结构：不传 table 返回全部表概览；传 table 返回该表列名与类型。",
    input: z.object({
      table: z.string().min(1).max(200).optional().describe("表名（可选），如 google_ads_daily_searchkey_metrics"),
    }),
    run: async ({ table }) => {
      const r = await agentInspectSchema(table, "google_ads");
      if (!r.ok) return { text: `表不可查询：${r.error}\n可见表：${r.available.join(", ") || "（无）"}` };
      if ("detail" in r) {
        const rows = r.detail.columns.map((c) => ({ 列名: c.name, 类型: c.dataType, 可空: c.nullable ? "是" : "否", 备注: c.comment ?? "" }));
        return { text: `表 ${r.detail.schema}.${r.detail.table}：\n${markdownTable(["列名", "类型", "可空", "备注"], rows, 200)}` };
      }
      return { text: r.overview.map((t) => `- ${t.table}: ${t.columns.join(", ")}`).join("\n") || "（无可见表）" };
    },
  }),
  tool({
    name: "cause_sql_query",
    title: "Cause SQL 查询",
    description: "对 data.google_ads_daily_* 日指标表执行只读 SELECT 查询，其他表不可查询。仅允许单条 SELECT/WITH 语句；搜索词表必须限定 stat_date、聚合并 LIMIT≤300。金额为账户币种；rate/share 列为 0~1 比例，跨行汇总用基列重算。",
    input: z.object({
      sql: z.string().min(1).max(20_000).describe("只读 SQL 查询语句（SELECT 或 WITH 开头）"),
      title: z.string().optional().describe("本次查询结果的简短中文标题（展示给用户），如「搜索词转化 Top20」"),
    }),
    run: async ({ sql, title }) => tableResult("query", title?.trim() || "查询结果", await agentSqlQuery(sql, "google_ads")),
  }),
  tool({
    name: "cause_run_operator",
    title: "Cause 算子",
    description: agentOperatorDescription,
    input: z.object({
      operatorId: z.enum(GOOGLE_ADS_OPERATOR_IDS).describe("算子 ID"),
      input: z.looseObject({}).describe("算子参数对象（按工具描述中各算子的 input 结构传参，日期 YYYY-MM-DD）"),
    }),
    run: async ({ operatorId, input }) =>
      tableResult("operator", `算子结果 · ${operatorId}`, await agentRunOperator(operatorId, input, "google_ads")),
  }),
];

/** 能力清单：调用方据此注册技能、命令与会话级工具 */
export async function agentManifest() {
  return {
    protocol: 1,
    skill: AGENT_SKILL,
    command: AGENT_COMMAND,
    tools: await Promise.all(TOOLS.map(async ({ name, title, description, input }) => {
      const inputSchema = { ...z.toJSONSchema(input, { io: "input" }) };
      delete inputSchema.$schema;
      return {
        name, title, inputSchema, readOnly: true,
        description: typeof description === "string" ? description : await description(),
      };
    })),
  };
}

export async function runAgentTool(name: string, args: unknown): Promise<AgentToolResult> {
  const target = TOOLS.find((t) => t.name === name);
  if (!target) throw new ApiError(404, "TOOL_NOT_FOUND", `工具不存在：${name}`);
  const parsed = target.input.safeParse(args);
  if (!parsed.success) throw new ApiError(400, "INVALID_REQUEST", `工具参数不正确：${z.prettifyError(parsed.error)}`);
  return target.run(parsed.data);
}
