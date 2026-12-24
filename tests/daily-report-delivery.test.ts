/**
 * 每日投放日报 Lark 投递单测：收件人解析、确定性 uuid、文字消息、发送流程（综述 → 图 → PDF、文件只传一次、
 * 可重试错误复用 uuid、单人失败不影响他人、当日标记跳过、force 重发）、截图或上传失败降级、缺数据整体失败。
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: { $queryRawUnsafe: vi.fn() }, Prisma: {} }));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" } }));

import { prisma } from "@/lib/db";
import { ApiError } from "@/lib/server/api-error";
import { listDates } from "@/lib/server/reports/daily-report-core";
import {
  buildReportText,
  normalizeRecipient,
  parseRecipients,
  reportUuid,
  runDailyReportDelivery,
  runProjectDeliveries,
  type DailyReport,
  type LarkReportClient,
  type RunDeliveryOptions,
} from "@/lib/server/reports/daily-report-delivery";

const endDate = "2026-12-13";
const report: DailyReport = {
  project: "PT Gaming",
  endDate,
  summary: "昨日较前日：\nTotal：…",
  pdf: { fileName: "detail.pdf", data: new Uint8Array([1]) },
  image: { fileName: "overview.png", data: new Uint8Array([2]) },
};

function fakeClient(overrides: Partial<LarkReportClient> = {}) {
  let n = 0;
  const client = {
    uploadFile: vi.fn<LarkReportClient["uploadFile"]>(async (f) => `key_${f.fileName}`),
    sendText: vi.fn<LarkReportClient["sendText"]>(async () => ({ messageId: `om_${++n}`, openId: "ou_x" })),
    sendFile: vi.fn<LarkReportClient["sendFile"]>(async () => ({ messageId: `om_${++n}`, openId: "ou_x" })),
  };
  Object.assign(client, {
    uploadImage: vi.fn<LarkReportClient["uploadImage"]>(async (f) => `img_${f.fileName}`),
    sendImage: vi.fn<LarkReportClient["sendImage"]>(async () => ({ messageId: `om_${++n}`, openId: "ou_x" })),
  });
  // 覆盖项同样传入 vi.fn，保留 mock 类型
  return Object.assign(client, overrides) as typeof client & {
    uploadImage: ReturnType<typeof vi.fn<LarkReportClient["uploadImage"]>>;
    sendImage: ReturnType<typeof vi.fn<LarkReportClient["sendImage"]>>;
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cause-lark-report-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("基础函数", () => {
  it("收件人去重转小写，非法邮箱报错", () => {
    expect(parseRecipients(" CEO@corp.com, ceo@corp.com;cfo@corp.com\nops@corp.com ")).toEqual(["ceo@corp.com", "cfo@corp.com", "ops@corp.com"]);
    expect(parseRecipients(undefined)).toEqual([]);
    expect(() => parseRecipients("ceo@corp.com,not-an-email")).toThrow("not-an-email");
    expect(normalizeRecipient("  Boss@Corp.COM ")).toBe("boss@corp.com");
    expect(() => normalizeRecipient("boss")).toThrow(ApiError);
    // Lark 群 ID（oc_ 开头）原样保留（不转小写），可与邮箱混填
    expect(normalizeRecipient(" oc_4b1A7b75 ")).toBe("oc_4b1A7b75");
    expect(parseRecipients("oc_abc123, Boss@Corp.com")).toEqual(["oc_abc123", "boss@corp.com"]);
    expect(() => parseRecipients("oc_")).toThrow("邮箱或 Lark 群 ID");
  });

  it("uuid 确定性、36 位，输入不同则不同", () => {
    const a = reportUuid("x", "2026-12-13", "a@b.com", "text");
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(reportUuid("x", "2026-12-13", "a@b.com", "text")).toBe(a);
    expect(reportUuid("x", "2026-12-13", "a@b.com", "google")).not.toBe(a);
  });

  it("文字消息：标题、综述与结尾提示，有图时提示见图", () => {
    expect(buildReportText(report, true).split("\n")).toEqual([
      "【PT市场投放日报】2026年12月13日", "昨日较前日：", "Total：…", "", "渠道总体情况见下图，详细数据见 PDF。",
    ]);
    expect(buildReportText(report, false)).toContain("\n详细数据见下方 PDF。");
  });
});

describe("发送流程", () => {
  const build = vi.fn(async () => report);
  const run = (client: LarkReportClient, recipients: string[], extra: Partial<RunDeliveryOptions> = {}) =>
    runDailyReportDelivery({ endDate, project: "PT Gaming", recipients, client, markerDir: dir, backoffMs: 0, build, ...extra });
  beforeEach(() => { build.mockClear(); });

  it("每人依次收到综述 → 图 → PDF，文件与图只上传一次；同日重跑跳过已送达的人，全部送达时不再生成", async () => {
    const client = fakeClient();
    const res = await run(client, ["a@x.com", "b@x.com"]);
    expect(res.map((r) => [r.email, r.status, r.messageIds!.length])).toEqual([["a@x.com", "sent", 3], ["b@x.com", "sent", 3]]);
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    expect(client.uploadImage).toHaveBeenCalledTimes(1);
    const order = [client.sendText, client.sendImage, client.sendFile].map((f) => f.mock.invocationCallOrder[0]!);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(client.sendImage.mock.calls[0]![0].imageKey).toBe("img_overview.png");
    expect(client.sendFile.mock.calls[0]![0].fileKey).toBe("key_detail.pdf");
    const uuids = [client.sendText, client.sendImage, client.sendFile].flatMap((f) => (f.mock.calls as Array<[{ uuid: string }]>).map((c) => c[0].uuid));
    expect(new Set(uuids).size).toBe(6);

    const again = fakeClient();
    expect((await run(again, ["a@x.com", "c@x.com"])).map((r) => r.status)).toEqual(["skipped", "sent"]);
    expect(again.sendText).toHaveBeenCalledTimes(1);
    build.mockClear();
    expect((await run(again, ["a@x.com", "b@x.com"])).map((r) => r.status)).toEqual(["skipped", "skipped"]);
    expect(build).not.toHaveBeenCalled();
  });

  it("可重试错误重试并复用同一 uuid；不可重试错误只影响该收件人且不落标记", async () => {
    const sendText = vi
      .fn<LarkReportClient["sendText"]>()
      .mockRejectedValueOnce(new ApiError(503, "LARK_NETWORK_ERROR", "超时", true))
      .mockResolvedValueOnce({ messageId: "om_a1", openId: "ou_a" })
      .mockRejectedValueOnce(new ApiError(400, "LARK_RECIPIENT_NOT_FOUND", "找不到", false));
    const res = await run(fakeClient({ sendText }), ["a@x.com", "b@x.com"]);
    expect(res.map((r) => r.status)).toEqual(["sent", "failed"]);
    expect(res[1]!.error).toContain("LARK_RECIPIENT_NOT_FOUND");
    expect(sendText.mock.calls[0]![0].uuid).toBe(sendText.mock.calls[1]![0].uuid);
    expect(sendText).toHaveBeenCalledTimes(3);
    expect(await readdir(join(dir, endDate))).toHaveLength(1);
  });

  it("force 忽略标记重发，且 uuid 加盐避免被 Lark 去重", async () => {
    const first = fakeClient();
    await run(first, ["a@x.com"]);
    const forced = fakeClient();
    const res = await run(forced, ["a@x.com"], { force: true, now: () => new Date("2026-12-14T03:00:00Z") });
    expect(res[0]!.status).toBe("sent");
    expect(forced.sendText.mock.calls[0]![0].uuid).not.toBe(first.sendText.mock.calls[0]![0].uuid);
  });

  it("图上传失败：综述与 PDF 照常发送，文字不提图", async () => {
    const uploadImage = vi.fn<LarkReportClient["uploadImage"]>().mockRejectedValue(new ApiError(400, "LARK_REQUEST_FAILED", "缺权限", false));
    const client = fakeClient({ uploadImage });
    const logs: string[] = [];
    const res = await run(client, ["a@x.com"], { log: (m) => logs.push(m) });
    expect(res[0]!.status).toBe("sent");
    expect(client.sendImage).not.toHaveBeenCalled();
    expect(client.sendFile).toHaveBeenCalledTimes(1);
    expect(client.sendText.mock.calls[0]![0].text).toContain("详细数据见下方 PDF。");
    expect(logs.join("\n")).toContain("上传失败，本次不发送该图");
  });
});

describe("按项目发送", () => {
  const build = vi.fn<NonNullable<RunDeliveryOptions["build"]>>(async (_date, project) => project === "pt options"
    ? { project, endDate, text: "【2026年12月13日】\nOrganic Traffic" }
    : { ...report, project, pdf: { ...report.pdf, fileName: `${project}.pdf` } });
  const run = (client: LarkReportClient, recipients: Parameters<typeof runProjectDeliveries>[0]["recipients"], extra = {}) =>
    runProjectDeliveries({ endDate, recipients, client, markerDir: dir, backoffMs: 0, build, ...extra });
  beforeEach(() => { build.mockClear(); });

  it("每人只收到所选项目，按固定顺序；没人选的项目不生成", async () => {
    const client = fakeClient();
    const res = await run(client, [{ email: "a@x.com", projects: ["Nustar", "PT Gaming"] }, { email: "b@x.com", projects: ["Nustar"] }]);
    expect(build.mock.calls.map((c) => c[1])).toEqual(["PT Gaming", "Nustar"]);
    expect(client.sendText.mock.calls.map((c) => [c[0].email, c[0].text.split("】")[0]])).toEqual([
      ["a@x.com", "【PT市场投放日报"], ["a@x.com", "【Nustar市场投放日报"], ["b@x.com", "【Nustar市场投放日报"],
    ]);
    expect(res.map((r) => [r.status, r.projects.map((p) => p.project)])).toEqual([["sent", ["PT Gaming", "Nustar"]], ["sent", ["Nustar"]]]);
    const uuids = client.sendText.mock.calls.map((c) => c[0].uuid);
    expect(new Set(uuids).size).toBe(3);
  });

  it("一个项目失败不影响其他项目，汇总为失败并注明项目；重跑只补发失败的项目", async () => {
    build.mockImplementationOnce(async () => { throw new Error("缺数据"); });
    const who = [{ email: "a@x.com", projects: ["PT Gaming", "Okada"] as const }];
    const [first] = await run(fakeClient(), who);
    expect(first).toMatchObject({ status: "failed", error: "PT Gaming：日报生成失败：缺数据" });
    expect(first!.projects.map((p) => p.status)).toEqual(["failed", "sent"]);

    const again = fakeClient();
    const [second] = await run(again, who);
    expect(second!.projects.map((p) => p.status)).toEqual(["sent", "skipped"]);
    expect(second!.status).toBe("sent");
    expect(again.sendText).toHaveBeenCalledTimes(1);
  });

  it("pt options 只发一条文字，不上传图和 PDF；与 PT Gaming 分别记录，同日重跑跳过", async () => {
    const client = fakeClient();
    const who = [{ email: "a@x.com", projects: ["pt options"] as const }];
    expect((await run(client, who))[0]).toMatchObject({ status: "sent", projects: [{ project: "pt options", status: "sent", messageIds: ["om_1"] }] });
    expect(client.sendText.mock.calls.map((c) => c[0].text)).toEqual(["【2026年12月13日】\nOrganic Traffic"]);
    for (const f of [client.uploadFile, client.uploadImage, client.sendFile, client.sendImage]) expect(f).not.toHaveBeenCalled();

    const [again] = await run(client, [{ email: "a@x.com", projects: ["pt options", "PT Gaming"] }]);
    expect(again!.projects.map((p) => [p.project, p.status])).toEqual([["PT Gaming", "sent"], ["pt options", "skipped"]]);
  });

  it("PDF 上传失败只算该项目失败，继续下一个项目", async () => {
    const uploadFile = vi.fn<LarkReportClient["uploadFile"]>()
      .mockRejectedValueOnce(new ApiError(400, "LARK_FILE_SIZE", "太大", false)).mockResolvedValue("key");
    const [r] = await run(fakeClient({ uploadFile }), [{ email: "a@x.com", projects: ["PT Gaming", "NWR"] }]);
    expect(r!.projects.map((p) => [p.project, p.status])).toEqual([["PT Gaming", "failed"], ["NWR", "sent"]]);
  });
});

describe("取数到发送", () => {
  const D = "2026-12-22";
  const renderPdfs = async (htmls: string[]) => htmls.map(() => new Uint8Array([1]));
  const renderPng = vi.fn(async () => new Uint8Array([2]));
  const complete = vi.fn(async () => { throw new Error("模型不可用"); }); // 综述走规则版，不影响发送
  const dates = [...listDates({ from: "2026-11-01", to: "2026-11-22" }), ...listDates({ from: "2026-12-01", to: D })];
  const adjustRows = dates.map((statDate) => ({ statDate, network: "Organic", app: "PlayTime", installs: 1, registers: 1, firstDeposits: 1 }));
  const googleRows = dates.map((statDate) => ({ statDate, campaignName: "C1", installs: 0, registers: 1, firstDeposits: 1 }));
  const query = vi.mocked(prisma.$queryRawUnsafe);
  const run = (client: LarkReportClient) =>
    runDailyReportDelivery({ endDate: D, project: "PT Gaming", recipients: ["a@x.com"], client, markerDir: dir, backoffMs: 0, renderPdfs, renderPng, complete });
  beforeEach(() => { query.mockReset(); });

  it("两次查询即得综述、图与 PDF；截图失败时只少一张图", async () => {
    query.mockResolvedValueOnce(adjustRows).mockResolvedValueOnce(googleRows);
    renderPng.mockRejectedValueOnce(new Error("浏览器不可用"));
    const client = fakeClient();
    expect((await run(client))[0]!.status).toBe("sent");
    expect(query).toHaveBeenCalledTimes(2);
    expect(client.uploadFile.mock.calls[0]![0].fileName).toBe("PT-Gaming-channel-detail-2026-12-22.pdf");
    expect(client.uploadImage).not.toHaveBeenCalled();
    expect(client.sendText.mock.calls[0]![0].text).toContain("昨日首存 2");
  });

  it("缺数据：记为失败且不落标记，不发送任何消息；补数后重跑可送达", async () => {
    query.mockResolvedValueOnce(adjustRows.slice(0, -1)).mockResolvedValueOnce(googleRows);
    const client = fakeClient();
    const res = await run(client);
    expect(res[0]).toMatchObject({ status: "failed" });
    expect(res[0]!.error).toContain("日报生成失败：Adjust 应用包日表 缺 1 天数据");
    expect(client.sendText).not.toHaveBeenCalled();
    query.mockResolvedValueOnce(adjustRows).mockResolvedValueOnce(googleRows);
    expect((await run(client))[0]!.status).toBe("sent");
    expect(client.sendImage).toHaveBeenCalledTimes(1);
  });
});
