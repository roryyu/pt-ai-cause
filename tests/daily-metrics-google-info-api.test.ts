import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), request: vi.fn(), session: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRawUnsafe: mocks.query } }));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost/test?schema=cause" } }));
vi.mock("@/lib/server/auth/session", () => ({ requireBusinessSession: mocks.session }));
vi.mock("google-auth-library", () => ({ GoogleAuth: class {
  getClient = async () => ({});
  request = mocks.request;
} }));

import { POST } from "@/app/api/v1/daily-metrics-google-info/route";
import { conversionInfoWindow, googleAdsConversionMetrics, type ConversionInfoRow } from "@/lib/server/connectors/google-ads-conversion-info";

const cid = "9418580384";
const manager = "9876543210";
const campaignId = "23666557148";
const deposit = `customers/${cid}/conversionActions/7350359503`;
const register = `customers/${cid}/conversionActions/7336832633`;
const input = { campaign_id: campaignId, from: "2026-11-01", to: "2026-11-30" };
const req = (body: unknown) => new Request("http://cause.test/api/v1/daily-metrics-google-info", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
let rows: ConversionInfoRow[];
let sourceConfig: unknown;
let accounts: { customer_id: string }[];
function mockSdk({ data }: { data: { query: string } }) {
  const q = data.query;
  if (q.includes("FROM customer LIMIT")) return { data: { results: [{ customer: {
    id: cid, timeZone: "Asia/Manila", manager: false,
    conversionTrackingSetting: { googleAdsConversionCustomer: `customers/${cid}` },
  } }] } };
  if (q.includes("metrics.conversions")) return { data: { results: rows } };
  if (q.includes("FROM campaign WHERE")) return { data: { results: [{ campaign: { id: campaignId, name: "示例计划" } }] } };
  throw new Error(`未模拟的查询：${q}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-04T02:00:00Z"));
  sourceConfig = { protocol: "google_ads", customerId: cid, loginCustomerId: manager };
  accounts = [{ customer_id: cid }];
  rows = [
    { campaign: { id: campaignId }, segments: { conversionAction: deposit, conversionActionName: "Firstdeposit-s2s", conversionActionCategory: "PURCHASE" }, metrics: { conversions: 3.25 } },
    { campaign: { id: campaignId }, segments: { conversionAction: register, conversionActionName: "Register-s2s", conversionActionCategory: "SIGNUP" }, metrics: { conversions: 0 } },
  ];
  mocks.query.mockReset().mockImplementation(async (sql: string) => sql.includes("cause.data_sources") ? [{ config: sourceConfig }] : accounts);
  mocks.request.mockReset().mockImplementation(async (options) => mockSdk(options));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("禁止未模拟的网络请求")));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("POST /api/v1/daily-metrics-google-info", () => {
  it("免鉴权，响应只保留有贡献的指标名称及中文名称", async () => {
    const res = await POST(req(input));
    expect(res.status).toBe(200);
    expect(mocks.session).not.toHaveBeenCalled();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true, data: [{ metric: "Firstdeposit-s2s", category: "PURCHASE", metric_zh: "购买" }] });
    expect(mocks.request).toHaveBeenCalledTimes(3);
    expect(mocks.query.mock.calls[1]).toEqual([expect.stringContaining("campaign_id = $1"), campaignId]);
    const calls = mocks.request.mock.calls.map(([o]) => o);
    const report = calls.find((o) => o.data.query.includes("metrics.conversions"));
    expect(report.data.query).toContain(`campaign.id = ${campaignId}`);
    expect(report.data.query).toContain("BETWEEN '2026-11-01' AND '2026-11-30'");
    expect(report.data.query).not.toContain("conversion_action IN");
    expect(report.data).not.toHaveProperty("pageSize");
    expect(calls.every((o) => o.headers["login-customer-id"] === manager)).toBe(true);
  });

  it("只传 campaign_id（兼容安全整数）默认账户时区最近 30 个完整日", async () => {
    expect((await POST(req({ campaign_id: Number(campaignId) }))).status).toBe(200);
    const query = mocks.request.mock.calls.at(-1)![0].data.query;
    expect(query).toContain("BETWEEN '2026-11-04' AND '2026-12-03'");
    expect(query).toContain(`campaign.id = ${campaignId}`);
    expect(query).not.toContain("metrics.all_conversions");
  });

  it.each([
    {}, { campaign_id: "" }, { campaign_id: "1 OR 1=1" }, { campaign_id: -1 }, { campaign_id: 1.5 },
    { campaign_id: Number.MAX_SAFE_INTEGER + 1 }, { ...input, from: "2026-02-30" },
    { ...input, to: "2026-10-01" }, { ...input, from: "2024-01-01" },
    { campaign_id: campaignId, from: "2026-11-01" }, { campaign_id: campaignId, to: "2026-11-30" },
    { ...input, customer_id: manager }, { ...input, query: "SELECT *" },
  ])("非法入参不会访问数据库或上游：%j", async (body) => {
    expect((await POST(req(body))).status).toBe(400);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("多个实际贡献动作返回多条名称，不返回次数或说明", async () => {
    rows[1]!.metrics!.conversions = 1.5;
    const { data } = await (await POST(req(input))).json();
    expect(data).toEqual([
      { metric: "Register-s2s", category: "SIGNUP", metric_zh: "注册" },
      { metric: "Firstdeposit-s2s", category: "PURCHASE", metric_zh: "购买" },
    ]);
  });

  it("无数据返回空数组", async () => {
    rows = [];
    expect(await (await POST(req(input))).json()).toEqual({ ok: true, data: [] });
    expect(mocks.request).toHaveBeenCalledTimes(3);
  });

  it("跨账户动作保留实际名称，不把其他 PURCHASE 当成首充", async () => {
    rows = [{ ...rows[0], segments: { conversionAction: `customers/${manager}/conversionActions/99`, conversionActionName: "网站购买", conversionActionCategory: "PURCHASE" } }];
    expect(await (await POST(req(input))).json()).toEqual({ ok: true, data: [{ metric: "网站购买", category: "PURCHASE", metric_zh: "购买" }] });
    expect(mocks.request).toHaveBeenCalledTimes(3);
  });

  it("经理模式无法定位账户时返回 404，账户歧义返回 409", async () => {
    accounts = [];
    expect((await POST(req(input))).status).toBe(404);
    accounts = [{ customer_id: cid }, { customer_id: manager }];
    expect((await POST(req(input))).status).toBe(409);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("明确单账户配置可查询未同步计划，兼容 JSON 字符串配置", async () => {
    sourceConfig = JSON.stringify({ customerId: cid, protocol: "google_ads" });
    accounts = [];
    expect((await POST(req(input))).status).toBe(200);
  });

  it("缺失或非法配置返回 503，不发起 ADC 请求", async () => {
    for (const config of [null, {}, "not json", { customerId: "bad" }]) {
      sourceConfig = config;
      expect((await POST(req(input))).status).toBe(503);
    }
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("Google Ads 确认计划不存在返回 404", async () => {
    mocks.request.mockImplementation(async (o) => o.data.query.startsWith("SELECT campaign.id, campaign.name FROM") ? { data: { results: [] } } : mockSdk(o));
    const res = await POST(req(input));
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("CAMPAIGN_NOT_FOUND");
  });

  it("上游凭证错误脱敏为 503，不混同调用者未登录", async () => {
    mocks.request.mockRejectedValue(new Error("invalid_grant PRIVATE_SECRET"));
    const res = await POST(req(input));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("PRIVATE_SECRET");
  });

  it("上游分页未取全或返回范围外数据时不输出部分解释", async () => {
    mocks.request.mockImplementation(async (o) => o.data.query.includes("metrics.conversions")
      ? { data: { results: rows, nextPageToken: "next" } } : mockSdk(o));
    expect((await POST(req(input))).status).toBe(502);
    mocks.request.mockImplementation(async (o) => mockSdk(o));
    rows[0]!.campaign = { id: "999" };
    expect((await POST(req(input))).status).toBe(502);
  });
});

describe("转化解释边界", () => {
  it("默认窗口在账户时区计算而不是主机时区", () => {
    expect(conversionInfoWindow("America/Los_Angeles", new Date("2026-12-04T02:00:00Z")))
      .toEqual({ from: "2026-11-03", to: "2026-12-02" });
  });
  it("中文只取 API 类别，不受已知动作 ID 或名称影响", () => {
    rows[0]!.segments!.conversionActionCategory = "SIGNUP";
    expect(googleAdsConversionMetrics(rows)).toEqual([{ metric: "Firstdeposit-s2s", category: "SIGNUP", metric_zh: "注册" }]);
  });
  it("未知类别保留事件名，中文标记为未知", () => {
    rows[0]!.segments = { conversionAction: `customers/${cid}/conversionActions/123`, conversionActionName: "自定义事件", conversionActionCategory: "FUTURE_CATEGORY" };
    expect(googleAdsConversionMetrics(rows)).toEqual([{ metric: "自定义事件", category: "FUTURE_CATEGORY", metric_zh: "未知" }]);
  });
  it("无效数值和重复动作不得产生错误结果", () => {
    expect(() => googleAdsConversionMetrics([rows[0]!, rows[0]!])).toThrow("重复");
    rows[0]!.metrics!.conversions = "NaN";
    expect(() => googleAdsConversionMetrics(rows)).toThrow("无效");
  });
});
