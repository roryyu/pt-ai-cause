import { executeReadOnlyQuery, introspectSchema, type TableMeta } from "@/lib/server/connectors/postgres";
import { isAdjustEndpoint } from "@/lib/server/connectors/api-cache";
import { listDataSources, type ResolvedDataSource } from "@/lib/server/connectors/datasources";
import { runOperator } from "@/lib/server/operators/registry";
import {
  operatorMetricCatalogSummary, operatorDimensionCatalogSummary, runtimeSemanticModels, LOCAL_SYNCED_TABLES,
  resolveMetricEntry, GOOGLE_ADS_LOCAL_TABLES,
} from "@/lib/server/operators/data-operators";
import { env } from "@/lib/env";
import type { SemanticModelDef } from "@/lib/server/semantic/semantic-query";

/**
 * Agent API 服务层（/api/v1/agent/* 与老 LangChain 工具共用的核心逻辑）
 *
 * 无 LangChain/LangGraph 依赖、无事件外送：只做数据访问 + 护栏 + 结构化结果。
 * 问答数据范围与护栏的唯一归属：只读、Adjust 表排除、大表日期/聚合/LIMIT、受限模式白名单。
 * DSH 插件（pt-ai-dsh-new）经 HTTP 调用本层；老 /ask 链路的 LangChain 工具也委托本层，行为不变。
 */

/**
 * 数据范围：ask = 老 /ask 链路（受 ASK_LOCAL_SQL_ENABLED 控制）；
 * google_ads = HTTP Agent API，业务数据固定为 data.google_ads_daily_* 七张落地表，与总开关无关。
 * 语义模型、数据源等配置表由服务端内部读取，不受此限制，也不对外开放查询。
 */
export type AgentScope = "ask" | "google_ads";

const GOOGLE_ADS_SCOPE_TABLES = new Set<string>(GOOGLE_ADS_LOCAL_TABLES);
/** google_ads 范围可用的算子：transform / join 只服务于投放渠道演示表，不开放 */
export const GOOGLE_ADS_OPERATOR_IDS = ["aggregate", "timeseries", "anomaly", "filter"] as const;

async function scopedSemanticModels(scope: AgentScope): Promise<SemanticModelDef[]> {
  const models = await askSemanticModels();
  return scope === "ask"
    ? models
    : models.filter((m) => m.schema === "data" && GOOGLE_ADS_SCOPE_TABLES.has(m.table.toLowerCase()));
}

