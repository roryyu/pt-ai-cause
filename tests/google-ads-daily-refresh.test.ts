import { beforeEach, describe, expect, it, vi } from "vitest";

// 每日同步的日期范围：日报与事件表重拉前七天，其余表只拉昨日（DB 与 Google 接口均为模拟，不触网）
const state = vi.hoisted(() => ({
  requests: [] as Array<{ customerId: string; query: string }>,
  executed: [] as Array<{ sql: string; params: unknown[] }>,
  /** 返回空结果的日期 */
  emptyDates: new Set<string>(),
  /** 请求失败的日期 */
  failDates: new Set<string>(),
}));

const ACCOUNTS = ["1111111111", "2222222222"];

vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause", GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake.json" } }));
vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRawUnsafe: vi.fn(async (sql: string) =>
      sql.includes("cause.data_sources") ? [{ id: "data_source_x", config: { loginCustomerId: "9999999999" } }] : []),
    $executeRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => { state.executed.push({ sql, params }); return 1; }),
  },
}));
vi.mock("@/lib/server/integrations/google-ads-semantic", () => ({ mountGoogleAdsSemanticLayer: vi.fn(async () => undefined) }));
vi.mock("google-auth-library", () => ({
  GoogleAuth: class {
    async getClient() { return {}; }
    async request({ url, data }: { url: string; data: { query: string } }) {
      const customerId = /customers\/(\d+)\//.exec(url)?.[1] ?? "";
      const query = data.query;
      if (query.includes("customer_client")) {
        return { data: { results: ACCOUNTS.map((id) => ({ customerClient: { id, descriptiveName: `账户${id}`, manager: false, status: "ENABLED", currencyCode: "USD", timeZone: "Asia/Manila" } })) } };
      }
      state.requests.push({ customerId, query });
      const date = /segments\.date = '([\d-]+)'/.exec(query)?.[1] ?? "";
      if (state.failDates.has(date)) throw Object.assign(new Error("bad request"), { response: { status: 400, data: {} } });
      if (state.emptyDates.has(date) || !query.includes("FROM campaign WHERE")) return { data: { results: [] } };
      return { data: { results: [{
        customer: { id: customerId }, campaign: { id: "77", name: "C" }, metrics: {},
        segments: { date, conversionAction: `customers/${customerId}/conversionActions/88`, conversionActionName: "Register" },
      }] } };
    }
  },
}));

import { REFRESH_DAYS, REFRESH_TABLES, SYNC_TABLE_KEYS, buildSyncPasses, runGoogleAdsSync } from "@/lib/server/integrations/google-ads-sync";

const NOW = new Date("2026-12-26T02:00:00Z"); // 马尼拉 / 上海 12-26 10:00
const YESTERDAY = "2026-12-25";
const LAST_SEVEN = ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"];

/** 由 GAQL 判断请求属于哪张表 */
function tableOf(query: string): string {
  if (query.includes("change_event")) return "budget_change";
  if (query.includes("segments.conversion_action")) return "event";
  if (query.includes("average_target_cpa_micros > 0")) return "tcpa";
  if (query.includes("FROM keyword_view")) return "keyword";
  if (query.includes("search_term_view")) return "searchkey";
  if (/FROM (ad_group_ad_asset_view|asset_group_asset|video)/.test(query)) return "asset";
  if (query.includes("campaign_budget.id")) return "budget";
  return "daily";
}

/** 某账户实际请求过的日期：表 → 日期（按请求顺序去重） */
function requestedDates(customerId: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of state.requests.filter((x) => x.customerId === customerId)) {
    const date = /segments\.date = '([\d-]+)'/.exec(r.query)?.[1];
    if (!date) continue;
    const list = (out[tableOf(r.query)] ??= []);
    if (!list.includes(date)) list.push(date);
  }
  return out;
}

beforeEach(() => {
  state.requests.length = 0;
  state.executed.length = 0;
  state.emptyDates.clear();
  state.failDates.clear();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  return () => { vi.useRealTimers(); };
});

