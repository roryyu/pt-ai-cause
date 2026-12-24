import { beforeEach, describe, expect, it, vi } from "vitest";

// 隔离 DB 与环境变量依赖（与 operators.test.ts 同模式）
const envMock = vi.hoisted(() => ({
  DATABASE_URL: "postgresql://localhost:5432/test?schema=cause",
  ADJUST_RS_API_BASE_URL: "https://automate.adjust.com/reports-service",
  ADJUST_QUERY_CACHE_ENABLED: false,
  ADJUST_API_TOKEN: undefined as string | undefined,
}));
const prismaMock = vi.hoisted(() => ({ $queryRawUnsafe: vi.fn(), $executeRawUnsafe: vi.fn(), $transaction: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: envMock }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import {
  ADJUST_METRIC_COLUMNS,
  ADJUST_DIMENSION_COLUMNS,
  DEFAULT_UTC_OFFSET,
  buildAppReportParams,
  buildSyncReportParams,
  buildDayChunks,
  buildDateRangeChunks,
  mergeDayChunks,
  parseEventIds,
  runAdjustSync,
  toProjectRows,
  AdjustSyncConfigError,
} from "@/lib/server/integrations/adjust-sync";
import { ADJUST_ACCOUNTS, ADJUST_PROJECTS, projectOfApp } from "@/lib/server/integrations/adjust-projects";

const [PLAYMATE, PREMIER, PHILWEB] = ADJUST_ACCOUNTS as [typeof ADJUST_ACCOUNTS[0], typeof ADJUST_ACCOUNTS[0], typeof ADJUST_ACCOUNTS[0]];

beforeEach(() => {
  prismaMock.$queryRawUnsafe.mockReset();
  prismaMock.$executeRawUnsafe.mockReset();
  prismaMock.$transaction.mockReset();
  prismaMock.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prismaMock));
});

// ─── 同步门控：与 google-ads-sync 同口径，不受 ADJUST_QUERY_CACHE_ENABLED 限制 ───

describe("runAdjustSync 同步门控（落地开关仅管查询链路）", () => {
  it("开关关闭（默认）不再跳过同步：缺 token 直接报 AdjustSyncConfigError", async () => {
    envMock.ADJUST_QUERY_CACHE_ENABLED = false;
    await expect(runAdjustSync({ days: 3 })).rejects.toThrow(AdjustSyncConfigError);
  });

  it("全量 network 同步：不读 decision.campaigns，也不附 campaign_network__in", async () => {
    expect(buildSyncReportParams("-1d:-1d", DEFAULT_UTC_OFFSET)["campaign_network__in"]).toBeUndefined();
    expect(Object.keys(buildSyncReportParams("-1d:-1d", DEFAULT_UTC_OFFSET))).not.toContain("campaign_network__in");
  });
});

// ─── parseEventIds：/events 终端响应解析（事件 slug 动态校验） ───────────────

describe("parseEventIds（事件 slug 动态校验）", () => {
  it("按实测结构（事件对象数组）提取事件 id 并去重", () => {
    const body = JSON.stringify([
      { id: "register", name: "Register", tokens: ["abc"] },
      { id: "firstdeposit", name: "FirstDeposit" },
      { id: "register" },
    ]);
    expect(parseEventIds(body)).toEqual(["register", "firstdeposit"]);
  });

  it("忽略无 id / 非字符串 id 的项；非 JSON 回退全文匹配", () => {
    expect(parseEventIds(JSON.stringify([{ name: "no-id" }, { id: 123 }]))).toEqual([]);
    expect(parseEventIds("events: register firstdeposit").sort()).toEqual(["events", "firstdeposit", "register"]);
  });
});

// ─── buildSyncReportParams：同步拉数参数组装（含时区口径） ─────────────────────

