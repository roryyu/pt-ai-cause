/**
 * Google Ads 纯指标直查接口（内网无鉴权）单测：
 * 入参校验 400、37 指标全量返回（GOOGLE_ADS_METRICS 唯一来源）、
 * SQL 聚合方式与指标定义一致（sum→SUM / avg→AVG）、不查 Adjust、无 Authorization 也放行。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { $queryRawUnsafe: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
// api-runtime 间接引入 env，隔离环境变量校验（与 daily-metrics-api.test.ts 同款）
vi.mock("@/lib/env", () => ({
  env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" },
}));

import { POST } from "../app/api/v1/daily-metrics-google/route";
import { GOOGLE_ADS_METRICS } from "@/lib/server/integrations/google-ads-sync";

const req = (body: unknown) =>
  new Request("http://cause.test/api/v1/daily-metrics-google", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const body = { campaigns: [{ name: "计划A", externalId: "23666557148" }], from: "2026-11-01", to: "2026-11-30" };
// 全指标列赋值的原始行（模拟 SQL 出口）
const rawRow = (overrides: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = { statDate: "2026-11-20", campaignNetwork: "计划A" };
  for (const m of GOOGLE_ADS_METRICS) row[m.column] = 1.5;
  return { ...row, ...overrides };
};

beforeEach(() => {
  mocks.prisma.$queryRawUnsafe.mockReset();
  mocks.prisma.$queryRawUnsafe.mockResolvedValue([rawRow()]);
});

describe("POST /api/v1/daily-metrics-google", () => {
  it("内网无鉴权：不带 Authorization 也返回 200", async () => {
    const res = await POST(req(body));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.window).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("入参校验 400：空 campaigns / 缺 name+externalId / from>to / 非法日期 / 超 366 天", async () => {
    const cases = [
      { ...body, campaigns: [] },
      { ...body, campaigns: [{}] },
      { ...body, from: "2026-12-01" },
      { ...body, from: "2026/11/01" },
      { ...body, from: "2025-01-01", to: "2026-11-30" },
    ];
    for (const c of cases) {
      const res = await POST(req(c));
      expect(res.status).toBe(400);
    }
    expect(mocks.prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("行契约：statDate/campaignNetwork + 全部 37 个指标列；缺值补 null", async () => {
    mocks.prisma.$queryRawUnsafe.mockResolvedValue([rawRow(), rawRow({ statDate: "2026-11-21", ctr: null })]);
    const res = await POST(req(body));
    const json = await res.json();
    expect(GOOGLE_ADS_METRICS).toHaveLength(37);
    expect(Object.keys(json.data.rows[0])).toEqual(["statDate", "campaignNetwork", ...GOOGLE_ADS_METRICS.map((m) => m.column)]);
    expect(json.data.rows[0].firstdeposit_s2s).toBe(1.5);
    expect(json.data.rows[1].ctr).toBeNull();
    // 纯 Google：不出现 Adjust 拼接字段
    expect(json.data.rows[0]).not.toHaveProperty("installs");
    expect(json.data.rows[0]).not.toHaveProperty("firstDepositCnt");
  });

  it("SQL：单查询不碰 Adjust；37 指标聚合方式与定义一致（sum→SUM / avg→AVG）", async () => {
    await POST(req(body));
    expect(mocks.prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    const sql = call[0] as string;
    expect(sql).toContain("data.google_ads_daily_metrics");
    expect(sql).not.toContain("adjust_daily_metrics");
    expect(sql).toContain("GROUP BY 1, 2");
    for (const m of GOOGLE_ADS_METRICS) {
      expect(sql).toContain(`${m.agg === "sum" ? "SUM" : "AVG"}(${m.column})::float8 AS "${m.column}"`);
    }
    expect(call[1]).toEqual(["计划A"]);
    expect(call[2]).toBe("2026-11-01");
    expect(call[3]).toBe("2026-11-30");
    expect(call[4]).toEqual(["23666557148"]);
  });

  it("仅 externalId（无 name）也可查询：names 空数组不报错", async () => {
    const res = await POST(req({ ...body, campaigns: [{ externalId: "23666557148" }] }));
    expect(res.status).toBe(200);
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    expect(call[1]).toEqual([]);
    expect(call[4]).toEqual(["23666557148"]);
  });
});