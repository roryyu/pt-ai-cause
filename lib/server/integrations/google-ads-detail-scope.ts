import { z } from "zod";

/**
 * Google Ads 本地明细直查范围（纯 zod，无服务端依赖：供 MCP 协议层与读取器共用）。
 *
 * table 取值与 Google Ads 同步落地表一一对应：
 * daily=日报表、event=转化事件、keyword=关键词、asset=素材、searchkey=搜索词、tcpa=Campaign 目标 CPA、budget=Campaign 预算。
 */
export const GOOGLE_ADS_DETAIL_TABLE_KEYS = ["daily", "event", "keyword", "asset", "searchkey", "tcpa", "budget"] as const;
export type GoogleAdsDetailTableKey = (typeof GOOGLE_ADS_DETAIL_TABLE_KEYS)[number];

/** 单次返回行数：缺省 / 上限（超出用 offset 续页） */
export const GOOGLE_ADS_DETAIL_DEFAULT_LIMIT = 500;
export const GOOGLE_ADS_DETAIL_MAX_LIMIT = 2000;
/** 日期窗口上限（天，含首尾）：搜索词为百万行级大表，窗口单独收紧 */
export const GOOGLE_ADS_DETAIL_MAX_DAYS = 366;
export const GOOGLE_ADS_SEARCHKEY_MAX_DAYS = 31;

const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期必须为 YYYY-MM-DD");
const IdSchema = z.string().regex(/^\d{1,20}$/, "ID 须为纯数字");

/** 含首尾的天数 */
export const inclusiveDays = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

export const googleAdsDetailScopeSchema = z.object({
  table: z.enum(GOOGLE_ADS_DETAIL_TABLE_KEYS)
    .describe("明细表：daily 日报（日×账户×Campaign）/ event 转化事件（×转化动作）/ keyword 关键词 / asset 素材 / searchkey 搜索词 / tcpa Campaign 目标CPA / budget Campaign 预算"),
  startDate: DateSchema.describe("开始日期（含，账户时区）"),
  endDate: DateSchema.describe("结束日期（含）"),
  customerId: z.string().regex(/^\d{10}$/, "customerId 须为 10 位数字").optional().describe("客户账户 ID（10 位，可选）"),
  campaignIds: z.array(IdSchema).min(1).max(50).optional().describe("限定 Campaign ID（最多 50 个，可选）"),
  limit: z.number().int().min(1).max(GOOGLE_ADS_DETAIL_MAX_LIMIT).optional()
    .describe(`单次返回行数（缺省 ${GOOGLE_ADS_DETAIL_DEFAULT_LIMIT}，上限 ${GOOGLE_ADS_DETAIL_MAX_LIMIT}）`),
  offset: z.number().int().min(0).optional().describe("续页偏移（取上次返回的 nextOffset）"),
}).strict()
  .refine((v) => v.startDate <= v.endDate, "startDate 不能晚于 endDate")
  .refine((v) => inclusiveDays(v.startDate, v.endDate) <= GOOGLE_ADS_DETAIL_MAX_DAYS, `日期窗口不能超过 ${GOOGLE_ADS_DETAIL_MAX_DAYS} 天`)
  .refine((v) => v.table !== "searchkey" || inclusiveDays(v.startDate, v.endDate) <= GOOGLE_ADS_SEARCHKEY_MAX_DAYS,
    `searchkey（搜索词，百万行级）日期窗口不能超过 ${GOOGLE_ADS_SEARCHKEY_MAX_DAYS} 天`);

export type GoogleAdsDetailScope = z.infer<typeof googleAdsDetailScopeSchema>;

/** 明细直查结果（MCP ask 的 googleAdsDetail 返回体） */
export interface GoogleAdsDetailResult {
  table: GoogleAdsDetailTableKey;
  /** 物理表（schema.table） */
  tableRef: string;
  /** 语义模型名 */
  modelName: string;
  /**
   * complete：区间完整落在已同步日期内；incomplete：区间超出已同步日期（仅返回已同步部分，数据 T+1）；
   * empty：区间内无行（Google 省略无指标日 / tCPA 未设目标等）
   */
  status: "complete" | "incomplete" | "empty";
  /** 已同步日期覆盖（按 customerId 过滤后；无数据为 null） */
  coverage: { from: string; to: string } | null;
  scope: GoogleAdsDetailScope;
  /** 列名（物理表除 synced_at 外的全部列，stat_date 在首，数值为原值） */
  columns: string[];
  rows: Array<Record<string, string | number | null>>;
  /** 区间内总行数 / 本页偏移 / 本页行数 / 下一页偏移（无更多为 null） */
  totalRows: number;
  offset: number;
  returnedRows: number;
  nextOffset: number | null;
  /** 口径说明（币种、比例、表特有注意事项） */
  notes: string[];
}