/** google_ads 范围的 SQL 校验：先去掉注释、字符串与标识符引号再匹配，避免 "cause"."x" 之类写法绕过 */
async function googleAdsScopeViolation(sql: string): Promise<string | null> {
  const text = sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ")
    .replace(/"/g, "");
  const allowed = `只能查询 ${GOOGLE_ADS_LOCAL_TABLES.map((t) => `data.${t}`).join("、")}`;
  const mentions = (t: string) => new RegExp(`\\b${t}\\b`, "i").test(text);
  if (/\b(cause|public|information_schema)\s*\.|\bpg_\w+/i.test(text)) return `不可查询配置表或系统表；${allowed}`;
  const tables = (await Promise.all(["data", "public"].map((schema) => introspectSchema(env.DATABASE_URL, schema)))).flat();
  const other = tables.map((t) => t.table).find((t) => !GOOGLE_ADS_SCOPE_TABLES.has(t.toLowerCase()) && mentions(t));
  if (other) return `表 ${other} 不在可查范围内；${allowed}`;
  return GOOGLE_ADS_LOCAL_TABLES.some(mentions) ? null : allowed;
}

// ─── 问答数据范围（/ask 链路不查询 Adjust 数据） ───────────────────────────────

/**
 * /ask 不可查询的本地表：sql_query 拒绝、inspect_schema 隐藏、语义模型剔除。
 * Adjust 落地表按前缀匹配，以后新增的 adjust_daily_* 表自动包含；cause.api_query_cache 里存有 Adjust API 的原始返回。
 */
const ASK_EXCLUDED_TABLE_RE = /\b(?:adjust_daily_\w+|api_query_cache)\b/i;

/** 表名或 SQL 中出现的不可查询表；没有时返回 null */
export const findAskExcludedTable = (text: string): string | null => ASK_EXCLUDED_TABLE_RE.exec(text)?.[0].toLowerCase() ?? null;

/** /ask 可用的已同步落地白名单表（LOCAL_SYNCED_TABLES 去掉不可查询的表） */
export const ASK_SYNCED_TABLES = new Set([...LOCAL_SYNCED_TABLES].filter((t) => !findAskExcludedTable(t)));

/** 是否为 Adjust 官方域名 API 源（/ask 链路不装配、不展示） */
export function isAdjustSource(source: Pick<ResolvedDataSource, "type" | "apiConfig">): boolean {
  return source.type === "api" && isAdjustEndpoint(source.apiConfig?.endpoint ?? "");
}

/** 剔除 Adjust 语义模型（纯函数）：落地表为 Adjust 表，或血缘关联 Adjust 数据源 */
export function excludeAdjustModels(
  models: SemanticModelDef[],
  sources: Array<Pick<ResolvedDataSource, "id" | "type" | "apiConfig">>,
): SemanticModelDef[] {
  const adjustSourceIds = new Set(sources.filter(isAdjustSource).map((s) => s.id));
  return models.filter((m) =>
    !findAskExcludedTable(m.table) && !(m.dataSourceId && adjustSourceIds.has(m.dataSourceId)));
}

// ─── 大表查询护栏（Google Ads 搜索词表，百万行级） ─────────────────────────────

/** 必须限定日期区间并聚合查询的大表（小写裸表名） */
export const LARGE_TABLES = new Set(["google_ads_daily_searchkey_metrics"]);
/** 大表 SQL 的 LIMIT 上限（与 sql_query 的 maxRows 一致） */
export const LARGE_TABLE_MAX_LIMIT = 300;

/**
 * 大表 SQL 护栏（纯函数）：引用大表的 SQL 必须 ① 按 stat_date 过滤 ② 聚合（GROUP BY 或聚合函数）
 * ③ 带 LIMIT 且不超过上限。返回违规说明，合规返回 null。
 */
export function largeTableSqlViolation(sql: string): string | null {
  const table = [...LARGE_TABLES].find((t) => new RegExp(`\\b${t}\\b`, "i").test(sql));
  if (!table) return null;
  const rules = `查询 ${table}（百万行级大表）必须：WHERE 限定 stat_date 区间、GROUP BY/聚合函数汇总、LIMIT ≤ ${LARGE_TABLE_MAX_LIMIT}`;
  if (!/\bstat_date\b\s*(=|>=|<=|>|<|\bbetween\b|\bin\b)/i.test(sql)) return `${rules}；缺少 stat_date 日期过滤`;
  if (!/\bgroup\s+by\b|\b(sum|count|avg|min|max)\s*\(/i.test(sql)) return `${rules}；缺少聚合`;
  const limits = [...sql.matchAll(/\blimit\s+(\d+)/gi)].map((m) => Number(m[1]));
  if (limits.length === 0) return `${rules}；缺少 LIMIT`;
  if (limits.some((n) => n > LARGE_TABLE_MAX_LIMIT)) return `${rules}；LIMIT 超过 ${LARGE_TABLE_MAX_LIMIT}`;
  return null;
}

/**
 * 大表算子护栏（纯函数）：作用于大表模型的 aggregate/timeseries/anomaly/filter 必须同时传 from 与 to。
 * 返回违规说明，合规（或不涉及大表、指标/模型无法解析交由算子报错）返回 null。
 */
export function largeTableOperatorViolation(
  operatorId: string, input: Record<string, unknown>, models: SemanticModelDef[],
): string | null {
  let table: string | undefined;
  if (operatorId === "filter") {
    table = models.find((m) => m.id === input.model)?.table;
  } else if (["aggregate", "timeseries", "anomaly"].includes(operatorId) && typeof input.metric === "string") {
    const full = resolveMetricEntry(input.metric, models).entry?.table;
    table = full?.slice(full.indexOf(".") + 1);
  }
  if (!table || !LARGE_TABLES.has(table.toLowerCase())) return null;
  if (typeof input.from === "string" && input.from && typeof input.to === "string" && input.to) return null;
  return `${table} 为百万行级大表，算子必须同时传 from 与 to（YYYY-MM-DD）限定日期区间`;
}

/** /ask 可用的语义模型：运行时全量模型（内置 + DB 自定义）剔除 Adjust 模型 */
export async function askSemanticModels(): Promise<SemanticModelDef[]> {
  const [models, sources] = await Promise.all([
    runtimeSemanticModels(),
    listDataSources().catch(() => [] as ResolvedDataSource[]),
  ]);
  return excludeAdjustModels(models, sources);
}

// ─── 数据目录（工具描述 / 提示词 / agent context 共用） ────────────────────────

/** Google Ads 落地表速览（完整列用 inspect_schema 确认） */
export const GOOGLE_ADS_SQL_TABLES_HINT = [
  "google_ads_daily_metrics(Google Ads 投放日指标，日×账户×Campaign；stat_date,customer_id,customer_name,campaign_id,campaign_name,campaign_status,currency_code,impressions,clicks,cost,conversions,all_conversions 等)",
  "google_ads_daily_event_metrics(转化事件，日×账户×Campaign×转化动作；stat_date,customer_id,campaign_id,action,action_name,action_aliasname,conversions,all_conversions)",
  "google_ads_daily_keyword_metrics(关键词，日×账户×Campaign×广告组×关键词；ad_group_id,criterion_id,keyword_text,match_type,criterion_status,quality_score,effective_cpc_bid,impressions,clicks,cost,conversions 等)",
  "google_ads_daily_asset_metrics(素材，source=AD_ASSET/ASSET_GROUP/VIDEO；asset_id,asset_type,field_type,asset_text,youtube_video_id,performance_label,impressions,clicks,cost,conversions 等)",
  "google_ads_daily_searchkey_metrics(搜索词，百万行级大表——必须 WHERE 限定 stat_date、聚合并 LIMIT≤300；source,search_term,keyword_text,criterion_id,ad_group_id,impressions,clicks,cost,conversions 等)",
  "google_ads_daily_campaign_tcpa_metrics(Campaign 目标 CPA，仅当日设有 tCPA 的行；average_target_cpa 为当日加权平均目标，cost,conversions,cost_per_conversion；期间实际 CPA=SUM(cost)/SUM(conversions))",
  "google_ads_daily_campaign_budget_metrics(Campaign 每日预算，当日有投放的 Campaign；budget_amount 为当日结束时预算，budget_amount_source=change_history 精确/estimated 为 30 天前估计值，budget_id,budget_period,budget_explicitly_shared,cost,budget_utilization,search_budget_lost_impression_share；期间利用率=SUM(cost)/SUM(budget_amount)，共享预算不能按 Campaign 相加)",
  "明细表均按 stat_date+customer_id+campaign_id 关联 google_ads_daily_metrics",
].join("、");

/** 数据分析算子 ID 枚举（与 registry 数据算子保持一致） */
export const DATA_OPERATOR_IDS = ["aggregate", "timeseries", "anomaly", "filter", "transform", "join"] as const;
export type DataOperatorId = (typeof DATA_OPERATOR_IDS)[number];

/** run_operator 工具描述：算子清单 + 指标/维度目录（由语义层动态生成，缺省内置模型） */
export function runOperatorToolDescription(models?: SemanticModelDef[]): string {
  return `执行预置数据分析算子（算子优先原则：标准分析动作必须先调算子，不要自己拼 SQL）。可用算子：
- aggregate 分组聚合：input {metric, groupBy, dimensionValue?, from?, to?}，groupBy 必须是该指标所属模型的维度，可选按维度值过滤，返回分组聚合结果（降序）
- timeseries 时序分析：input {metric, granularity?(day/week/month，默认 month), from?, to?}，输出逐期数值与环比 mom_pct / 同比 yoy_pct
- anomaly 异常检测：input {metric, threshold?(1-5，默认 2), from?, to?}，基于 28 日滚动窗口 Z-Score 检出异常日
- filter 条件下钻：input {model, filters?(维度Id到维度值的对象，如 {"ad_channel":"Meta"}), from?, to?}，按模型全维度分组输出全部指标，用于下钻验证
- transform 派生指标：input {from?, to?}，按月输出投放归因派生指标：CPI（花费/下载）、CPM、CTR、点击注册率、FD 率、RD 率、ROI（充值金额/花费）
- join 跨源关联：input {from?, to?}，投放日汇总 × 投放计划表，按渠道×承接端对比实际效果与计划累计口径
所有算子只按「语义指标 key + 维度 id」取数：数据源路由（本地 PG 库 / 外部 API 源的本地缓存+API 直查）由算子依据指标所属数据源自动决定，你无需也不能指定 sourceId、path 或上游 slug。Google Ads 指标例外：已同步落地本地表（data.google_ads_daily_metrics），一律本地查询（不直连 API），目标日期超出本地范围时如实说明并建议补同步；其他外部 API 源的最新或明细数据同样用 aggregate、filter——指定语义指标 key 与维度 id 即可，目标日期超出本地范围时算子会自动直连 API 取回。
可用指标（metric 参数取值·各数据源平等构成统一数据集合）。指标 id 若形如「表名.指标」（如 google_ads_daily_metrics.impressions）表示该指标同时存在于多个数据源，须带表名限定精确指定来源；裸 id（如 spend）表示全局唯一。同名指标分属不同源时是彼此独立的数据（如 BI 同步的 channel_daily_metrics.impressions 与 Google Ads 的 google_ads_daily_metrics.impressions），无优先级——问题涉及该指标时须用各限定 key 每个来源分别取数，最后汇总对比，不得只取其一：
${operatorMetricCatalogSummary(models)}
各模型可用维度（aggregate 的 groupBy / filter 的 filters 键）：
${operatorDimensionCatalogSummary(models)}
日期格式 YYYY-MM-DD。`;
}

/** run_operator 工具描述（/ask 可用语义模型：内置 + DB 自定义，已剔除 Adjust） */
export async function runtimeRunOperatorToolDescription(): Promise<string> {
  return runOperatorToolDescription(await askSemanticModels());
}

/** 算子工具描述（google_ads 范围）：只含七张表的指标与维度 */
function googleAdsOperatorDescription(models: SemanticModelDef[]): string {
  return `对 Google Ads 七张日指标表执行预置分析算子（标准分析动作优先用算子，不要自己拼 SQL）。可用算子：
- aggregate 分组聚合：input {metric, groupBy, dimensionValue?, from?, to?}，groupBy 必须是该指标所属表的维度，可按维度值过滤，返回分组结果（降序）
- timeseries 时序分析：input {metric, granularity?(day/week/month，默认 month), from?, to?}，输出逐期数值与环比 mom_pct / 同比 yoy_pct
- anomaly 异常检测：input {metric, threshold?(1-5，默认 2), from?, to?}，基于 28 日滚动窗口 Z-Score 检出异常日
- filter 条件下钻：input {model, filters?(维度 id 到维度值的对象，如 {"campaign_id":"24456763176"}), from?, to?}，model 为下方维度目录括号内的模型 id，按全维度分组输出全部指标
日期格式 YYYY-MM-DD；搜索词表必须同时传 from 与 to。
指标 id 形如「表名.指标」时必须带表名。多张表的同名指标是同一投放数据的不同粒度：按问题需要的粒度选一张表，不要跨表相加；Campaign 与账户整体数据用 google_ads_daily_metrics。
可用指标（metric 取值）：
${operatorMetricCatalogSummary(models)}
各表可用维度（aggregate 的 groupBy / filter 的 filters 键）：
${operatorDimensionCatalogSummary(models)}`;
}

/** 已同步落地本地模型是否已挂载（Google Ads；workers 装配受限 sql_query/inspect_schema 的依据） */
export async function localSyncedModelExists(): Promise<boolean> {
  try {
    const models = await askSemanticModels();
    return models.some((m) => ASK_SYNCED_TABLES.has(m.table.toLowerCase()));
  } catch {
    return false;
  }
}

/**
 * 单表数据新鲜度：时间列的 MIN/MAX + 行数。
 * 无时间列（如 products 用 id）或查询失败（表不存在等）返回 null，降级为不标注，不阻断数据字典生成。
 */
async function queryTableFreshness(
  schema: string, table: string, timeColumn: string,
): Promise<{ count: number; min: string; max: string } | null> {
  if (timeColumn === "id") return null; // 非时间列，无新鲜度语义
  const safe = (s: string) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s);
  if (!safe(schema) || !safe(table) || !safe(timeColumn)) return null;
  try {
    const sql = `SELECT COUNT(*)::int AS n, MIN("${timeColumn}")::text AS lo, MAX("${timeColumn}")::text AS hi FROM "${schema}"."${table}"`;
    const r = await executeReadOnlyQuery(env.DATABASE_URL, sql, { maxRows: 1, timeoutMs: 5_000, schema });
    const row = r.rows[0] as { n?: number; lo?: string; hi?: string } | undefined;
    if (!row) return null;
    return { count: Number(row.n ?? 0), min: String(row.lo ?? ""), max: String(row.hi ?? "") };
  } catch {
    return null;
  }
}

/**
 * 数据字典（/ask 可用语义模型：内置 + DB 自定义，已剔除 Adjust 模型）
 *
 * 关键：为每张表注入「本地数据新鲜度」（时间范围 + 行数）与「来源血缘」，让 LLM 能判断
 * 用户所问日期是否已被本地快照覆盖——已同步落地表（Google Ads）一律本地查询，
 * 超出范围时如实说明并建议补同步；其他关联 API 源的表范围外由算子自动直连其 API 源取最新。
 */
export async function runtimeTablesHint(scope: AgentScope = "ask"): Promise<string> {
  // models 与 sources 相互独立：并行拉取，避免串行等待（server-sequential-independent-await）
  const [models, sources] = await Promise.all([
    scopedSemanticModels(scope),
    listDataSources().catch(() => [] as Array<ResolvedDataSource & { status: string }>),
  ]);
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const lines = await Promise.all(
    models.map(async (m) => {
      const dims = m.dimensions.map((d) => d.id).join(", ");
      const mets = m.metrics.map((x) => x.id).join(", ");
      let line = `- ${m.schema}.${m.table}（${m.name}）：${dims} | 指标：${mets}`;
      // 表间关联（语义层 relations）：提示 sql_query 关联键与基数
      if (m.relations?.length) {
        line += ` | 关联：${m.relations.map((r) => `${r.table} ON ${r.on.join("+")}（${r.description}）`).join("；")}`;
      }
      if (LARGE_TABLES.has(m.table.toLowerCase())) {
        line += ` | ⚠️ 百万行级大表：SQL 必须限定 stat_date、聚合并 LIMIT≤${LARGE_TABLE_MAX_LIMIT}，算子必须同时传 from/to`;
      }
      const fresh = await queryTableFreshness(m.schema, m.table, m.timeColumn);
      if (fresh) {
        line += fresh.count === 0
          ? ` | ⚠️ 本地暂无数据（0 行，尚未同步）`
          : ` | 本地数据范围：${fresh.min.slice(0, 10)} ~ ${fresh.max.slice(0, 10)}（${fresh.count} 行）`;
      }
      // 血缘：已同步落地表（Google Ads）一律本地查询；其他关联 API 源的表范围外由算子自动直连补取最新
      const src = scope === "ask" && m.dataSourceId ? sourceById.get(m.dataSourceId) : undefined;
      if (src?.type === "api") {
        line += src.apiConfig?.protocol === "google_ads"
          ? ` | 数据由「${src.name}」定时同步入库（T+1）：取数一律本地算子/SQL（aggregate/filter/timeseries/anomaly 或 sql_query 查本表），不直连 API；目标日期超出本地数据范围时如实说明并建议补同步（POST /api/v1/syncs/google-ads），勿用陈旧数据冒充最新`
          : ` | 数据由「${src.name}」API 同步入库；查本地范围外的最新/明细数据仍用 aggregate、filter 指定该表的语义指标 key 与维度 id，算子会自动直连该 API 源（经本地缓存+API 直查）取回，无需关心 sourceId/path/上游 slug`;
      }
      return line;
    }),
  );
  if (scope === "google_ads") {
    return [
      ...lines,
      "",
      "口径说明：",
      "- 数据每日定时同步（T+1）。目标日期超出上面的数据范围时如实说明并建议补同步，不得用旧数据代替。",
      "- 目标 CPA 表只含当日设有目标 CPA 的 Campaign；期间实际 CPA = SUM(cost)/SUM(conversions)。",
      "- 预算表的期间利用率 = SUM(cost)/SUM(budget_amount)；共享预算不能按 Campaign 相加；budget_amount_source=estimated 为估计值。",
    ].join("\n");
  }
  // 本地 SQL 通路断开：字典置顶横幅，本地表仅供结构参考，取数一律经 API 数据源；已同步落地白名单表例外
  const banner = env.ASK_LOCAL_SQL_ENABLED
    ? ""
    : "⚠️ 本地 SQL 查询已停用（ASK_LOCAL_SQL_ENABLED=false）：除已同步落地白名单表（Google Ads 日报表与事件/关键词/素材/搜索词/tCPA/预算 明细表 data.google_ads_daily_*，可用 sql_query/本地算子查询）外，下列本地表仅供结构参考、不可查询；取数一律经 API 数据源——其他已建模 API 源用 run_operator（aggregate/filter/timeseries/anomaly 自动直连 API），GA4 用 query_api_source。\n";
  return banner + lines.join("\n");
}

// ─── 结构化执行结果（HTTP API 与老工具共用） ──────────────────────────────────

/** SQL 拒绝原因：excluded_table=Adjust 等排除表；large_table=大表护栏；restricted_mode=受限白名单；execution_error=执行失败 */
export type AgentSqlResult =
  | { ok: true; columns: string[]; rows: Record<string, unknown>[]; rowCount: number; truncated: boolean; elapsedMs: number }
  | { ok: false; reason: "excluded_table" | "large_table" | "restricted_mode" | "execution_error"; error: string; hint?: string };

/** 只读 SQL 查询（data schema）：全部护栏在服务端强制，返回完整结果（≤300 行），展示截断由调用方决定 */
export async function agentSqlQuery(sql: string, scope: AgentScope = "ask"): Promise<AgentSqlResult> {
  try {
    // 问答数据范围：不可查询的表（Adjust 数据）无论总开关如何一律拦截
    const excluded = findAskExcludedTable(sql);
    if (excluded) {
      return { ok: false, reason: "excluded_table", error: `表 ${excluded} 不在问答查询范围内，不可查询` };
    }
    if (scope === "google_ads") {
      const violation = await googleAdsScopeViolation(sql);
      if (violation) return { ok: false, reason: "restricted_mode", error: violation };
    }
    // 大表护栏：搜索词表须限定日期、聚合并 LIMIT（无论总开关如何）
    const largeViolation = largeTableSqlViolation(sql);
    if (largeViolation) return { ok: false, reason: "large_table", error: largeViolation };
    // 受限模式：本地 SQL 总开关关闭时，仅放行已同步落地白名单表（Google Ads 每日指标），
    // 其他本地表与跨 schema 引用一律拦截（与算子白名单豁免同口径）
    if (scope === "ask" && !env.ASK_LOCAL_SQL_ENABLED) {
      const allowed = [...ASK_SYNCED_TABLES];
      if (!allowed.some((t) => new RegExp(`\\b${t}\\b`, "i").test(sql))) {
        return { ok: false, reason: "restricted_mode", error: `本地 SQL 总开关已关闭（ASK_LOCAL_SQL_ENABLED=false），当前仅开放已同步落地表 ${allowed.map((t) => `data.${t}`).join("/")}；SQL 必须查询这些表。其他本地表不可查询；GA4 等未落地 API 源用 query_api_source。` };
      }
      if (/\b(cause|public|pg_catalog|information_schema)\s*\./i.test(sql)) {
        return { ok: false, reason: "restricted_mode", error: "受限模式禁止跨 schema 查询（cause/public/pg_catalog/information_schema），只能查 data schema 的白名单表" };
      }
      const allTables = await introspectSchema(env.DATABASE_URL, "data");
      const hitOther = allTables
        .map((t) => t.table)
        .filter((t) => !ASK_SYNCED_TABLES.has(t.toLowerCase()))
        .find((t) => new RegExp(`\\b${t}\\b`, "i").test(sql));
      if (hitOther) {
        return { ok: false, reason: "restricted_mode", error: `受限模式下表 ${hitOther} 不可查询，仅开放 ${allowed.map((t) => `data.${t}`).join("/")}；请只围绕白名单表拼 SQL` };
      }
    }
    const result = await executeReadOnlyQuery(env.DATABASE_URL, sql, {
      maxRows: 300,
      timeoutMs: 20_000,
      schema: "data",
    });
    return { ok: true, ...result };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: "execution_error", error: msg, hint: "请检查 SQL 语法与表/列名（可用 inspect_schema 查看结构）" };
  }
}

