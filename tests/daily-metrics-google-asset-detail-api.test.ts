/**
 * Google Ads 素材明细直查接口（内网无鉴权）单测：
 * 逐行不聚合（9 列主键含 source）、列规格复用 ASSET_COLUMNS（dim/text → camelCase 维度，
 * int/micros/num → 原列名 float8 原值）、行数上限 100000、to 缺省今天（UTC）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { $queryRawUnsafe: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
vi.mock("@/lib/env", () => ({
  env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" },
}));

import { POST } from "../app/api/v1/daily-metrics-google-asset-detail/route";
import { ASSET_COLUMNS } from "@/lib/server/integrations/google-ads-sync";

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const req = (body: unknown) =>
  new Request("http://cause.test/api/v1/daily-metrics-google-asset-detail", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const body = { campaigns: [{ name: "计划A", externalId: "23666557148" }], from: "2026-11-01", to: "2026-11-30" };
// 全维度 + 全数值列赋值的原始行（模拟 SQL 出口）
const rawRow = (overrides: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { statDate: "2026-11-20", campaignNetwork: "计划A" };
  for (const c of ASSET_COLUMNS) {
    if (c.col === "stat_date") continue;
    row[c.kind === "dim" || c.kind === "text" ? camel(c.col) : c.col] = c.kind === "dim" || c.kind === "text" ? "x" : 1.5;
  }
  return { ...row, ...overrides };
};

beforeEach(() => {
  mocks.prisma.$queryRawUnsafe.mockReset();
  mocks.prisma.$queryRawUnsafe.mockResolvedValue([rawRow()]);
});

describe("POST /api/v1/daily-metrics-google-asset-detail", () => {
  it("行契约：camelCase 维度（含 source/fieldType）+ 原列名数值原值；null 数值保留", async () => {
    mocks.prisma.$queryRawUnsafe.mockResolvedValue([
      rawRow({ source: "VIDEO", fieldType: "YOUTUBE_VIDEO" }),
      rawRow({ statDate: "2026-11-21", video_quartile_p100_rate: null }),
    ]);
    const res = await POST(req(body));
    expect(res.status).toBe(200);
    const json = await res.json();
    const row = json.data.rows[0];
    expect(row.statDate).toBe("2026-11-20");
    expect(row.campaignNetwork).toBe("计划A");
    expect(row.source).toBe("VIDEO");
    expect(row.fieldType).toBe("YOUTUBE_VIDEO");
    expect(row.video_quartile_p100_rate).toBe(1.5);
    expect(json.data.rows[1].video_quartile_p100_rate).toBeNull();
    expect(json.data.window).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("SQL：素材表不聚合，全列 float8 出口，LIMIT 100000，同窗口同匹配参数", async () => {
    await POST(req(body));
    expect(mocks.prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    const sql = call[0] as string;
    expect(sql).toContain("data.google_ads_daily_asset_metrics");
    expect(sql).not.toContain("GROUP BY");
    expect(sql).toContain("ORDER BY stat_date, campaign_id, source, ad_group_id, asset_group_id, ad_id, asset_id, customer_id");
    expect(sql).toContain("LIMIT 100000");
    for (const c of ASSET_COLUMNS) {
      if (c.col === "stat_date") continue;
      if (c.kind === "dim" || c.kind === "text") expect(sql).toContain(`${c.col} AS "${camel(c.col)}"`);
      else expect(sql).toContain(`${c.col}::float8 AS "${c.col}"`);
    }
    expect(call[1]).toEqual(["计划A"]);
    expect(call[2]).toBe("2026-11-01");
    expect(call[3]).toBe("2026-11-30");
    expect(call[4]).toEqual(["23666557148"]);
  });

  it("to 缺省为今天（UTC）；入参校验 400 不触库", async () => {
    const res = await POST(req({ campaigns: [{ externalId: "23666557148" }], from: "2026-11-01" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.window.to).toBe(new Date().toISOString().slice(0, 10));
    mocks.prisma.$queryRawUnsafe.mockClear();
    const bad = await POST(req({ ...body, from: "2026-12-01" }));
    expect(bad.status).toBe(400);
    expect(mocks.prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});