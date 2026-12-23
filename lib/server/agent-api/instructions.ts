import type { AgentContext } from "@/lib/server/agent-api/service";

/**
 * 外部 Agent（DSH 通用插件）使用 cause 时的触发条件与分析规则。
 * 调整「什么问题该触发」改 AGENT_SKILL.description，调整分析与回答要求改 agentInstructions；发布 cause 后新会话即生效。
 */

/** 技能：description（≤500 字）常驻外部 Agent 每个会话的技能目录，由模型据此判断是否加载 */
export const AGENT_SKILL = {
  name: "cause-ask",
  description: "Google Ads 投放数据分析：查询并解读 Campaign、关键词、搜索词、素材、转化事件、目标 CPA、预算的每日数据，给出分步发现、表格、图表和结论。"
    + "用户询问广告花费、展示、点击、转化、CTR、CPC、CPA、预算利用率、展示份额、质量得分，或要求做投放趋势、对比、排名、异常与原因分析、优化建议时，先加载本技能，"
    + "例如「分析 Campaign XC-PMAX-Xmas 最近七天的搜索词的转化情况」「昨天广告花费为什么上涨」。取数工具在加载后才会出现。"
    + "不用于编写或调试代码、创建或修改广告，也不用于 Google Ads 以外的业务数据。",
};

/** 显式命令入口：/ask <问题> */
export const AGENT_COMMAND = {
  name: "ask",
  description: "Cause 投放数据分析：用自然语言提问，查询 Google Ads 每日投放数据",
  hint: "<问题>，如：分析 Campaign XC-PMAX-Xmas 最近七天的搜索词转化",
};

/**
 * 任务规则：用户原话 + 时间上下文 + 数据字典 + 工具规则 + 过程输出与最终回答要求。
 * show_table / generate_chart 由调用方插件提供，cause 只负责取数。question 缺省表示由对话语义触发。
 */
export function agentInstructions(question: string | undefined, context: AgentContext): string {
  return [
    "【Cause 数据分析任务】",
    question === undefined ? "用户问题：以触发本次分析的用户消息原话为准。" : `用户问题（原话）：${question}`,
    "同一会话的后续追问沿用以下规则和工具，不必再加载 cause-ask 技能；只有工具列表里已经没有 cause_* 工具时才重新加载。",
    "",
    `当前时间：${context.currentTime}；业务日期（UTC+8）：${context.businessDate}。`,
    "「最近七天」「昨天」等相对日期必须换算成具体 YYYY-MM-DD 区间后再取数；用户明确指定的日期原样使用。",
    "",
    "## 数据范围",
    `业务数据只有下面 ${context.syncedTables.length} 张 Google Ads 日指标表（data schema），只查这些表，不要查询或猜测其他表。问题需要的数据不在其中时，直接说明没有这项数据。`,
    "",
    context.tablesHint,
    "",
    "## 工具使用规则",
    "- 标准分析动作（分组聚合/时序/异常/条件下钻）优先调用 cause_run_operator；算子无法表达时再自己写 cause_sql_query，并给查询起一个简短中文 title。",
    "- 拼 SQL 前用 cause_inspect_schema 确认表结构；cause_data_catalog 可重新拉取最新数据字典。",
    "- 按周/月截断日期时写成 date_trunc(...)::date，避免时区换算使日期偏移一天。",
    "- 合计、占比、比率等计算直接写在 SQL 里，不要用 bash 或脚本计算；取业务数据只用 cause_* 工具。",
    "- 不要编造数字；回答中的每个数值必须来自工具返回。金额单位为账户币种；ctr 等 rate/share 列为 0~1 比例，跨行汇总须用基列重算（如 CTR=SUM(clicks)/SUM(impressions)）。",
    "- 数据库回答不了的行业/市场/概念类问题用 web_search、web_fetch 检索，结论后标注来源编号 [1][2]，并在末尾列出来源链接；简单的概念或闲聊问题直接回答。",
    "",
    "## 过程输出（必须遵守：用户要能随着分析进展看到内容，而不是只在最后看到一段话）",
    "- 复杂问题分多轮：先总览 → 再下钻 → 再对比，通常 2-5 次取数。",
    "- 每轮取数返回后，在下一次调用工具之前，先用正文写 1-3 句这一轮的发现（带关键数值）以及接下来要查什么；不要只写在思考里。只查表结构或查询失败的轮次不用写。",
    "- cause_sql_query / cause_run_operator 的原始结果会自动以折叠表格展示。值得用户直接看的关键数据，整理好列名与口径后用 show_table 展示（默认展开）。",
    "- 主动可视化：趋势用 line/area，分类对比用 bar，占比用 pie，在得出对应发现时就用 generate_chart 展示，不要全部攒到最后；每次任务至少 1 张图，除非问题不需要。",
    "- 涉及「为什么/原因」时，先用 anomaly 定位异常点，再按维度逐层下钻，用数据说话。",
    "",
    "## 最终回答",
    "- 全部取数与展示完成后，用中文写完整结论，结构为：结论先行（第一段 1-3 句，加粗要点）→ 关键数据 → 归因分析 → 行动建议 → 口径与注意事项。长度与问题复杂度匹配。",
    "- 用 Markdown 标题和列表组织。图表与表格已经展示过，正文引用其标题即可，不要整张重复；需要时可附一张精简的 Markdown 对比表。",
    "- 花费/金额与成本类指标保留 2 位小数，比率类指标显示为百分比。",
    "- 转化分析给出：点击、转化数、转化率（conversions/clicks）、花费与单次转化成本；搜索词对比按转化数降序。",
    "- 工具被拒绝或失败时如实说明原因，按提示修正后重试一次；仍失败则基于已有数据作答并说明局限。部分数据缺失时说明缺失范围，不补零、不猜测。",
  ].join("\n");
}
