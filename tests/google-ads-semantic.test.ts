/**
 * Google Ads 语义层初始化测试（google-ads-semantic.ts）
 *
 * - 7 个模型覆盖全部 Google Ads 落地表，字段列与同步列规格/迁移一致（防口径漂移）
 * - 字段满足 /semantic 界面编辑约束（id 唯一、名称/说明长度），关联关系引用的列在两表均存在
 * - 挂载幂等：按 id ON CONFLICT 更新，不先删后插；废弃指标定义清理
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $queryRawUnsafe: vi.fn(async () => [] as unknown[]),
  $executeRawUnsafe: vi.fn(async () => 0),
}));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" } }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import {
  GOOGLE_ADS_METRIC_DEFINITIONS, GOOGLE_ADS_SEMANTIC_MODELS, mountGoogleAdsSemanticLayer, semanticFieldsOf,
} from "@/lib/server/integrations/google-ads-semantic";
import {
  ASSET_COLUMNS, ASSET_TABLE, EVENT_TABLE, GOOGLE_ADS_METRICS, KEYWORD_COLUMNS, KEYWORD_TABLE,
  SEARCHKEY_COLUMNS, SEARCHKEY_TABLE, TABLE, TCPA_COLUMNS, TCPA_TABLE, BUDGET_COLUMNS, BUDGET_TABLE,
} from "@/lib/server/integrations/google-ads-sync";
import { GOOGLE_ADS_LOCAL_TABLES } from "@/lib/server/operators/data-operators";
import { DimensionFieldInputSchema, MetricFieldInputSchema, assertFieldIdsUnique } from "@/lib/server/semantic/model-store";

/** 读取迁移文件中某表 CREATE TABLE 的列名 */
function migrationColumns(dir: string, table: string): Set<string> {
  const sql = readFileSync(resolve(__dirname, `../prisma/migrations/${dir}/migration.sql`), "utf8");
  const bare = table.split(".")[1]!;
  const start = sql.indexOf(`"${bare}"`);
  const body = sql.slice(start, sql.indexOf(");", start));
  return new Set([...body.matchAll(/^\s+"(\w+)"/gm)].map((m) => m[1]!));
}

/** 各表可用列（明细表取同步列规格，日报/事件表取迁移与指标定义） */
const TABLE_COLUMNS: Record<string, Set<string>> = {
  [TABLE]: new Set([
    ...migrationColumns("20261201105000_google_ads_daily_metrics", TABLE),
    ...GOOGLE_ADS_METRICS.map((m) => m.column),
  ]),
  [EVENT_TABLE]: migrationColumns("20261204100000_google_ads_daily_event_metrics", EVENT_TABLE),
  [KEYWORD_TABLE]: new Set(KEYWORD_COLUMNS.map((c) => c.col)),
  [ASSET_TABLE]: new Set(ASSET_COLUMNS.map((c) => c.col)),
  [SEARCHKEY_TABLE]: new Set(SEARCHKEY_COLUMNS.map((c) => c.col)),
  [TCPA_TABLE]: new Set(TCPA_COLUMNS.map((c) => c.col)),
  [BUDGET_TABLE]: new Set(BUDGET_COLUMNS.map((c) => c.col)),
};

beforeEach(() => {
  prismaMock.$executeRawUnsafe.mockClear();
  prismaMock.$queryRawUnsafe.mockClear();
});

