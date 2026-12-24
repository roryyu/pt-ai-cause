import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), request: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRawUnsafe: mocks.query } }));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost/test?schema=cause" } }));
vi.mock("google-auth-library", () => ({ GoogleAuth: class {
  getClient = async () => ({});
  request = mocks.request;
} }));

import { GET } from "@/app/api/v1/google-ads-accounts/route";
import { cacheDay, listGoogleAdsAccounts, parseManagerAccounts, resetGoogleAdsAccountsCache } from "@/lib/server/integrations/google-ads-accounts";

const client = (id: string, name: string, level: number, extra: Record<string, unknown> = {}) => ({
  customerClient: { id, descriptiveName: name, level: String(level), manager: level === 0, status: "ENABLED", currencyCode: "USD", timeZone: "Asia/Manila", ...extra },
});
const MANAGER_ROWS: Record<string, unknown[]> = {
  "3352470562": [
    client("3352470562", "Playtime MCC", 0),
    client("9418580384", "playtime-brand-001", 1),
    client("5815843411", "playtime-Entertainment-001", 1),
    client("1111111111", "已取消账户", 1, { status: "CANCELED" }),
    client("2222222222", "子经理", 1, { manager: true }),
  ],
  "8447782295": [client("8447782295", "PT Gaming MCC", 0), client("2496010497", "PT Gaming", 1)],
};

let config: unknown;
let failManager: string | undefined;
const req = (qs = "") => new Request(`http://cause.test/api/v1/google-ads-accounts${qs}`);

beforeEach(() => {
  resetGoogleAdsAccountsCache();
  mocks.query.mockReset().mockImplementation(async () => [{ config }]);
  config = { customerId: "9418580384", loginCustomerId: "3352470562", loginCustomerIds: ["3352470562", "8447782295"] };
  failManager = undefined;
  mocks.request.mockReset().mockImplementation(async ({ url, headers }: { url: string; headers: Record<string, string> }) => {
    const manager = headers["login-customer-id"];
    if (failManager && manager === failManager) throw Object.assign(new Error("denied"), { response: { status: 403, data: {} } });
    if (!manager && url.includes("/customers/8842728584/")) return { data: { results: [{ customer: { id: "8842728584", descriptiveName: "Hann Online", manager: false, status: "ENABLED" } }] } };
    if (!manager) return { data: { results: [{ customer: { id: "9418580384", descriptiveName: "playtime-brand-001" } }] } };
    expect(url).toContain(`/customers/${manager}/googleAds:search`);
    return { data: { results: MANAGER_ROWS[manager] ?? [] } };
  });
});

describe("GET /api/v1/google-ads-accounts", () => {
  it("返回各经理下启用的客户账号及经理名称，按 customerId 排序", async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: [
        { customerId: "2496010497", customerName: "PT Gaming", managerId: "8447782295", managerName: "PT Gaming MCC" },
        { customerId: "5815843411", customerName: "playtime-Entertainment-001", managerId: "3352470562", managerName: "Playtime MCC" },
        { customerId: "9418580384", customerName: "playtime-brand-001", managerId: "3352470562", managerName: "Playtime MCC" },
      ],
    });
  });

  it("当天内命中缓存不再请求上游；refresh=1 重新查询", async () => {
    await GET(req());
    const calls = mocks.request.mock.calls.length;
    await GET(req());
    expect(mocks.request.mock.calls.length).toBe(calls);
    await GET(req("?refresh=1"));
    expect(mocks.request.mock.calls.length).toBe(calls * 2);
  });

  it("跨天（UTC+8）后重新查询", async () => {
    await listGoogleAdsAccounts({ now: new Date("2026-12-16T15:59:00Z") });
    const calls = mocks.request.mock.calls.length;
    expect((await listGoogleAdsAccounts({ now: new Date("2026-12-16T15:59:59Z") })).fromCache).toBe(true);
    expect((await listGoogleAdsAccounts({ now: new Date("2026-12-16T16:00:00Z") })).fromCache).toBe(false);
    expect(mocks.request.mock.calls.length).toBe(calls * 2);
  });

  it("并发请求共用一次上游查询", async () => {
    await Promise.all([GET(req()), GET(req()), GET(req())]);
    expect(mocks.request).toHaveBeenCalledTimes(2);
  });

  it("任一经理查询失败返回 502 且不写缓存", async () => {
    failManager = "8447782295";
    const res = await GET(req());
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe("GOOGLE_ADS_QUERY_FAILED");
    failManager = undefined;
    const retry = await GET(req());
    expect(retry.status).toBe(200);
    expect((await retry.json()).data).toHaveLength(3);
  });

  it("未配置账户返回 503", async () => {
    config = {};
    const res = await GET(req());
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("GOOGLE_ADS_NOT_CONFIGURED");
  });

  it("单账户配置（无经理）返回该账户，经理字段为 null", async () => {
    config = { customerId: "9418580384" };
    const res = await GET(req());
    expect((await res.json()).data).toEqual([{ customerId: "9418580384", customerName: "playtime-brand-001", managerId: null, managerName: null }]);
  });
});

describe("直接授权的客户账号", () => {
  it("不带经理查询，与经理下的账号一并列出，经理字段为 null", async () => {
    config = { loginCustomerId: "8447782295", directCustomerIds: ["8842728584"] };
    expect((await (await GET(req())).json()).data).toEqual([
      { customerId: "2496010497", customerName: "PT Gaming", managerId: "8447782295", managerName: "PT Gaming MCC" },
      { customerId: "8842728584", customerName: "Hann Online", managerId: null, managerName: null },
    ]);
  });
});

describe("纯函数", () => {
  it("cacheDay 按 UTC+8 自然日切换", () => {
    expect(cacheDay(new Date("2026-12-16T15:59:59Z"))).toBe("2026-12-16");
    expect(cacheDay(new Date("2026-12-16T16:00:00Z"))).toBe("2026-12-17");
  });

  it("parseManagerAccounts 取 level 0 行为经理名称，剔除子经理与非启用账户", () => {
    const parsed = parseManagerAccounts(MANAGER_ROWS["3352470562"] as Array<Record<string, unknown>>, "3352470562");
    expect(parsed.managerName).toBe("Playtime MCC");
    expect(parsed.accounts.map((a) => a.id)).toEqual(["5815843411", "9418580384"]);
  });
});
