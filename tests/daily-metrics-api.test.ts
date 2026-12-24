/**
 * Google Ads 日指标直查接口（内网无鉴权）单测：
 * 入参校验 400、行契约映射（conversions→installs 四舍五入、注册恒 null）、
 * adjust 聚合相加拼接（installs/首存/复存 null 安全）、
 * SQL 参数（name/externalId 双匹配 + 窗口）、无 Authorization 也放行。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: { $queryRawUnsafe: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
// api-runtime 间接引入 env，隔离环境变量校验（与 datasources.test.ts 同款）
vi.mock("@/lib/env", () => ({
  env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" },
}));

import { POST } from "../app/api/v1/daily-metrics/route";

const req = (body: unknown) =>
  new Request("http://cause.test/api/v1/daily-metrics", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const body = { campaigns: [{ name: "计划A", externalId: "23666557148" }], from: "2026-11-01", to: "2026-11-30" };
const rawRow = (overrides: Record<string, unknown> = {}) => ({
  statDate: "2026-11-20", campaignNetwork: "计划A",
  cost: 100.5, impressions: 1000, clicks: 50, conversions: 20.4, ...overrides,
});
const eventRow = (overrides: Record<string, unknown> = {}) => ({
  statDate: "2026-11-20", campaignNetwork: "计划A", actionName: "Firstdeposit-s2s", allConversions: 7.25, ...overrides,
});
const adjustRow = (overrides: Record<string, unknown> = {}) => ({
  statDate: "2026-11-20", campaignNetwork: "计划A",
  installs: 5, firstDepositCnt: 3, recallDepositCnt: 2, ...overrides,
});
// 按 SQL 表名分流：google 日报表回 rawRow，事件表回 S2S 两动作，adjust 查询默认无数据
const mockQueries = (google: unknown[], adjust: unknown[], events: unknown[] = [eventRow(), eventRow({ actionName: "Register-s2s", allConversions: 52.5 })]) => {
  mocks.prisma.$queryRawUnsafe.mockImplementation((sql: string) =>
    Promise.resolve(
      sql.includes("data.google_ads_daily_event_metrics") ? events
        : sql.includes("data.adjust_daily_metrics") ? adjust : google,
    ),
  );
};

beforeEach(() => {
  mocks.prisma.$queryRawUnsafe.mockReset();
  mockQueries([rawRow()], []);
});

describe("POST /api/v1/daily-metrics", () => {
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

  it("行契约：conversions 四舍五入填 installs，注册恒 null；adjust 无数据时首存/复存 null；S2S 事件自事件表", async () => {
    mockQueries([rawRow(), rawRow({ statDate: "2026-11-21", conversions: null })], []);
    const res = await POST(req(body));
    const json = await res.json();
    expect(json.data.rows[0]).toEqual({
      statDate: "2026-11-20", campaignNetwork: "计划A",
      cost: 100.5, impressions: 1000, clicks: 50,
      installs: 20, registerCnt: null, firstDepositCnt: null, recallDepositCnt: null,
      "Firstdeposit-s2s": 7.25, "Register-s2s": 52.5,
    });
    expect(json.data.rows[1].installs).toBeNull();
    // 无事件行的日期补 0（与旧事件列 DEFAULT 0 行为一致）
    expect(json.data.rows[1]["Firstdeposit-s2s"]).toBe(0);
    expect(json.data.rows[1]["Register-s2s"]).toBe(0);
  });

  it("adjust 聚合相加拼接：installs 两侧求和、首存/复存填补；adjust 独有日不新增行", async () => {
    mockQueries(
      [rawRow(), rawRow({ statDate: "2026-11-21", conversions: null })],
      [adjustRow(), adjustRow({ statDate: "2026-11-21", installs: 0, firstDepositCnt: 0, recallDepositCnt: 0 }), adjustRow({ statDate: "2026-11-22" })],
    );
    const res = await POST(req(body));
    const json = await res.json();
    expect(json.data.rows).toHaveLength(2);
    expect(json.data.rows[0]).toMatchObject({ installs: 25, firstDepositCnt: 3, recallDepositCnt: 2, registerCnt: null });
    // google conversions 缺 + adjust 0 → 0（单侧缺按 0 计，两侧都缺才 null）
    expect(json.data.rows[1]).toMatchObject({ installs: 0, firstDepositCnt: 0, recallDepositCnt: 0 });
  });

  it("SQL：事件表按 action_name 取 all_conversions；adjust 查询仅按 name 匹配 + 同窗口；无 name 入参时跳过 adjust", async () => {
    await POST(req(body));
    const eventCall = mocks.prisma.$queryRawUnsafe.mock.calls[1]!;
    expect(eventCall[0] as string).toContain("data.google_ads_daily_event_metrics");
    expect(eventCall[0] as string).toContain("SUM(all_conversions)::float8");
    expect(eventCall[0] as string).toContain("action_name IN ('Firstdeposit-s2s', 'Register-s2s')");
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[2]!;
    expect(call[0] as string).toContain("data.adjust_daily_metrics");
    expect(call[1]).toEqual(["计划A"]);
    expect(call[2]).toBe("2026-11-01");
    expect(call[3]).toBe("2026-11-30");
    // 表内含六个项目，只取 PT Gaming
    expect(call[0] as string).toContain("AND project = $4");
    expect(call[4]).toBe("PT Gaming");
    mocks.prisma.$queryRawUnsafe.mockClear();
    await POST(req({ ...body, campaigns: [{ externalId: "23666557148" }] }));
    // 无 name 时仍查日报表 + 事件表，仅跳过 adjust
    expect(mocks.prisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    for (const c of mocks.prisma.$queryRawUnsafe.mock.calls) {
      expect(c[0] as string).not.toContain("data.adjust_daily_metrics");
    }
  });

  it("SQL：name/externalId 双匹配参数 + 窗口 + 聚合表名", async () => {
    await POST(req(body));
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    const sql = call[0] as string;
    expect(sql).toContain("data.google_ads_daily_metrics");
    expect(sql).toContain("GROUP BY 1, 2");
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