describe("Google Ads 语义模型定义", () => {
  it("覆盖全部 7 张落地表，与 /ask 白名单一致，模型 id 唯一", () => {
    const tables = GOOGLE_ADS_SEMANTIC_MODELS.map((m) => m.tableRef.split(".")[1]);
    expect(tables.sort()).toEqual([...GOOGLE_ADS_LOCAL_TABLES].sort());
    expect(new Set(GOOGLE_ADS_SEMANTIC_MODELS.map((m) => m.id)).size).toBe(7);
  });

  it("迁移解析可用（防止列集合为空导致断言失效）", () => {
    expect(TABLE_COLUMNS[TABLE]!.has("campaign_status")).toBe(true);
    expect(TABLE_COLUMNS[EVENT_TABLE]!.has("action_aliasname")).toBe(true);
  });

  it.each(GOOGLE_ADS_SEMANTIC_MODELS.map((m) => [m.name, m] as const))("%s：指标/维度列均存在于物理表", (_name, model) => {
    const cols = TABLE_COLUMNS[model.tableRef]!;
    const missing = [...model.metrics, ...model.dimensions].map((f) => f.column).filter((c) => !cols.has(c));
    expect(missing).toEqual([]);
    expect(cols.has(model.timeColumn)).toBe(true);
  });

  it.each(GOOGLE_ADS_SEMANTIC_MODELS.map((m) => [m.name, m] as const))("%s：满足 /semantic 编辑约束", (_name, model) => {
    expect(() => assertFieldIdsUnique(model.metrics, model.dimensions)).not.toThrow();
    for (const m of model.metrics) expect(MetricFieldInputSchema.safeParse(m).success, m.id).toBe(true);
    for (const d of model.dimensions) expect(DimensionFieldInputSchema.safeParse(d).success, d.id).toBe(true);
    expect(model.description.length).toBeLessThanOrEqual(500);
  });

  it("明细表均声明与日报表的关联，关联列在两表都存在", () => {
    for (const model of GOOGLE_ADS_SEMANTIC_MODELS.filter((m) => m.tableRef !== TABLE)) {
      expect(model.relations.some((r) => r.table === TABLE && r.on.join() === "stat_date,customer_id,campaign_id"), model.id).toBe(true);
      for (const r of model.relations) {
        for (const col of r.on) {
          expect(TABLE_COLUMNS[model.tableRef]!.has(col), `${model.id}.${col}`).toBe(true);
          expect(TABLE_COLUMNS[r.table]!.has(col), `${r.table}.${col}`).toBe(true);
        }
      }
    }
  });

  it("tCPA 口径：目标为加权平均，实际 CPA 用 SUM(cost)/SUM(conversions)", () => {
    const tcpa = GOOGLE_ADS_SEMANTIC_MODELS.find((m) => m.tableRef === TCPA_TABLE)!;
    expect(tcpa.description).toContain("SUM(cost)/SUM(conversions)");
    const defs = new Map(GOOGLE_ADS_METRIC_DEFINITIONS.map(([id, , , formula]) => [id, formula]));
    expect(defs.get("metric_gads_tcpa_actual")).toBe("SUM(cost) / SUM(conversions)");
    expect(defs.get("metric_gads_tcpa_target")).toContain("average_target_cpa * cost");
    const budget = GOOGLE_ADS_SEMANTIC_MODELS.find((m) => m.tableRef === BUDGET_TABLE)!;
    expect(budget.description).toContain("budget_amount_source");
    expect(defs.get("metric_gads_budget_utilization")).toContain("SUM(cost) / SUM(budget_amount)");
  });

  it("搜索词模型声明大表查询约束", () => {
    const sk = GOOGLE_ADS_SEMANTIC_MODELS.find((m) => m.tableRef === SEARCHKEY_TABLE)!;
    expect(sk.description).toContain("stat_date");
    expect(sk.description).toContain("LIMIT");
  });
});

describe("mountGoogleAdsSemanticLayer 幂等挂载", () => {
  it("按 id ON CONFLICT 更新 7 个模型与全部指标定义，不删除语义模型", async () => {
    const result = await mountGoogleAdsSemanticLayer({ dataSourceId: "data_source_gads" });
    const calls = prismaMock.$executeRawUnsafe.mock.calls as unknown as Array<[string, ...unknown[]]>;
    const modelUpserts = calls.filter(([sql]) => sql.includes("INSERT INTO cause.semantic_models"));
    expect(modelUpserts).toHaveLength(7);
    for (const [sql, id, , sourceId, tableRef, fields] of modelUpserts) {
      expect(sql).toContain("ON CONFLICT (id) DO UPDATE");
      expect(sourceId).toBe("data_source_gads");
      const model = GOOGLE_ADS_SEMANTIC_MODELS.find((m) => m.id === id)!;
      expect(tableRef).toBe(model.tableRef);
      expect(JSON.parse(String(fields))).toEqual(JSON.parse(JSON.stringify(semanticFieldsOf(model))));
    }
    expect(calls.some(([sql]) => /DELETE FROM cause\.semantic_models/i.test(sql))).toBe(false);
    expect(calls.filter(([sql]) => sql.includes("INSERT INTO cause.metrics"))).toHaveLength(GOOGLE_ADS_METRIC_DEFINITIONS.length);
    expect(result).toEqual({ models: GOOGLE_ADS_SEMANTIC_MODELS.map((m) => m.id), metrics: GOOGLE_ADS_METRIC_DEFINITIONS.length });
  });

  it("未传数据源时按名称查找，未注册则不关联血缘", async () => {
    await mountGoogleAdsSemanticLayer();
    expect(prismaMock.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining("cause.data_sources"), "Google Ads", "api");
    const upsert = (prismaMock.$executeRawUnsafe.mock.calls as unknown as unknown[][]).find(([sql]) => String(sql).includes("cause.semantic_models"));
    expect(upsert?.[3]).toBeNull();
  });
});