describe("buildSyncPasses（同步轮次）", () => {
  it("不带日期参数：全部表拉昨日，日报与事件表再拉更早六天，合计正好前七天且不重复", () => {
    const passes = buildSyncPasses({}, "Asia/Manila", NOW);
    expect(passes.map((p) => [...p.tables])).toEqual([[...SYNC_TABLE_KEYS], ["daily", "event"]]);
    expect(passes[0]!.dates).toEqual([YESTERDAY]);
    expect([...passes[1]!.dates, ...passes[0]!.dates]).toEqual(LAST_SEVEN);
    expect(REFRESH_DAYS).toBe(7);
    expect(REFRESH_TABLES).toEqual(["daily", "event"]);
  });

  it("指定 days 或 from/to：只有一轮，范围对所选表全部生效", () => {
    expect(buildSyncPasses({ days: 1 }, "Asia/Manila", NOW)).toEqual([{ tables: new Set(SYNC_TABLE_KEYS), dates: [YESTERDAY] }]);
    expect(buildSyncPasses({ from: "2026-12-01", to: "2026-12-02", tables: ["daily"] }, "Asia/Manila", NOW))
      .toEqual([{ tables: new Set(["daily"]), dates: ["2026-12-01", "2026-12-02"] }]);
  });

  it("限定了表：只重拉其中的日报 / 事件；不含这两张表时没有第二轮", () => {
    expect(buildSyncPasses({ tables: ["event", "keyword"] }, "Asia/Manila", NOW).map((p) => [...p.tables])).toEqual([["event", "keyword"], ["event"]]);
    expect(buildSyncPasses({ tables: ["keyword"] }, "Asia/Manila", NOW)).toHaveLength(1);
  });

  it("前七天按账户时区计算", () => {
    const late = new Date("2026-12-25T17:00:00Z"); // 上海 12-26 01:00，UTC 仍为 12-25
    expect(buildSyncPasses({}, "Asia/Shanghai", late)[0]!.dates).toEqual(["2026-12-25"]);
    expect(buildSyncPasses({}, "UTC", late)[1]!.dates[0]).toBe("2026-12-18");
  });
});

describe("runGoogleAdsSync 每日同步", () => {
  it("实际请求：每个账户的日报、事件表各拉前七天，其余表只拉昨日", async () => {
    const result = await runGoogleAdsSync({});
    for (const id of ACCOUNTS) {
      const dates = requestedDates(id);
      expect([...dates.daily!].sort()).toEqual(LAST_SEVEN);
      expect([...dates.event!].sort()).toEqual(LAST_SEVEN);
      for (const t of ["keyword", "asset", "searchkey", "tcpa", "budget"]) expect(dates[t], t).toEqual([YESTERDAY]);
      // 每张表每天只请求一次，不浪费配额
      expect(state.requests.filter((r) => r.customerId === id && tableOf(r.query) === "daily")).toHaveLength(7);
      expect(state.requests.filter((r) => r.customerId === id && tableOf(r.query) === "event")).toHaveLength(7);
      expect(state.requests.filter((r) => r.customerId === id && tableOf(r.query) === "budget_change")).toHaveLength(1);
    }
    expect(result).toMatchObject({ ok: true, datePeriod: "-1d:-1d", refreshPeriod: "-7d:-2d", chunks: 14, failedDays: [] });
    expect(result.accounts.map((a) => [a.customerId, a.upserted, a.eventUpserted])).toEqual(ACCOUNTS.map((id) => [id, 7, 7]));
  });

  it("先拉完所有账户的昨日，再重拉更早的日期", async () => {
    await runGoogleAdsSync({});
    const dates = state.requests.map((r) => /segments\.date = '([\d-]+)'/.exec(r.query)?.[1]).filter(Boolean);
    expect(dates.lastIndexOf(YESTERDAY)).toBeLessThan(dates.findIndex((d) => d !== YESTERDAY));
  });

  it("显式 days=1：只拉昨日，不重拉", async () => {
    const result = await runGoogleAdsSync({ days: 1 });
    expect(requestedDates(ACCOUNTS[0]!).daily).toEqual([YESTERDAY]);
    expect(result.refreshPeriod).toBeUndefined();
  });

  it("重拉后清掉上游已不返回的旧行：只限该账户该日，且只动日报与事件表", async () => {
    await runGoogleAdsSync({ accounts: [ACCOUNTS[0]!] });
    const deletes = state.executed.filter((e) => e.sql.trim().startsWith("DELETE"));
    expect(deletes).toHaveLength(14);
    expect(new Set(deletes.map((d) => /DELETE FROM (\S+)/.exec(d.sql)![1]))).toEqual(new Set(["data.google_ads_daily_metrics", "data.google_ads_daily_event_metrics"]));
    expect(deletes.every((d) => /stat_date = \$1::date AND customer_id = \$2 AND/.test(d.sql))).toBe(true);
    const at = (table: string) => deletes.find((d) => d.sql.includes(table) && d.params[0] === "2026-12-19")!.params;
    expect(at("google_ads_daily_metrics")).toEqual(["2026-12-19", ACCOUNTS[0], ["77"]]);
    expect(at("google_ads_daily_event_metrics")).toEqual(["2026-12-19", ACCOUNTS[0], ["77|88"]]);
  });

  it("上游返回空或请求失败的日期不清理旧行；失败日期单独列出，不影响其他日期", async () => {
    state.emptyDates.add("2026-12-20");
    state.failDates.add("2026-12-21");
    const result = await runGoogleAdsSync({ accounts: [ACCOUNTS[0]!] });
    const deleted = new Set(state.executed.filter((e) => e.sql.trim().startsWith("DELETE")).map((e) => e.params[0]));
    expect(deleted.has("2026-12-20")).toBe(false);
    expect(deleted.has("2026-12-21")).toBe(false);
    expect(deleted.has("2026-12-22")).toBe(true);
    expect(result.failedDays).toEqual([`${ACCOUNTS[0]}:2026-12-21`]);
    expect(result.accounts[0]!.failedDays).toEqual(["2026-12-21"]);
  });
});