/** 可见表（受限模式下仅暴露已同步落地白名单表；不可查询的表始终隐藏） */
async function visibleTables(scope: AgentScope): Promise<TableMeta[]> {
  const tables = (await introspectSchema(env.DATABASE_URL, "data"))
    .filter((t) => !findAskExcludedTable(t.table));
  if (scope === "google_ads") return tables.filter((t) => GOOGLE_ADS_SCOPE_TABLES.has(t.table.toLowerCase()));
  return env.ASK_LOCAL_SQL_ENABLED ? tables : tables.filter((t) => ASK_SYNCED_TABLES.has(t.table.toLowerCase()));
}

export type AgentSchemaResult =
  | { ok: true; overview: Array<{ table: string; columns: string[] }> }
  | { ok: true; detail: TableMeta }
  | { ok: false; error: string; available: string[] };

/** 查看库表结构：不传 table 返回可见表概览；传 table 返回该表完整列结构 */
export async function agentInspectSchema(table?: string, scope: AgentScope = "ask"): Promise<AgentSchemaResult> {
  try {
    const tables = await visibleTables(scope);
    if (table) {
      const target = tables.find((t) => t.table === table);
      if (!target) {
        return { ok: false, error: `表 data.${table} 不存在或当前不可查询`, available: tables.map((t) => t.table) };
      }
      return { ok: true, detail: target };
    }
    return {
      ok: true,
      overview: tables.map((t) => ({ table: t.table, columns: t.columns.map((c) => `${c.name}:${c.dataType}`) })),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: msg, available: [] };
  }
}

