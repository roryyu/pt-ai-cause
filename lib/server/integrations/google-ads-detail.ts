import { prisma } from "@/lib/db";
import {
  ASSET_COLUMNS, BUDGET_COLUMNS, KEYWORD_COLUMNS, SEARCHKEY_COLUMNS, TCPA_COLUMNS, TABLE, EVENT_TABLE,
  KEYWORD_TABLE, ASSET_TABLE, SEARCHKEY_TABLE, TCPA_TABLE, BUDGET_TABLE,
} from "./google-ads-sync";
import { GOOGLE_ADS_SEMANTIC_MODELS, type GoogleAdsSemanticModel } from "./google-ads-semantic";
import {
  GOOGLE_ADS_DETAIL_DEFAULT_LIMIT, type GoogleAdsDetailResult, type GoogleAdsDetailScope, type GoogleAdsDetailTableKey,
} from "./google-ads-detail-scope";

/**
 * Google Ads 本地明细直查（MCP ask 的 googleAdsDetail 路径，不经 LLM）。
 *
 * 按表 + 日期窗口（+ 可选账户 / Campaign）逐行返回 7 张 Google Ads 同步落地表的原始明细，
 * 按主键排序、limit/offset 分页，保证调用方可完整取回区间内全部明细数据。
 * 列集合取自物理表（information_schema，进程内缓存）：除 synced_at 外的全部列，原值不聚合；
 * 数值列统一 ::float8 出口（避免 pg numeric/int8 序列化问题），日期列 to_char 为 YYYY-MM-DD。
 *
 * 完整性口径（与 googleAdsReport 一致的诚实边界）：
 * - 指定 customerId 但该账户在本表从未同步 → 抛「未开通」；
 * - 区间任一端超出已同步覆盖 → incomplete（只返回已同步部分，提示补同步）；
 * - 区间内无行 → empty。
 */

/** 各表主键列（排序与分页稳定性依据）：明细表取同步列规格的主键维 */
const pkOf = (columns: ReadonlyArray<{ col: string; kind: string }>) =>
  columns.filter((c) => c.kind === "dim" || c.kind === "criterion").map((c) => c.col);

interface DetailTableSpec { tableRef: string; pk: string[]; notes: string[] }

const BASE_NOTES = ["金额为账户币种（见 currency_code，不同币种不得相加；*_micros 为同值的微单位）；ctr 等 rate/share 列为 0~1 比例，跨行汇总须用基列重算", "数据由定时同步落地（T+1）"];

export const GOOGLE_ADS_DETAIL_TABLES: Record<GoogleAdsDetailTableKey, DetailTableSpec> = {
  daily: { tableRef: TABLE, pk: ["stat_date", "customer_id", "campaign_id"], notes: [] },
  event: { tableRef: EVENT_TABLE, pk: ["stat_date", "customer_id", "campaign_id", "action"], notes: ["每个转化动作一行；单动作成本须关联 daily 取 cost"] },
  keyword: { tableRef: KEYWORD_TABLE, pk: pkOf(KEYWORD_COLUMNS), notes: ["只含当日有展示的关键词；quality_score 为 0 表示无值"] },
  asset: { tableRef: ASSET_TABLE, pk: pkOf(ASSET_COLUMNS), notes: ["source 区分 AD_ASSET/ASSET_GROUP/VIDEO；同一素材可在多个广告/位置出现多行，汇总时注意重复"] },
  searchkey: { tableRef: SEARCHKEY_TABLE, pk: pkOf(SEARCHKEY_COLUMNS), notes: ["source=KEYWORD 可按 ad_group_id+criterion_id 关联 keyword；PMAX 只到 Campaign 级"] },
  tcpa: { tableRef: TCPA_TABLE, pk: pkOf(TCPA_COLUMNS), notes: ["只含当日设有目标 CPA 的行；期间实际 CPA=SUM(cost)/SUM(conversions)，期间目标按花费加权 SUM(average_target_cpa*cost)/SUM(cost)"] },
  budget: { tableRef: BUDGET_TABLE, pk: pkOf(BUDGET_COLUMNS), notes: ["只含当日有投放的 Campaign；budget_amount 为当日结束时的预算，budget_amount_source=estimated 表示 30 天前的估计值；共享预算（budget_explicitly_shared=true）多个 Campaign 共用一笔，不能直接相加；期间利用率=SUM(cost)/SUM(budget_amount)"] },
};

/** 列名白名单（拼入 SQL 前校验，来源虽为系统目录仍做防御） */
const SAFE_COL = /^[a-z_][a-z0-9_]*$/;
/** 不对外返回的同步元数据列 */
const HIDDEN_COLS = new Set(["synced_at"]);
const NUMERIC_TYPES = new Set(["smallint", "integer", "bigint", "numeric", "real", "double precision"]);

export interface PhysicalColumn { name: string; dataType: string }

/** 物理列 → SELECT 表达式（纯函数）：日期 to_char、数值 ::float8、其余原样 */
export function selectExprOf(col: PhysicalColumn): string {
  if (!SAFE_COL.test(col.name)) throw new Error(`非法列名：${col.name}`);
  if (col.dataType === "date") return `to_char(${col.name}, 'YYYY-MM-DD') AS ${col.name}`;
  if (NUMERIC_TYPES.has(col.dataType)) return `${col.name}::float8 AS ${col.name}`;
  return col.name;
}