describe("buildSyncReportParams（同步请求参数）", () => {
  it("5 维粒度 + 19 指标 + 区间/时区/排序齐备，指标与落库列对齐", () => {
    const params = buildSyncReportParams("-3d:-3d", DEFAULT_UTC_OFFSET);
    expect(params["dimensions"]).toBe("day,network,country_code,os_name,campaign_network");
    expect(params["dimensions"]).toBe(ADJUST_DIMENSION_COLUMNS.join(","));
    // metrics 用上游 slug，当前本地列名与上游一致（含 reinstalls）
    const upstreamMetrics = params["metrics"]!.split(",");
    expect(upstreamMetrics).toHaveLength(ADJUST_METRIC_COLUMNS.length);
    expect(upstreamMetrics).toContain("reinstalls");
    expect(upstreamMetrics).toContain("installs");
    expect(params["date_period"]).toBe("-3d:-3d");
    expect(params["utc_offset"]).toBe("+08:00");
    expect(params["sort"]).toBe("-installs");
  });

  it("两张表都按首次归因取数，与 Adjust 管理端一致", () => {
    for (const account of ADJUST_ACCOUNTS) {
      expect(buildSyncReportParams("a:b", "+08:00", account)["attribution_source"]).toBe("first");
      expect(buildAppReportParams("a:b", "+08:00", account)["attribution_source"]).toBe("first");
    }
  });

  it("多项目账户加 app 维度；单项目账户不加", () => {
    const philweb = buildSyncReportParams("a:b", "+08:00", PHILWEB);
    expect(philweb["dimensions"]).toBe("day,network,country_code,os_name,campaign_network,app");
    expect(buildSyncReportParams("a:b", "+08:00", PREMIER)["dimensions"]).toBe(buildSyncReportParams("a:b", "+08:00", PLAYMATE)["dimensions"]);
  });

  it("指标集含真实花费口径 cost/adjust_cost（修成本盲区）与新增漏斗/下载/DAU/反欺诈指标", () => {
    const metrics = ADJUST_METRIC_COLUMNS as readonly string[];
    for (const m of [
      "cost", "adjust_cost", "network_cost", "base_sessions",
      "organic_installs", "non_organic_installs", "reattributions",
      "daus", "rejected_installs", "reinstalls",
    ]) {
      expect(metrics).toContain(m);
    }
    expect(metrics).toHaveLength(19);
  });

  it("自定义时区原样透传", () => {
    expect(buildSyncReportParams("yesterday", "-05:00")["utc_offset"]).toBe("-05:00");
  });
});

// ─── buildDayChunks：回补窗口按天分块（避免 5 维多日合并超时） ──────────────────

describe("buildDayChunks（按天分块）", () => {
  it("days=3 拆成 3 个单日窗口，旧→新排序", () => {
    expect(buildDayChunks(3)).toEqual(["-3d:-3d", "-2d:-2d", "-1d:-1d"]);
  });

  it("days=1 仅昨日单块；非法/小数向下取整且至少 1 块", () => {
    expect(buildDayChunks(1)).toEqual(["-1d:-1d"]);
    expect(buildDayChunks(0)).toEqual(["-1d:-1d"]);
    expect(buildDayChunks(2.9)).toEqual(["-2d:-2d", "-1d:-1d"]);
  });
});

// ─── buildDateRangeChunks：绝对日期区间按天分块（回补历史中段） ─────────────