export type AgentOperatorResult =
  | { ok: true; columns: string[]; rows: Record<string, unknown>[]; rowCount: number; notes: string[]; sql?: string; elapsedMs: number }
  | { ok: false; reason: "large_table" | "operator_error"; error: string; hint?: string };

/** 执行数据分析算子（仅可寻址 /ask 可用语义模型；大表必须限定日期区间） */
export async function agentRunOperator(
  operatorId: string, input: Record<string, unknown>, scope: AgentScope = "ask",
): Promise<AgentOperatorResult> {
  try {
    const models = await scopedSemanticModels(scope);
    const violation = largeTableOperatorViolation(operatorId, input, models);
    if (violation) return { ok: false, reason: "large_table", error: violation };
    const result = await runOperator(operatorId, input, { models });
    if (!result.ok) {
      return {
        ok: false, reason: "operator_error", error: result.error ?? "算子执行失败",
        hint: "请核对算子参数：metric 必须在指标目录内，groupBy 必须是该指标所属模型的维度，日期格式 YYYY-MM-DD",
      };
    }
    return {
      ok: true, columns: result.columns, rows: result.rows, rowCount: result.rowCount,
      notes: result.notes, sql: result.sql, elapsedMs: result.elapsedMs,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: "operator_error", error: msg };
  }
}

