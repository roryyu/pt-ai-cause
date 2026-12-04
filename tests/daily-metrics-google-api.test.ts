/**
 * Google Ads 纯指标直查接口（内网无鉴权）单测：
 * 入参校验 400、35 指标全量返回（GOOGLE_ADS_METRICS 唯一来源）+ 事件表拼接（key=action_name(action_aliasname)，值=all_conversions）、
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
const eventRow = (overrides: Record<string, unknown> = {}) => ({
  statDate: "2026-11-20", campaignNetwork: "计划A", actionName: "Firstdeposit-s2s", actionAliasname: "购买", allConversions: 3.25, ...overrides,
});
// 按 SQL 表名分流：日报表回 rawRow，事件表默认无数据
const mockQueries = (daily: unknown[], events: unknown[]) => {
  mocks.prisma.$queryRawUnsafe.mockImplementation((sql: string) =>
    Promise.resolve(sql.includes("data.google_ads_daily_event_metrics") ? events : daily),
  );
};

beforeEach(() => {
  mocks.prisma.$queryRawUnsafe.mockReset();
  mockQueries([rawRow()], []);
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

  it("行契约：statDate/campaignNetwork + 全部 35 个指标列；缺值补 null；事件按 action_name 拼接", async () => {
    mockQueries(
      [rawRow(), rawRow({ statDate: "2026-11-21", ctr: null })],
      [eventRow(), eventRow({ actionName: "Register-s2s", actionAliasname: "注册", allConversions: 52.5 }), eventRow({ actionName: "GP_Install", actionAliasname: "", allConversions: 7 }), eventRow({ statDate: "2026-11-22" })],
    );
    const res = await POST(req(body));
    const json = await res.json();
    expect(GOOGLE_ADS_METRICS).toHaveLength(35);
    expect(Object.keys(json.data.rows[0])).toEqual(["statDate", "campaignNetwork", ...GOOGLE_ADS_METRICS.map((m) => m.column), "Firstdeposit-s2s(购买)", "Register-s2s(注册)", "GP_Install"]);
    expect(json.data.rows[0]["Firstdeposit-s2s(购买)"]).toBe(3.25);
    expect(json.data.rows[0]["Register-s2s(注册)"]).toBe(52.5);
    // 别称为空时键退化为纯 action_name（不带空括号）
    expect(json.data.rows[0]["GP_Install"]).toBe(7);
    expect(json.data.rows[1].ctr).toBeNull();
    // 无事件的行不出现事件键；事件独有日不新增行
    expect(json.data.rows[1]).not.toHaveProperty("Firstdeposit-s2s(购买)");
    expect(json.data.rows).toHaveLength(2);
    // 旧事件列已删除；纯 Google：不出现 Adjust 拼接字段
    expect(json.data.rows[0]).not.toHaveProperty("firstdeposit_s2s");
    expect(json.data.rows[0]).not.toHaveProperty("register_s2s");
    expect(json.data.rows[0]).not.toHaveProperty("installs");
    expect(json.data.rows[0]).not.toHaveProperty("firstDepositCnt");
  });

  it("SQL：先日报表后事件表，不碰 Adjust；35 指标聚合方式与定义一致（sum→SUM / avg→AVG）", async () => {
    await POST(req(body));
    expect(mocks.prisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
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
    // 事件表查询：SUM(all_conversions) 按 action_name×action_aliasname 分组，同窗口同匹配参数
    const eventCall = mocks.prisma.$queryRawUnsafe.mock.calls[1]!;
    const eventSql = eventCall[0] as string;
    expect(eventSql).toContain("data.google_ads_daily_event_metrics");
    expect(eventSql).toContain("SUM(all_conversions)::float8");
    expect(eventSql).toContain('action_aliasname AS "actionAliasname"');
    expect(eventSql).toContain("GROUP BY 1, 2, 3, 4");
    expect(eventCall[1]).toEqual(["计划A"]);
    expect(eventCall[4]).toEqual(["23666557148"]);
  });

  it("仅 externalId（无 name）也可查询：names 空数组不报错", async () => {
    const res = await POST(req({ ...body, campaigns: [{ externalId: "23666557148" }] }));
    expect(res.status).toBe(200);
    const call = mocks.prisma.$queryRawUnsafe.mock.calls[0]!;
    expect(call[1]).toEqual([]);
    expect(call[4]).toEqual(["23666557148"]);
  });
});