describe("buildDateRangeChunks（绝对区间按天分块）", () => {
  it("[from,to] 含端点拆成单日窗口，旧→新排序", () => {
    expect(buildDateRangeChunks("2026-05-01", "2026-05-03")).toEqual([
      "2026-05-01:2026-05-01",
      "2026-05-02:2026-05-02",
      "2026-05-03:2026-05-03",
    ]);
  });

  it("单日区间 from==to 只 1 块；跨月正确进位", () => {
    expect(buildDateRangeChunks("2026-05-30", "2026-05-30")).toEqual(["2026-05-30:2026-05-30"]);
    expect(buildDateRangeChunks("2026-04-29", "2026-05-02")).toEqual([
      "2026-04-29:2026-04-29",
      "2026-04-30:2026-04-30",
      "2026-05-01:2026-05-01",
      "2026-05-02:2026-05-02",
    ]);
  });

  it("5/1~5/30 恰好 30 块（本次回补区间）；chunk 可直接喂给 buildSyncReportParams", () => {
    const chunks = buildDateRangeChunks("2026-05-01", "2026-05-30");
    expect(chunks).toHaveLength(30);
    expect(buildSyncReportParams(chunks[0] ?? "", DEFAULT_UTC_OFFSET)["date_period"]).toBe("2026-05-01:2026-05-01");
  });

  it("非法格式 / from 晚于 to 抛错", () => {
    expect(() => buildDateRangeChunks("2026/05/01", "2026-05-03")).toThrow(/YYYY-MM-DD/);
    expect(() => buildDateRangeChunks("2026-05-10", "2026-05-01")).toThrow(/晚于/);
  });
});

// ─── 应用包日表 data.adjust_daily_app_metrics ───

describe("应用包日表同步", () => {
  it("请求 day×app×network 三维四指标；单日分块合并为 30 天区间", () => {
    expect(buildAppReportParams("a:b", "+08:00")).toEqual({
      dimensions: "day,app,network", metrics: "installs,register_events,firstdeposit_events,firstbet_events", date_period: "a:b", utc_offset: "+08:00",
      attribution_source: "first",
    });
    expect(mergeDayChunks(buildDayChunks(3))).toEqual(["-3d:-1d"]);
    const merged = mergeDayChunks(buildDateRangeChunks("2026-11-01", "2026-12-22"));
    expect(merged).toEqual(["2026-11-01:2026-11-30", "2026-12-01:2026-12-22"]);
  });
});

// ─── 三个账户、六个项目 ───

describe("项目归属", () => {
  it("PlayMate、Premier Online 整个账户归一个项目；PhilWeb 按应用名前缀", () => {
    expect(projectOfApp(PLAYMATE, "Googleplay")).toBe("PT Gaming");
    expect(projectOfApp(PREMIER, "Googleplay")).toBe("Nustar");
    expect(["ok-official", "fbmplay", "fbmplayios(Unused)", "hannonline-官网", "NWR-iOS"].map((a) => projectOfApp(PHILWEB, a)))
      .toEqual(["Okada", "FBM", "FBM", "Hann", "NWR"]);
    expect(projectOfApp(PHILWEB, "new-app")).toBeNull();
    expect(ADJUST_ACCOUNTS.flatMap((a) => a.projects.map((p) => p.project))).toEqual([...ADJUST_PROJECTS]);
  });

  it("事件指标按账户取名：首充且投注在 PlayMate 与另两个账户的 id 不同，PhilWeb 另取 Hann 的中文事件", () => {
    const events = (a: typeof PLAYMATE) =>
      buildSyncReportParams("a:b", "+08:00", a)["metrics"]!.split(",").filter((m) => m.endsWith("_events"));
    expect(events(PLAYMATE)).toEqual(["register_events", "firstdeposit_events", "recalldeposit_events", "firstbet_events", "firstdepositbet_events"]);
    expect(events(PREMIER)).toEqual(["register_events", "firstdeposit_events", "recalldeposit_events", "firstbet_events", "firstdeposit bet_events"]);
    expect(events(PHILWEB)).toEqual([
      "register_events", "注册_events", "firstdeposit_events", "首充_events", "recalldeposit_events", "firstbet_events", "firstdeposit bet_events",
    ]);
  });

  it("toProjectRows：同项目不同应用合并；Hann 取中文事件；认不出的应用不落库", () => {
    const rec = (app: string, installs: number, extra: Record<string, unknown> = {}) =>
      ({ day: "2026-12-22", network: "Organic", country_code: "ph", os_name: "android", campaign_network: "", app, installs, ...extra });
    const { rows, unknownApps } = toProjectRows([
      rec("ok-oppo", 10, { register_events: 5, firstdeposit_events: 2, firstbet_events: 8, "firstdeposit bet_events": 2 }),
      rec("ok-vivo", 7, { register_events: 1, firstdeposit_events: 1, firstbet_events: 3, "firstdeposit bet_events": 1 }),
      rec("hannonline-ios", 4, { register_events: 99, "注册_events": 3, "首充_events": 2 }),
      rec("new-app", 100),
    ], PHILWEB);
    expect(unknownApps).toEqual(["new-app"]);
    // 列序：project、5 维、impressions、clicks、installs …（注册为第 16 列，首存第 17，首次投注第 19，首充且投注第 20）
    expect(rows.map((r) => [r[0], r[1], r[8], r[15], r[16], r[18], r[19]])).toEqual([
      ["Okada", "2026-12-22", 17, 6, 3, 11, 3],
      ["Hann", "2026-12-22", 4, 3, 2, 0, 0],
    ]);
  });
});

