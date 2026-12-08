/**
 * Google Ads 搜索词明细直查接口（内网无鉴权）单测：
 * 逐行不聚合（9 维主键）、列规格复用 SEARCHKEY_COLUMNS（dim/text/criterion → camelCase 维度，int/micros/num → 原列名 float8 原值）、
 * 可选过滤（source / criterionIds / minClicks）、超限 truncated、to 缺省今天（UTC）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { $queryRawUnsafe: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
vi.mock("@/lib/env", () => ({
  env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" },
}));

import { POST } from "../app/api/v1/daily-metrics-google-searchkey-detail/route";
import { SEARCHKEY_COLUMNS } from "@/lib/server/integrations/google-ads-sync";

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const isDim = (kind: string) => kind === "dim" || kind === "text" || kind === "criterion";
const req = (body: unknown) =>
  new Request("http://cause.test/api/v1/daily-metrics-google-searchkey-detail", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const body = { campaigns: [{ name: "计划A", externalId: "23666557148" }], from: "2026-11-01", to: "2026-11-30" };
// 全维度 + 全数值列赋值的原始行（模拟 SQL 出口）
const rawRow = (overrides: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { statDate: "2026-11-20", campaignNetwork: "计划A" };
  for (const c of SEARCHKEY_COLUMNS) {
    if (c.col === "stat_date") continue;
    row[isDim(c.kind) ? camel(c.col) : c.col] = isDim(c.kind) ? "x" : 1.5;
  }
  return { ...row, ...overrides };
};

beforeEach(() => {
  mocks.prisma.$queryRawUnsafe.mockReset();
  mocks.prisma.$queryRawUnsafe.mockResolvedValue([rawRow()]);
});

describe("POST /api/v1/daily-metrics-google-searchkey-detail", () => {
  it("行契约：camelCase 维度（含 criterionId / searchTerm）+ 原列名数值原值；null 数值保留", async () => {
    mocks.prisma.$queryRawUnsafe.mockResolvedValue([
      rawRow({ criterionId: "4100146881", searchTerm: "bingo plus apk" }),
      rawRow({ statDate: "2026-11-21", ctr: null }),
    ]);
    const res = await POST(req(body));
    expect(res.status).toBe(200);
    const json = await res.json();
    const row = json.data.rows[0];
    expect(row.statDate).toBe("2026-11-20");
    expect(row.campaignNetwork).toBe("计划A");
    expect(row.criterionId).toBe("4100146881");
    expect(row.searchTerm).toBe("bingo plus apk");
    expect(row.keywordText).toBe("x");
    expect(row.searchTermMatchType).toBe("x");
    expect(row.cost).toBe(1.5);
    expect(json.data.rows[1].ctr).toBeNull();
    expect(json.data.truncated).toBe(false);
    expect(json.data.window).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("SQL：搜索词表不聚合，全列出口，可选过滤缺省为 NULL / 0", async () => {
    await POST(req(body));
    expect(mocks.prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    const sql = call[0] as string;
    expect(sql).toContain("data.google_ads_daily_searchkey_metrics");
    expect(sql).not.toContain("GROUP BY");
    expect(sql).toContain("ORDER BY stat_date, campaign_id, source, ad_group_id, criterion_id, search_term");
    expect(sql).toContain("LIMIT 100001");
    for (const c of SEARCHKEY_COLUMNS) {
      if (c.col === "stat_date") continue;
      if (isDim(c.kind)) expect(sql).toContain(`${c.col} AS "${camel(c.col)}"`);
      else expect(sql).toContain(`${c.col}::float8 AS "${c.col}"`);
    }
    expect(call.slice(1)).toEqual([["计划A"], "2026-11-01", "2026-11-30", ["23666557148"], null, null, 0]);
  });

  it("可选过滤透传：source / criterionIds / minClicks", async () => {
    await POST(req({ ...body, source: "KEYWORD", criterionIds: ["4100146881"], minClicks: 1 }));
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    expect(call.slice(5)).toEqual(["KEYWORD", ["4100146881"], 1]);
  });

  it("超过 100000 行：截断并标记 truncated", async () => {
    mocks.prisma.$queryRawUnsafe.mockResolvedValue(Array.from({ length: 100_001 }, () => rawRow()));
    const json = await (await POST(req(body))).json();
    expect(json.data.rows).toHaveLength(100_000);
    expect(json.data.truncated).toBe(true);
  });

  it("to 缺省为今天（UTC）；入参校验 400 不触库", async () => {
    const res = await POST(req({ campaigns: [{ externalId: "23666557148" }], from: "2026-11-01" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.window.to).toBe(new Date().toISOString().slice(0, 10));
    mocks.prisma.$queryRawUnsafe.mockClear();
    for (const bad of [
      { ...body, from: "2026-12-01" },
      { ...body, source: "SEARCH" },
      { ...body, criterionIds: ["abc"] },
      { ...body, minClicks: -1 },
    ]) {
      expect((await POST(req(bad))).status).toBe(400);
    }
    expect(mocks.prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});