/** Agent 上下文（HTTP Agent API 入口一次性拉取，google_ads 范围）：数据字典 + 算子目录 + 通路开关 + 业务时间 */
export interface AgentContext {
  tablesHint: string;
  operatorDescription: string;
  sqlEnabled: boolean;
  syncedTables: string[];
  /** 当前时间（UTC+8，ISO 风格）；模型无时间概念，相对日期须以此换算 */
  currentTime: string;
  /** 业务日期（UTC+8，YYYY-MM-DD） */
  businessDate: string;
}

export async function agentOperatorDescription(): Promise<string> {
  return googleAdsOperatorDescription(await scopedSemanticModels("google_ads"));
}

export async function agentContext(): Promise<AgentContext> {
  const [tablesHint, operatorDescription] = await Promise.all([
    runtimeTablesHint("google_ads"),
    agentOperatorDescription(),
  ]);
  const utc8 = new Date(Date.now() + 8 * 3_600_000);
  return {
    tablesHint,
    operatorDescription,
    sqlEnabled: env.ASK_LOCAL_SQL_ENABLED,
    syncedTables: [...GOOGLE_ADS_LOCAL_TABLES],
    currentTime: `${utc8.toISOString().slice(0, 19).replace("T", " ")} (UTC+8)`,
    businessDate: utc8.toISOString().slice(0, 10),
  };
}