describe("runAdjustSync：逐账户取数、按项目×日替换", () => {
  const CSV: Record<string, string> = {
    "31801": "day,app,network,installs,register_events,firstdeposit_events,firstbet_events\n2026-12-22,IOS,Organic,10,5,3,4\n2026-12-22,,Organic,1,1,1,1\n",
    "36048": "day,app,network,installs,register_events,firstdeposit_events,firstbet_events\n2026-12-22,ios,Organic,20,6,4,8\n",
    "37300": "day,app,network,installs,register_events,firstdeposit_events,注册_events,首充_events\n2026-12-22,hannonline-ios,Organic,30,0,0,7,5\n2026-12-22,new-app,Organic,9,9,9,0,0\n",
  };
  const run = async (respond: (id: string) => Response) => {
    envMock.ADJUST_API_TOKEN = "t";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) =>
      respond((init!.headers as Record<string, string>)["X-Account-ID"]!));
    prismaMock.$executeRawUnsafe.mockResolvedValue(1);
    try {
      return await runAdjustSync({ days: 1, appOnly: true });
    } finally {
      fetchMock.mockRestore();
      envMock.ADJUST_API_TOKEN = undefined;
    }
  };
  const calls = (word: string) => prismaMock.$executeRawUnsafe.mock.calls.filter((c) => String(c[0]).trimStart().startsWith(word));

  it("appOnly：只写应用包日表；每个账户先删自己项目的当天数据再写入，认不出的应用告警", async () => {
    const res = await run((id) => new Response(CSV[id]));
    expect(res).toMatchObject({ ok: true, upserted: 0, appUpserted: 3, chunks: 3, failedDays: [] });
    expect(prismaMock.$executeRawUnsafe.mock.calls.every((c) => String(c[0]).includes("adjust_daily_app_metrics"))).toBe(true);
    expect(calls("DELETE").map((c) => c.slice(1))).toEqual(expect.arrayContaining([
      [["PT Gaming"], ["2026-12-22"]], [["Nustar"], ["2026-12-22"]], [["Okada", "FBM", "Hann", "NWR"], ["2026-12-22"]],
    ]));
    expect(calls("INSERT").map((c) => c.slice(1))).toEqual(expect.arrayContaining([
      ["PT Gaming", "2026-12-22", "IOS", "Organic", 10, 5, 3, 4],
      ["Nustar", "2026-12-22", "ios", "Organic", 20, 6, 4, 8],
      ["Hann", "2026-12-22", "hannonline-ios", "Organic", 30, 7, 5, 0],
    ]));
    expect(res.warnings).toEqual([expect.stringContaining("PhilWeb/new-app")]);
  });

  it("某个账户失败不影响其他账户，也不删除它的旧数据；无数据时同样不删", async () => {
    const res = await run((id) => id === "36048" ? new Response("no access", { status: 403 })
      : id === "37300" ? new Response(null, { status: 204 }) : new Response(CSV[id]));
    expect(res).toMatchObject({ ok: false, appUpserted: 1, failedDays: ["Premier Online -1d:-1d"] });
    expect(calls("DELETE").map((c) => c[1])).toEqual([["PT Gaming"]]);
  });
});
