/**
 * 每日数据报告 Lark 投递单测：收件人解析、确定性 uuid、单份报告文字消息（标题 + 周期 + 综述）、
 * 发送流程（按订阅逐份「综述 + PDF」、文件只传一次、可重试错误复用 uuid、单人失败不影响他人、当日标记跳过、force 重发）。
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: { $queryRawUnsafe: vi.fn() }, Prisma: {} }));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" } }));

import { ApiError } from "@/lib/server/api-error";
import { assembleDailyReport } from "@/lib/server/reports/daily-report-core";
import {
  buildReportText,
  normalizeRecipient,
  parseRecipients,
  reportUuid,
  sendDailyReports,
  summaryLog,
  type LarkReportClient,
  type ReportWithPdf,
} from "@/lib/server/reports/daily-report-delivery";

const campaigns = [{ key: "A", name: "A", subtitle: "" }];
const googleReport = assembleDailyReport("2026-12-13", campaigns, [
  { statDate: "2026-11-20", key: "A", installs: 10, registers: 10, firstDeposits: 10, cost: 100 },
  { statDate: "2026-12-01", key: "A", installs: 12, registers: 15, firstDeposits: 20, cost: 150 },
]);
const adjustReport = assembleDailyReport("2026-12-13", campaigns, []);
const reports: ReportWithPdf[] = [
  { kind: "google", report: googleReport, html: "", fileName: "google-ads-daily-2026-12-13.pdf", pdf: new Uint8Array([1]), summary: { text: "G 综述正文。", source: "ai" } },
  { kind: "adjust", report: adjustReport, html: "", fileName: "adjust-daily-2026-12-13.pdf", pdf: new Uint8Array([2]), summary: { text: "A 综述正文。", source: "rule", reason: "模型调用超时（60s）" } },
];
const both = ["google", "adjust"] as const;

function fakeClient(overrides: Partial<LarkReportClient> = {}) {
  let n = 0;
  const client = {
    uploadFile: vi.fn<LarkReportClient["uploadFile"]>(async (f) => `key_${f.fileName}`),
    sendText: vi.fn<LarkReportClient["sendText"]>(async () => ({ messageId: `om_${++n}`, openId: "ou_x" })),
    sendFile: vi.fn<LarkReportClient["sendFile"]>(async () => ({ messageId: `om_${++n}`, openId: "ou_x" })),
  };
  // 覆盖项同样传入 vi.fn，保留 mock 类型
  return Object.assign(client, overrides) as typeof client;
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

  it("单份报告文字消息：标题、统计周期、范围与综述，结尾提示 PDF", () => {
    const g = buildReportText(reports[0]!);
    expect(g.split("\n")).toEqual([
      "【Google Ads 投放日报】数据截至 2026-12-13",
      "统计周期：2026-11-30 ~ 2026-12-13（近 14 天），对比 2026-11-16 ~ 2026-11-29；范围：1 个运行中 Campaign",
      "",
      "报告综述：",
      "G 综述正文。",
      "",
      "详见下方 PDF 报告。",
    ]);
    const a = buildReportText(reports[1]!);
    expect(a).toContain("【Adjust 投放日报】");
    expect(a).toContain("范围：1 个渠道（已排除 Google 渠道）");
    expect(a).toContain("报告综述：\nA 综述正文。");
    expect(a).not.toContain("G 综述");
    expect(summaryLog(reports[0]!)).toBe("Google Ads 综述：大模型生成");
    expect(summaryLog(reports[1]!)).toBe("Adjust 综述：规则兜底（模型调用超时（60s））");
  });
});

describe("发送流程", () => {
  const base = { endDate: "2026-12-13", reports, backoffMs: 0 };

  it("文件只上传一次；每人按报告逐份发送「综述 → PDF」；落标记后同日重跑跳过", async () => {
    const client = fakeClient();
    const targets = [{ email: "a@x.com", reports: [...both] }, { email: "b@x.com", reports: [...both] }];
    const res = await sendDailyReports({ ...base, targets, client, markerDir: dir });
    expect(res.map((r) => r.status)).toEqual(["sent", "sent"]);
    expect(res[0]!.messageIds).toHaveLength(4);
    expect(client.uploadFile).toHaveBeenCalledTimes(2);
    expect(client.sendText).toHaveBeenCalledTimes(4);
    expect(client.sendFile).toHaveBeenCalledTimes(4);
    // 顺序：Google 综述 → Google PDF → Adjust 综述 → Adjust PDF
    const texts = client.sendText.mock.calls.map((c, i) => ({ at: client.sendText.mock.invocationCallOrder[i]!, msg: `text:${c[0].text.split("\n")[0]}` }));
    const files = client.sendFile.mock.calls.map((c, i) => ({ at: client.sendFile.mock.invocationCallOrder[i]!, msg: `file:${c[0].fileKey}` }));
    const order = [...texts, ...files].sort((x, y) => x.at - y.at).slice(0, 4).map((x) => x.msg);
    expect(order).toEqual([
      "text:【Google Ads 投放日报】数据截至 2026-12-13",
      "file:key_google-ads-daily-2026-12-13.pdf",
      "text:【Adjust 投放日报】数据截至 2026-12-13",
      "file:key_adjust-daily-2026-12-13.pdf",
    ]);
    // 每条消息 uuid 不同（综述按报告区分）
    expect(new Set(client.sendText.mock.calls.slice(0, 2).map((c) => c[0].uuid)).size).toBe(2);
    expect(await readdir(join(dir, "2026-12-13"))).toHaveLength(2);

    const again = fakeClient();
    const res2 = await sendDailyReports({ ...base, targets: [...targets, { email: "c@x.com", reports: [...both] }], client: again, markerDir: dir });
    expect(res2.map((r) => r.status)).toEqual(["skipped", "skipped", "sent"]);
    expect(again.sendText).toHaveBeenCalledTimes(2);
  });

  it("按订阅发送：只订 Adjust 的人只收 Adjust，且只上传被订阅的文件；未订阅任何报告记为跳过", async () => {
    const client = fakeClient();
    const res = await sendDailyReports({
      ...base,
      targets: [{ email: "a@x.com", reports: ["adjust"] }, { email: "b@x.com", reports: [] }],
      client,
      markerDir: dir,
    });
    expect(res.map((r) => r.status)).toEqual(["sent", "skipped"]);
    expect(res.find((r) => r.email === "b@x.com")!.error).toBe("未订阅任何报告");
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    expect(client.uploadFile.mock.calls[0]![0].fileName).toBe("adjust-daily-2026-12-13.pdf");
    expect(client.sendFile).toHaveBeenCalledTimes(1);
    expect(client.sendText).toHaveBeenCalledTimes(1);
    expect(client.sendText.mock.calls[0]![0].text).toContain("【Adjust 投放日报】");
  });

  it("全部已发送时不上传文件", async () => {
    const first = fakeClient();
    await sendDailyReports({ ...base, targets: [{ email: "a@x.com", reports: [...both] }], client: first, markerDir: dir });
    const second = fakeClient();
    await sendDailyReports({ ...base, targets: [{ email: "a@x.com", reports: [...both] }], client: second, markerDir: dir });
    expect(second.uploadFile).not.toHaveBeenCalled();
  });

  it("可重试错误重试并复用同一 uuid；不可重试错误只影响该收件人且不落标记", async () => {
    const sendText = vi
      .fn<LarkReportClient["sendText"]>()
      .mockRejectedValueOnce(new ApiError(503, "LARK_NETWORK_ERROR", "超时", true))
      .mockResolvedValueOnce({ messageId: "om_a1", openId: "ou_a" })
      .mockResolvedValueOnce({ messageId: "om_a2", openId: "ou_a" })
      .mockRejectedValueOnce(new ApiError(400, "LARK_RECIPIENT_NOT_FOUND", "找不到", false));
    const client = fakeClient({ sendText });
    const targets = [{ email: "a@x.com", reports: [...both] }, { email: "b@x.com", reports: [...both] }];
    const res = await sendDailyReports({ ...base, targets, client, markerDir: dir });
    expect(res.map((r) => r.status)).toEqual(["sent", "failed"]);
    expect(res[1]!.error).toContain("LARK_RECIPIENT_NOT_FOUND");
    expect(sendText.mock.calls[0]![0].uuid).toBe(sendText.mock.calls[1]![0].uuid);
    expect(sendText).toHaveBeenCalledTimes(4);
    expect(await readdir(join(dir, "2026-12-13"))).toHaveLength(1);
  });

  it("force 忽略标记重发，且 uuid 加盐避免被 Lark 去重", async () => {
    const targets = [{ email: "a@x.com", reports: [...both] }];
    const first = fakeClient();
    await sendDailyReports({ ...base, targets, client: first, markerDir: dir });
    const forced = fakeClient();
    const res = await sendDailyReports({ ...base, targets, client: forced, markerDir: dir, force: true, now: () => new Date("2026-12-14T03:00:00Z") });
    expect(res[0]!.status).toBe("sent");
    expect(forced.sendText.mock.calls[0]![0].uuid).not.toBe(first.sendText.mock.calls[0]![0].uuid);
  });
});
