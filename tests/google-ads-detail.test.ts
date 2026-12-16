import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Google Ads 本地明细直查测试（MCP ask 的 googleAdsDetail 路径，不连 DB）：
 * 1. 入参范围校验（日期顺序、窗口上限、searchkey 31 天、分页上限）；
 * 2. 各表排序主键与迁移 PRIMARY KEY 一致（分页稳定性）；
 * 3. 列表达式 / WHERE 构建纯函数；
 * 4. readGoogleAdsDetail 的完整性口径与分页（mock Prisma）。
 */
const prismaMock = vi.hoisted(() => ({ $queryRawUnsafe: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/env", () => ({ env: {} }));

import {
  googleAdsDetailScopeSchema, GOOGLE_ADS_DETAIL_TABLE_KEYS, GOOGLE_ADS_DETAIL_MAX_LIMIT,
} from "@/lib/server/integrations/google-ads-detail-scope";
import {
  GOOGLE_ADS_DETAIL_TABLES, buildDetailWhere, outputColumnsOf, readGoogleAdsDetail, selectExprOf,
} from "@/lib/server/integrations/google-ads-detail";

const scope = (extra: Record<string, unknown> = {}) =>
  googleAdsDetailScopeSchema.parse({ table: "keyword", startDate: "2026-12-01", endDate: "2026-12-07", ...extra });

describe("googleAdsDetailScopeSchema 入参校验", () => {
  it("合法范围通过，table 覆盖 7 张 Google Ads 表", () => {
    expect(GOOGLE_ADS_DETAIL_TABLE_KEYS).toEqual(["daily", "event", "keyword", "asset", "searchkey", "tcpa", "budget"]);
    expect(scope({ customerId: "1234567890", campaignIds: ["1", "2"], limit: 2000, offset: 10 }).limit).toBe(2000);
  });

  it("日期倒置、超 366 天、未知表、多余字段、limit 超上限一律拒绝", () => {
    const bad = [
      { startDate: "2026-12-07", endDate: "2026-12-01" },
      { startDate: "2025-01-01", endDate: "2026-12-07" },
      { table: "adjust" },
      { foo: 1 },
      { limit: GOOGLE_ADS_DETAIL_MAX_LIMIT + 1 },
      { customerId: "123" },
    ];
    for (const extra of bad) {
      expect(googleAdsDetailScopeSchema.safeParse({ table: "keyword", startDate: "2026-12-01", endDate: "2026-12-07", ...extra }).success).toBe(false);
    }
  });

  it("searchkey（百万行级）窗口不超过 31 天，其它表可到 366 天", () => {
    const wide = { startDate: "2026-10-01", endDate: "2026-12-07" };
    expect(googleAdsDetailScopeSchema.safeParse({ table: "searchkey", ...wide }).success).toBe(false);
    expect(googleAdsDetailScopeSchema.safeParse({ table: "searchkey", startDate: "2026-11-07", endDate: "2026-12-07" }).success).toBe(true);
    expect(googleAdsDetailScopeSchema.safeParse({ table: "asset", ...wide }).success).toBe(true);
  });
});

describe("排序主键与迁移一致", () => {
  const migrations = join(process.cwd(), "prisma/migrations");
  const sql = readdirSync(migrations).filter((d) => d.includes("google_ads"))
    .map((d) => readFileSync(join(migrations, d, "migration.sql"), "utf8")).join("\n");

  it.each(GOOGLE_ADS_DETAIL_TABLE_KEYS)("%s 表 pk 与 PRIMARY KEY 定义相同", (key) => {
    const spec = GOOGLE_ADS_DETAIL_TABLES[key];
    const name = spec.tableRef.split(".")[1]!;
    const block = sql.slice(sql.indexOf(`"${name}"`));
    const pk = block.match(/PRIMARY KEY \(([^)]+)\)/)?.[1]?.replace(/"/g, "").split(",").map((s) => s.trim());
    expect(spec.pk).toEqual(pk);
  });
});

describe("纯函数", () => {
  it("selectExprOf：日期 to_char、数值 ::float8、文本原样，非法列名抛错", () => {
    expect(selectExprOf({ name: "stat_date", dataType: "date" })).toBe("to_char(stat_date, 'YYYY-MM-DD') AS stat_date");
    expect(selectExprOf({ name: "cost_micros", dataType: "bigint" })).toBe("cost_micros::float8 AS cost_micros");
    expect(selectExprOf({ name: "cost", dataType: "numeric" })).toBe("cost::float8 AS cost");
    expect(selectExprOf({ name: "keyword_text", dataType: "text" })).toBe("keyword_text");
    expect(() => selectExprOf({ name: "x; DROP TABLE y", dataType: "text" })).toThrow("非法列名");
  });

  it("outputColumnsOf：去掉 synced_at，stat_date 置首", () => {
    const cols = outputColumnsOf([
      { name: "customer_id", dataType: "text" }, { name: "stat_date", dataType: "date" },
      { name: "synced_at", dataType: "timestamp with time zone" }, { name: "clicks", dataType: "bigint" },
    ]);
    expect(cols.map((c) => c.name)).toEqual(["stat_date", "customer_id", "clicks"]);
  });

  it("buildDetailWhere：日期恒为 $1/$2，账户与 Campaign 参数化", () => {
    expect(buildDetailWhere(scope())).toEqual({ where: "stat_date BETWEEN $1::date AND $2::date", params: ["2026-12-01", "2026-12-07"] });
    const w = buildDetailWhere(scope({ customerId: "1234567890", campaignIds: ["9"] }));
    expect(w.where).toBe("stat_date BETWEEN $1::date AND $2::date AND customer_id = $3 AND campaign_id = ANY($4::text[])");
    expect(w.params).toEqual(["2026-12-01", "2026-12-07", "1234567890", ["9"]]);
  });
});

describe("readGoogleAdsDetail", () => {
  const COLUMNS = [
    { name: "stat_date", data_type: "date" }, { name: "customer_id", data_type: "text" },
    { name: "campaign_id", data_type: "text" }, { name: "clicks", data_type: "bigint" },
    { name: "synced_at", data_type: "timestamp with time zone" },
  ];
  /** 按 SQL 形状路由 mock：列目录 / 覆盖 / 计数 / 明细行 */
  function mockDb(opts: { coverage: { lo: string | null; hi: string | null }; total: number; rows?: unknown[] }) {
    prismaMock.$queryRawUnsafe.mockImplementation(async (sql: string) => {
      if (sql.includes("information_schema.columns")) return COLUMNS;
      if (sql.includes("MIN(stat_date)")) return [opts.coverage];
      if (sql.includes("COUNT(*)")) return [{ n: BigInt(opts.total) }];
      return opts.rows ?? [];
    });
  }
  const rowsSql = () => prismaMock.$queryRawUnsafe.mock.calls.map((c) => c[0] as string).find((s) => s.includes(" OFFSET "));

  beforeEach(() => { prismaMock.$queryRawUnsafe.mockReset(); });

  it("区间在覆盖内：complete，按主键排序分页并给出 nextOffset", async () => {
    mockDb({ coverage: { lo: "2026-10-01", hi: "2026-12-08" }, total: 5, rows: [{ stat_date: "2026-12-01" }, { stat_date: "2026-12-01" }] });
    const r = await readGoogleAdsDetail(scope({ limit: 2, offset: 2 }));
    expect(r).toMatchObject({ status: "complete", totalRows: 5, offset: 2, returnedRows: 2, nextOffset: 4, columns: ["stat_date", "customer_id", "campaign_id", "clicks"] });
    expect(rowsSql()).toContain(`ORDER BY ${GOOGLE_ADS_DETAIL_TABLES.keyword.pk.join(", ")}`);
    expect(rowsSql()).toContain("LIMIT 2 OFFSET 2");
    expect(rowsSql()).toContain("clicks::float8 AS clicks");
    expect(rowsSql()).not.toContain("synced_at");
  });

  it("最后一页 nextOffset 为 null；区间超出覆盖为 incomplete 并提示补同步", async () => {
    mockDb({ coverage: { lo: "2026-10-01", hi: "2026-12-05" }, total: 1, rows: [{ stat_date: "2026-12-01" }] });
    const r = await readGoogleAdsDetail(scope());
    expect(r.status).toBe("incomplete");
    expect(r.nextOffset).toBeNull();
    expect(r.notes.at(-1)).toContain("2026-10-01 ~ 2026-12-05");
  });

  it("区间内无行为 empty 且不查明细；指定账户从未同步时抛未开通", async () => {
    mockDb({ coverage: { lo: "2026-10-01", hi: "2026-12-08" }, total: 0 });
    expect((await readGoogleAdsDetail(scope({ table: "tcpa" }))).status).toBe("empty");
    expect(rowsSql()).toBeUndefined();

    prismaMock.$queryRawUnsafe.mockReset();
    mockDb({ coverage: { lo: null, hi: null }, total: 0 });
    await expect(readGoogleAdsDetail(scope({ table: "event", customerId: "1234567890" }))).rejects.toThrow("未开通");
  });
});
