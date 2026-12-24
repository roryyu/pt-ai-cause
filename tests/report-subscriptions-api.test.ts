/**
 * 报告订阅管理接口单测：列表（含 Lark 配置状态）、绑定（邮箱规范化 / 重复 409）、
 * 修改（改邮箱查重）、解绑，以及「立即发送」（先受理后台发送、防重复、回写最近状态、未配置凭据 503）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    reportSubscription: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      updateManyAndReturn: vi.fn(),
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
  after: vi.fn<(task: () => Promise<void>) => void>(),
}));
// after 只在 Next 请求上下文中可用：测试里收集回调，手动执行
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: mocks.after }));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, Prisma: {} }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/server/auth/session", () => ({
  requireBusinessSession: vi.fn().mockResolvedValue({ id: "user_test", name: "测试", email: "t@example.com", role: "admin" }),
}));
// 投递链路（PDF 生成 + Lark）另有单测，这里只验证接口编排
vi.mock("@/lib/server/reports/daily-report-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/reports/daily-report-delivery")>()),
  runProjectDeliveries: mocks.run,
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
    expect(json.data).toEqual({ subscriptions: [{ id: "s1", email: "ceo@corp.com" }], projects: ["PT Gaming", "Nustar", "Okada", "FBM", "Hann", "NWR", "pt options"], larkConfigured: true, scheduleEnabled: false });
  });

  it("绑定：邮箱转小写入库，记录创建人", async () => {
    db.findUnique.mockResolvedValueOnce(null);
    db.create.mockImplementationOnce(async ({ data }) => data);
    const res = await POST(req({ email: " CEO@Corp.com ", name: "CEO" }));
    expect(res.status).toBe(201);
    const data = db.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ email: "ceo@corp.com", name: "CEO", projects: ["PT Gaming"], enabled: true, createdBy: "user_test" });
    expect(data.id).toMatch(/^report_sub_/);
  });

  it("绑定 Lark 群会话 ID：原样入库（不转小写）", async () => {
    db.findUnique.mockResolvedValueOnce(null);
    db.create.mockImplementationOnce(async ({ data }) => data);
    const res = await POST(req({ email: " oc_4b1A7b75bd1979292d679ff71bc30741 ", name: "投放群" }));
    expect(res.status).toBe(201);
    expect(db.create.mock.calls[0]![0].data).toMatchObject({ email: "oc_4b1A7b75bd1979292d679ff71bc30741", name: "投放群" });
  });

  it("选择项目：去重并按固定顺序保存；空列表或未知项目 400", async () => {
    db.findUnique.mockResolvedValueOnce(null);
    db.create.mockImplementationOnce(async ({ data }) => data);
    expect((await POST(req({ email: "a@corp.com", projects: ["pt options", "NWR", "PT Gaming", "NWR"] }))).status).toBe(201);
    expect(db.create.mock.calls[0]![0].data.projects).toEqual(["PT Gaming", "NWR", "pt options"]);
    expect((await POST(req({ email: "a@corp.com", projects: [] }))).status).toBe(400);
    expect((await POST(req({ email: "a@corp.com", projects: ["其他"] }))).status).toBe(400);

    db.findUnique.mockResolvedValueOnce({ email: "a@corp.com" });
    db.update.mockResolvedValueOnce({ id: "s1" });
    expect((await PATCH(req({ projects: ["Hann", "Okada"] }, "PATCH"), params("s1"))).status).toBe(200);
    expect(db.update.mock.calls[0]![0].data).toEqual({ projects: ["Okada", "Hann"] });
    expect((await PATCH(req({ projects: [] }, "PATCH"), params("s1"))).status).toBe(400);
  });

  it("重复邮箱 409；非法邮箱 400", async () => {
    db.findUnique.mockResolvedValueOnce({ id: "s1" });
    expect((await POST(req({ email: "ceo@corp.com" }))).status).toBe(409);
    expect((await POST(req({ email: "not-email" }))).status).toBe(400);
    expect((await POST(req({ email: "oc_" }))).status).toBe(400);
    expect(db.create).not.toHaveBeenCalled();
  });
});

describe("修改与解绑", () => {
  it("改邮箱时查重并规范化；正常修改落库", async () => {
    db.findUnique.mockResolvedValueOnce({ email: "a@x.com" }).mockResolvedValueOnce({ id: "s2" });
    expect((await PATCH(req({ email: "B@x.com" }, "PATCH"), params("s1"))).status).toBe(409);

    db.findUnique.mockResolvedValueOnce({ email: "a@x.com" });
    db.update.mockResolvedValueOnce({ id: "s1", enabled: false });
    const res = await PATCH(req({ enabled: false }, "PATCH"), params("s1"));
    expect(res.status).toBe(200);
    expect(db.update.mock.calls[0]![0]).toMatchObject({ where: { id: "s1" }, data: { enabled: false } });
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
    { id: "s1", email: "ceo@corp.com", projects: ["PT Gaming", "Nustar"] },
    { id: "s2", email: "cfo@corp.com", projects: ["Okada"] },
  ];

  it("受理后立即返回 202 并标记发送中，响应后才发送并回写结果", async () => {
    db.findMany.mockResolvedValueOnce(subs);
    db.updateManyAndReturn.mockResolvedValueOnce(subs);
    mocks.run.mockResolvedValueOnce([
      { email: "ceo@corp.com", status: "sent", projects: [{ project: "PT Gaming", status: "sent" }, { project: "Nustar", status: "sent" }] },
      { email: "cfo@corp.com", status: "failed", error: "Okada：LARK_RECIPIENT_NOT_FOUND: 找不到", projects: [{ project: "Okada", status: "failed" }] },
    ]);
    const res = await SEND(req({ ids: ["s1", "s2"], date: "2026-12-13" }));
    expect(res.status).toBe(202);
    expect((await res.json()).data).toEqual({ endDate: "2026-12-13", ids: ["s1", "s2"] });
    expect(db.findMany.mock.calls[0]![0].where).toEqual({ id: { in: ["s1", "s2"] } });
    expect(db.updateManyAndReturn.mock.calls[0]![0].data).toEqual({ lastStatus: "sending", lastError: null });
    expect(mocks.run).not.toHaveBeenCalled();

    await mocks.after.mock.calls[0]![0]();
    const opts = mocks.run.mock.calls[0]![0];
    expect(opts).toMatchObject({ endDate: "2026-12-13", force: true,
      recipients: [{ email: "ceo@corp.com", projects: ["PT Gaming", "Nustar"] }, { email: "cfo@corp.com", projects: ["Okada"] }] });
    const updates = db.update.mock.calls.map((c) => c[0]);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ where: { id: "s1" }, data: { lastStatus: "sent", lastError: null } });
    expect(updates[0].data.lastSentAt).toBeInstanceOf(Date);
    expect(updates[1]).toMatchObject({ where: { id: "s2" }, data: { lastStatus: "failed", lastError: "Okada：LARK_RECIPIENT_NOT_FOUND: 找不到" } });
    expect(updates[1].data.lastSentAt).toBeUndefined();
  });

  it("只发给受理成功的订阅；全部正在发送时 409 且不发送", async () => {
    db.findMany.mockResolvedValue(subs);
    db.updateManyAndReturn.mockResolvedValueOnce([subs[1]]).mockResolvedValueOnce([]);
    mocks.run.mockResolvedValueOnce([{ email: "cfo@corp.com", status: "sent", projects: [] }]);
    expect((await (await SEND(req({ ids: ["s1", "s2"] }))).json()).data.ids).toEqual(["s2"]);
    await mocks.after.mock.calls[0]![0]();
    expect(mocks.run.mock.calls[0]![0].recipients).toEqual([{ email: "cfo@corp.com", projects: ["Okada"] }]);

    const again = await SEND(req({ ids: ["s1", "s2"] }));
    expect(again.status).toBe(409);
    expect((await again.json()).error.code).toBe("REPORT_SENDING");
    expect(mocks.after).toHaveBeenCalledTimes(1);
    db.findMany.mockReset();
  });

  it("后台发送抛错时写回失败，不会一直停在发送中", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    db.findMany.mockResolvedValueOnce([subs[0]]);
    db.updateManyAndReturn.mockResolvedValueOnce([subs[0]]);
    mocks.run.mockRejectedValueOnce(new Error("上传失败"));
    await SEND(req({ ids: ["s1"] }));
    await mocks.after.mock.calls[0]![0]();
    expect(db.updateMany.mock.calls[0]![0]).toEqual({
      where: { id: { in: ["s1"] }, lastStatus: "sending" }, data: { lastStatus: "failed", lastError: "上传失败" },
    });
    quiet.mockRestore();
  });

  it("列表：超过 10 分钟仍为发送中的显示为失败，刚开始的保持发送中", async () => {
    const at = (min: number) => new Date(Date.now() - min * 60_000);
    db.findMany.mockResolvedValueOnce([
      { id: "s1", lastStatus: "sending", updatedAt: at(1) }, { id: "s2", lastStatus: "sending", updatedAt: at(11) },
    ]);
    const list = (await (await GET(req(undefined, "GET"))).json()).data.subscriptions;
    expect(list.map((x: { lastStatus: string }) => x.lastStatus)).toEqual(["sending", "failed"]);
    expect(list[1].lastError).toContain("发送中断");
  });

  it("缺省 ids 发给全部启用的订阅；没有订阅时直接返回空", async () => {
    db.findMany.mockResolvedValueOnce([]);
    const json = await (await SEND(req({}))).json();
    expect(db.findMany.mock.calls[0]![0].where).toEqual({ enabled: true });
    expect(json.data.ids).toEqual([]);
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