/** 输出列（纯函数）：去掉元数据列，stat_date 置首，其余按物理顺序 */
export function outputColumnsOf(columns: PhysicalColumn[]): PhysicalColumn[] {
  const visible = columns.filter((c) => !HIDDEN_COLS.has(c.name));
  return [...visible.filter((c) => c.name === "stat_date"), ...visible.filter((c) => c.name !== "stat_date")];
}

const columnCache = new Map<string, PhysicalColumn[]>();

async function physicalColumns(tableRef: string): Promise<PhysicalColumn[]> {
  const cached = columnCache.get(tableRef);
  if (cached) return cached;
  const [schema, name] = tableRef.split(".");
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string; data_type: string }>>(
    `SELECT column_name AS name, data_type FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
    schema, name,
  );
  if (!rows.length) throw new Error(`${tableRef} 不存在（尚未执行 Google Ads 同步迁移）`);
  const columns = outputColumnsOf(rows.map((r) => ({ name: r.name, dataType: r.data_type })));
  columnCache.set(tableRef, columns);
  return columns;
}

function modelOf(tableRef: string): GoogleAdsSemanticModel {
  const model = GOOGLE_ADS_SEMANTIC_MODELS.find((m) => m.tableRef === tableRef);
  if (!model) throw new Error(`未找到 ${tableRef} 的语义模型`);
  return model;
}

/** 构建 WHERE 条件与参数（纯函数，$1/$2 恒为起止日期） */
export function buildDetailWhere(scope: GoogleAdsDetailScope): { where: string; params: unknown[] } {
  const conditions = ["stat_date BETWEEN $1::date AND $2::date"];
  const params: unknown[] = [scope.startDate, scope.endDate];
  if (scope.customerId) {
    params.push(scope.customerId);
    conditions.push(`customer_id = $${params.length}`);
  }
  if (scope.campaignIds?.length) {
    params.push(scope.campaignIds);
    conditions.push(`campaign_id = ANY($${params.length}::text[])`);
  }
  return { where: conditions.join(" AND "), params };
}

export async function readGoogleAdsDetail(scope: GoogleAdsDetailScope): Promise<GoogleAdsDetailResult> {
  const spec = GOOGLE_ADS_DETAIL_TABLES[scope.table];
  const model = modelOf(spec.tableRef);
  const physical = await physicalColumns(spec.tableRef);
  const limit = scope.limit ?? GOOGLE_ADS_DETAIL_DEFAULT_LIMIT;
  const offset = scope.offset ?? 0;
  const columns = physical.map((c) => c.name);
  const base = { table: scope.table, tableRef: spec.tableRef, modelName: model.name, scope, columns, offset, notes: [...BASE_NOTES, ...spec.notes] };

  // 已同步覆盖（MIN/MAX 走主键首列 stat_date 索引）
  const coverageParams = scope.customerId ? [scope.customerId] : [];
  const [cov] = await prisma.$queryRawUnsafe<Array<{ lo: string | null; hi: string | null }>>(
    `SELECT MIN(stat_date)::text AS lo, MAX(stat_date)::text AS hi FROM ${spec.tableRef}${scope.customerId ? " WHERE customer_id = $1" : ""}`,
    ...coverageParams,
  );
  if (!cov?.lo || !cov.hi) {
    if (scope.customerId) throw new Error(`当前服务未开通该 Google Ads 客户账户（${spec.tableRef} 无该账户数据）`);
    return { ...base, status: "empty", coverage: null, rows: [], totalRows: 0, returnedRows: 0, nextOffset: null };
  }
  const coverage = { from: cov.lo, to: cov.hi };
  const outside = scope.startDate < coverage.from || scope.endDate > coverage.to;

  const { where, params } = buildDetailWhere(scope);
  const [count] = await prisma.$queryRawUnsafe<Array<{ n: bigint | number }>>(
    `SELECT COUNT(*) AS n FROM ${spec.tableRef} WHERE ${where}`, ...params,
  );
  const totalRows = Number(count?.n ?? 0);
  const rows = totalRows === 0 || offset >= totalRows ? [] : await prisma.$queryRawUnsafe<Array<Record<string, string | number | null>>>(
    `SELECT ${physical.map(selectExprOf).join(", ")}
     FROM ${spec.tableRef}
     WHERE ${where}
     ORDER BY ${spec.pk.join(", ")}
     LIMIT ${limit} OFFSET ${offset}`,
    ...params,
  );
  const nextOffset = offset + rows.length < totalRows ? offset + rows.length : null;
  const status: GoogleAdsDetailResult["status"] = outside ? "incomplete" : totalRows === 0 ? "empty" : "complete";
  const notes = outside
    ? [...base.notes, `请求区间超出已同步日期 ${coverage.from} ~ ${coverage.to}，仅返回已同步部分；可补同步（POST /api/v1/syncs/google-ads）后重试`]
    : base.notes;
  return { ...base, notes, status, coverage, rows, totalRows, returnedRows: rows.length, nextOffset };
}
