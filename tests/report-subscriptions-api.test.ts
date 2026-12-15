/**
 * 报告订阅管理接口单测：列表（含 Lark 配置状态）、绑定（邮箱规范化 / 重复 409 / 至少一份报告）、
 * 修改（合并后至少一份报告、改邮箱查重）、解绑，以及「立即发送」（强制重发、按订阅生成、回写最近状态、未配置凭据 503）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    reportSubscription: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    },
    $queryRawUnsafe: vi.fn(),
  },
  env: {
    DATABASE_URL: "postgresql://localhost:5432/test?schema=cause",
    LARK_APP_ID: "cli_fixture" as string | undefined,
    LARK_APP_SECRET: "secret_fixture" as string | undefined,
    LARK_REPORT_ENABLED: false,
  },
  run: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/server/auth/session", () => ({
  requireBusinessSession: vi.fn().mockResolvedValue({ id: "user_test", name: "测试", email: "t@example.com", role: "admin" }),
}));
// 投递链路（PDF 生成 + Lark）另有单测，这里只验证接口编排
vi.mock("@/lib/server/reports/daily-report-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/reports/daily-report-delivery")>()),
  runDailyReportDelivery: mocks.run,
}));

import { GET, POST } from "@/app/api/v1/report-subscriptions/route";
import { DELETE, PATCH } from "@/app/api/v1/report-subscriptions/[id]/route";
import { POST as SEND } from "@/app/api/v1/report-subscriptions/send/route";

const req = (body?: unknown, method = "POST") =>
  new Request("http://cause.test/api/v1/report-subscriptions", {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const db = mocks.prisma.reportSubscription;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.env.LARK_APP_ID = "cli_fixture";
  mocks.env.LARK_APP_SECRET = "secret_fixture";
});

describe("列表与绑定", () => {
  it("列表附带 Lark 凭据与定时开关状态", async () => {
    db.findMany.mockResolvedValueOnce([{ id: "s1", email: "ceo@corp.com" }]);
    const json = await (await GET(req(undefined, "GET"))).json();
    expect(json.data).toEqual({ subscriptions: [{ id: "s1", email: "ceo@corp.com" }], larkConfigured: true, scheduleEnabled: false });
  });

  it("绑定：邮箱转小写入库，记录创建人", async () => {
    db.findUnique.mockResolvedValueOnce(null);
    db.create.mockImplementationOnce(async ({ data }) => data);
    const res = await POST(req({ email: " CEO@Corp.com ", name: "CEO", googleReport: true, adjustReport: false }));
    expect(res.status).toBe(201);
    const data = db.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ email: "ceo@corp.com", name: "CEO", googleReport: true, adjustReport: false, enabled: true, createdBy: "user_test" });
    expect(data.id).toMatch(/^report_sub_/);
  });

  it("绑定 Lark 群会话 ID：原样入库（不转小写）", async () => {
    db.findUnique.mockResolvedValueOnce(null);
    db.create.mockImplementationOnce(async ({ data }) => data);
    const res = await POST(req({ email: " oc_4b1A7b75bd1979292d679ff71bc30741 ", name: "投放群", googleReport: true, adjustReport: true }));
    expect(res.status).toBe(201);
    expect(db.create.mock.calls[0]![0].data).toMatchObject({ email: "oc_4b1A7b75bd1979292d679ff71bc30741", name: "投放群" });
  });

  it("重复邮箱 409；两份报告都不选 400；非法邮箱 400", async () => {
    db.findUnique.mockResolvedValueOnce({ id: "s1" });
    expect((await POST(req({ email: "ceo@corp.com" }))).status).toBe(409);
    expect((await POST(req({ email: "ceo@corp.com", googleReport: false, adjustReport: false }))).status).toBe(400);
    expect((await POST(req({ email: "not-email" }))).status).toBe(400);
    expect((await POST(req({ email: "oc_" }))).status).toBe(400);
    expect(db.create).not.toHaveBeenCalled();
  });
});

describe("修改与解绑", () => {
  it("取消唯一订阅的报告被拒绝", async () => {
    db.findUnique.mockResolvedValueOnce({ email: "a@x.com", googleReport: true, adjustReport: false });
    const res = await PATCH(req({ googleReport: false }, "PATCH"), params("s1"));
    expect(res.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("改邮箱时查重并规范化；正常修改落库", async () => {
    db.findUnique.mockResolvedValueOnce({ email: "a@x.com", googleReport: true, adjustReport: true }).mockResolvedValueOnce({ id: "s2" });
    expect((await PATCH(req({ email: "B@x.com" }, "PATCH"), params("s1"))).status).toBe(409);

    db.findUnique.mockResolvedValueOnce({ email: "a@x.com", googleReport: true, adjustReport: true });
    db.update.mockResolvedValueOnce({ id: "s1", enabled: false });
    const res = await PATCH(req({ enabled: false, adjustReport: false }, "PATCH"), params("s1"));
    expect(res.status).toBe(200);
    expect(db.update.mock.calls[0]![0]).toMatchObject({ where: { id: "s1" }, data: { enabled: false, adjustReport: false } });
  });

  it("不存在的订阅修改/解绑返回 404", async () => {
    db.findUnique.mockResolvedValueOnce(null);
    expect((await PATCH(req({ enabled: true }, "PATCH"), params("nope"))).status).toBe(404);
    db.deleteMany.mockResolvedValueOnce({ count: 0 });
    expect((await DELETE(req(undefined, "DELETE"), params("nope"))).status).toBe(404);
    db.deleteMany.mockResolvedValueOnce({ count: 1 });
    expect((await DELETE(req(undefined, "DELETE"), params("s1"))).status).toBe(200);
  });
});

describe("立即发送", () => {
  const subs = [
    { id: "s1", email: "ceo@corp.com", googleReport: true, adjustReport: true },
    { id: "s2", email: "cfo@corp.com", googleReport: false, adjustReport: true },
  ];

  it("指定订阅强制重发，按订阅组装目标并回写最近状态", async () => {
    db.findMany.mockResolvedValueOnce(subs);
    mocks.run.mockResolvedValueOnce([
      { email: "ceo@corp.com", status: "sent", reports: ["google", "adjust"], messageIds: ["om_1"] },
      { email: "cfo@corp.com", status: "failed", reports: ["adjust"], error: "LARK_RECIPIENT_NOT_FOUND: 找不到" },
    ]);
    const res = await SEND(req({ ids: ["s1", "s2"], date: "2026-12-13" }));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.endDate).toBe("2026-12-13");
    expect(json.data.results.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([["s1", "sent"], ["s2", "failed"]]);
    expect(db.findMany.mock.calls[0]![0].where).toEqual({ id: { in: ["s1", "s2"] } });
    const opts = mocks.run.mock.calls[0]![0];
    expect(opts).toMatchObject({ endDate: "2026-12-13", force: true });
    expect(opts.targets).toEqual([{ email: "ceo@corp.com", reports: ["google", "adjust"] }, { email: "cfo@corp.com", reports: ["adjust"] }]);
    expect(db.update).toHaveBeenCalledTimes(2);
    const updates = db.update.mock.calls.map((c) => c[0]);
    expect(updates[0]).toMatchObject({ where: { id: "s1" }, data: { lastStatus: "sent", lastError: null } });
    expect(updates[0].data.lastSentAt).toBeInstanceOf(Date);
    expect(updates[1]).toMatchObject({ where: { id: "s2" }, data: { lastStatus: "failed", lastError: "LARK_RECIPIENT_NOT_FOUND: 找不到" } });
    expect(updates[1].data.lastSentAt).toBeUndefined();
  });

  it("缺省 ids 发给全部启用的订阅；没有订阅时直接返回空", async () => {
    db.findMany.mockResolvedValueOnce([]);
    const json = await (await SEND(req({}))).json();
    expect(db.findMany.mock.calls[0]![0].where).toEqual({ enabled: true });
    expect(json.data.results).toEqual([]);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("指定的订阅不存在返回 404；未配置 Lark 凭据返回 503", async () => {
    db.findMany.mockResolvedValueOnce([subs[0]]);
    expect((await SEND(req({ ids: ["s1", "gone"] }))).status).toBe(404);

    mocks.env.LARK_APP_SECRET = undefined;
    db.findMany.mockResolvedValueOnce([subs[0]]);
    const res = await SEND(req({ ids: ["s1"] }));
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("LARK_NOT_CONFIGURED");
    expect(mocks.run).not.toHaveBeenCalled();
  });
});
