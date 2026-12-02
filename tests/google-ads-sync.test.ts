import { describe, expect, it, vi } from "vitest";

// 隔离 DB 与环境变量依赖（与 adjust-sync.test.ts 同模式）
const prismaMock = vi.hoisted(() => ({
  $queryRawUnsafe: vi.fn(async () => [] as unknown[]),
  $executeRawUnsafe: vi.fn(async () => 0),
}));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" } }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import {
  GOOGLE_ADS_SYNC_FIELDS,
  GoogleAdsSyncConfigError,
  buildDailyQuery,
  buildEventQuery,
  buildSyncDates,
  dateInTimeZone,
  mergeEventCounts,
  rowToValues,
  runGoogleAdsSync,
  selectSyncAccounts,
} from "@/lib/server/integrations/google-ads-sync";

// ─── GAQL 字段集（经活体探针验证的 v26 可选字段） ─────────────────────────────

describe("GOOGLE_ADS_SYNC_FIELDS（v26 字段集）", () => {
  it("包含账户/Campaign 属性与核心指标，同源双列去重", () => {
    for (const f of [
      "segments.date", "customer.id", "customer.currency_code", "customer.time_zone",
      "campaign.id", "campaign.name", "campaign.status", "campaign.advertising_channel_type",
      "campaign_budget.amount_micros",
      "metrics.impressions", "metrics.clicks", "metrics.cost_micros", "metrics.ctr",
      "metrics.conversions", "metrics.all_conversions", "metrics.conversions_value",
      "metrics.video_trueview_views", "metrics.invalid_clicks", "metrics.search_impression_share",
    ]) {
      expect(GOOGLE_ADS_SYNC_FIELDS).toContain(f);
    }
    expect(new Set(GOOGLE_ADS_SYNC_FIELDS).size).toBe(GOOGLE_ADS_SYNC_FIELDS.length);
  });

  it("不含 v26 已不识别的旧字段（探针实测 UNRECOGNIZED_FIELD）", () => {
    for (const f of ["campaign.start_date", "campaign.end_date", "metrics.video_views", "metrics.video_engagements"]) {
      expect(GOOGLE_ADS_SYNC_FIELDS).not.toContain(f);
    }
    expect(GOOGLE_ADS_SYNC_FIELDS).toContain("campaign.start_date_time");
    expect(GOOGLE_ADS_SYNC_FIELDS).toContain("campaign.end_date_time");
  });
});

// ─── buildDailyQuery：单日 GAQL 组装 ─────────────────────────────────────────

describe("buildDailyQuery（单日 GAQL）", () => {
  it("FROM campaign + 单日过滤，无 LIMIT（靠 nextPageToken 翻页取全）", () => {
    const query = buildDailyQuery("2026-11-30");
    expect(query).toContain("FROM campaign WHERE segments.date = '2026-11-30'");
    expect(query).not.toContain("LIMIT");
    expect(query.startsWith("SELECT ")).toBe(true);
  });

  it("非法日期抛错（防 GAQL 注入）", () => {
    expect(() => buildDailyQuery("2026-11-30' OR '1'='1")).toThrow();
    expect(() => buildDailyQuery("20261130")).toThrow();
  });

  it("日报 SELECT 不含事件合成列（事件次数走独立分段查询）", () => {
    expect(GOOGLE_ADS_SYNC_FIELDS.some((f) => f.startsWith("eventMetrics."))).toBe(false);
    expect(buildDailyQuery("2026-11-30")).not.toContain("eventMetrics");
  });
});

// ─── buildEventQuery / mergeEventCounts：S2S 事件次数（all_conversions 口径） ──

describe("事件转化次数（Firstdeposit-s2s / Register-s2s）", () => {
  it("buildEventQuery：单日 + 两个转化动作资源名分段，取 all_conversions", () => {
    const query = buildEventQuery("2026-11-30", "9418580384");
    expect(query).toContain("FROM campaign WHERE segments.date = '2026-11-30'");
    expect(query).toContain("segments.conversion_action IN ('customers/9418580384/conversionActions/7350359503', 'customers/9418580384/conversionActions/7336832633')");
    expect(query).toContain("metrics.all_conversions");
    expect(query).not.toContain("metrics.conversions,");
    expect(() => buildEventQuery("2026-11-30' OR '1'='1", "9418580384")).toThrow();
    expect(() => buildEventQuery("2026-11-30", "94185'80384")).toThrow();
  });

  it("mergeEventCounts：按 Campaign 聚合并注入 eventMetrics，无事件 Campaign 补空对象", () => {
    const daily = [
      { campaign: { id: "111" }, segments: { date: "2026-11-30" } },
      { campaign: { id: "222" }, segments: { date: "2026-11-30" } },
    ];
    const events = [
      { campaign: { id: "111" }, segments: { conversionAction: "customers/9418580384/conversionActions/7350359503" }, metrics: { allConversions: 3.5 } },
      { campaign: { id: "111" }, segments: { conversionAction: "customers/9418580384/conversionActions/7336832633" }, metrics: { allConversions: 52.25 } },
      { campaign: { id: "111" }, segments: { conversionAction: "customers/9418580384/conversionActions/7336832633" }, metrics: { allConversions: 1 } },
    ];
    const merged = mergeEventCounts(daily, events, "2026-11-30", "9418580384");
    expect(merged).toHaveLength(2);
    expect(merged[0]!.eventMetrics).toEqual({ firstdepositS2s: 3.5, registerS2s: 53.25 });
    expect(merged[1]!.eventMetrics).toEqual({});
    // 落库值：末两列为事件次数，缺失补 0
    const values = rowToValues(merged[0]!);
    expect(values.slice(-2)).toEqual([3.5, 53.25]);
    expect(rowToValues(merged[1]!).slice(-2)).toEqual([0, 0]);
  });

  it("有事件但无日报行的 Campaign 补最小主键行（防丢次数）；未知动作忽略", () => {
    const events = [
      { campaign: { id: "333" }, segments: { conversionAction: "customers/9418580384/conversionActions/7350359503" }, metrics: { allConversions: 2 } },
      { campaign: { id: "444" }, segments: { conversionAction: "customers/9418580384/conversionActions/9999999999" }, metrics: { allConversions: 9 } },
    ];
    const merged = mergeEventCounts([], events, "2026-11-30", "9418580384");
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ segments: { date: "2026-11-30" }, customer: { id: "9418580384" }, campaign: { id: "333" } });
    expect(rowToValues(merged[0]!).slice(-2)).toEqual([2, 0]);
  });
});

// ─── buildSyncDates：账户时区「昨日」与回补窗口 ───────────────────────────────

describe("buildSyncDates（账户时区日期窗口）", () => {
  it("默认 days=1：账户时区的昨日（Asia/Shanghai 上午 → 前一天）", () => {
    const now = new Date("2026-12-01T02:00:00Z"); // 上海 12-01 10:00
    expect(buildSyncDates({}, "Asia/Shanghai", now)).toEqual(["2026-11-30"]);
  });

  it("时区跨界：UTC 仍是 12-01，上海已是 12-02 → 昨日为 12-01", () => {
    const now = new Date("2026-12-01T20:00:00Z"); // 上海 12-02 04:00
    expect(dateInTimeZone(now, "Asia/Shanghai")).toBe("2026-12-02");
    expect(buildSyncDates({}, "Asia/Shanghai", now)).toEqual(["2026-12-01"]);
    // 同一时刻按 UTC 账户算则昨日仍是 11-30
    expect(buildSyncDates({}, "UTC", now)).toEqual(["2026-11-30"]);
  });

  it("days=3 → 旧→新 3 天（-3d:-1d）", () => {
    const now = new Date("2026-12-01T02:00:00Z");
    expect(buildSyncDates({ days: 3 }, "Asia/Shanghai", now)).toEqual(["2026-11-28", "2026-11-29", "2026-11-30"]);
  });

  it("绝对区间优先于 days，含端点枚举", () => {
    expect(buildSyncDates({ days: 3, from: "2026-05-01", to: "2026-05-03" }, "Asia/Shanghai"))
      .toEqual(["2026-05-01", "2026-05-02", "2026-05-03"]);
  });

  it("非法区间抛错：缺 to / 起晚于止 / 超 400 天", () => {
    expect(() => buildSyncDates({ from: "2026-05-01" }, "UTC")).toThrow();
    expect(() => buildSyncDates({ from: "2026-05-03", to: "2026-05-01" }, "UTC")).toThrow();
    expect(() => buildSyncDates({ from: "2024-01-01", to: "2026-05-01" }, "UTC")).toThrow();
    expect(() => buildSyncDates({ days: 401 }, "UTC")).toThrow();
  });
});

// ─── rowToValues：GAQL 响应行 → 落库值（micros 换算 / 缺失补零） ──────────────

describe("rowToValues（落库转换）", () => {
  // 实测响应结构样例（2026-11-30 XC_iOS）
  const row = {
    customer: { id: "9418580384", descriptiveName: "playtime-brand-001", currencyCode: "USD", timeZone: "Asia/Shanghai" },
    campaign: { id: "22485333261", name: "XC_iOS", status: "ENABLED", advertisingChannelType: "MULTI_CHANNEL", advertisingChannelSubType: "APP_CAMPAIGN", biddingStrategyType: "TARGET_CPA", startDateTime: "2025-04-28 17:07:50" },
    campaignBudget: { amountMicros: "1000000000" },
    segments: { date: "2026-11-30" },
    metrics: { impressions: "40481", clicks: "4557", costMicros: "873136128", ctr: 0.11257132975964032, conversions: 184, allConversions: 310, averageCpc: 191603.275839368 },
  };

  it("主键/属性/计数/micros/比例各按口径转换，缺失指标补 0、缺失属性补空串", () => {
    const values = rowToValues(row);
    const byIndex = (i: number) => values[i];
    // 前 3 列为主键：stat_date / customer_id / campaign_id
    expect(values.slice(0, 3)).toEqual(["2026-11-30", "9418580384", "22485333261"]);
    expect(byIndex(3)).toBe("playtime-brand-001"); // customer_name
    expect(byIndex(11)).toBe("2025-04-28 17:07:50"); // campaign_start_date_time
    expect(byIndex(12)).toBe(""); // campaign_end_date_time 缺失 → 空串
    expect(byIndex(13)).toBe(1_000_000_000); // budget_amount_micros 原值
    expect(byIndex(14)).toBe(1000); // budget_amount ÷1e6
    expect(byIndex(15)).toBe(40481); // impressions 字符串 → 整数
    expect(byIndex(17)).toBe(873_136_128); // cost_micros 原值
    expect(byIndex(18)).toBeCloseTo(873.136128, 6); // cost ÷1e6
    expect(byIndex(19)).toBe(0.11257132975964032); // ctr 原样
    expect(byIndex(20)).toBeCloseTo(0.191603275839368, 9); // average_cpc micros → 单位
    expect(byIndex(25)).toBe(184); // conversions
    // 缺失的 search_impression_share（App Campaign 无搜索份额）→ 0
    expect(values.every((v) => v !== undefined && v !== null && !(typeof v === "number" && Number.isNaN(v)))).toBe(true);
  });

  it("空响应行不抛错（全默认值）", () => {
    const values = rowToValues({});
    expect(values[0]).toBe("");
    expect(values.slice(13).every((v) => v === 0)).toBe(true);
  });
});

// ─── selectSyncAccounts：经理账户下同步账户发现 ───────────────────────────

describe("selectSyncAccounts（客户账号筛选）", () => {
  it("保留启用非经理账号，排除经理/停用/非法 ID，去重按 ID 排序（实测两个客户账号结构）", () => {
    const rows = [
      { customerClient: { id: "9418580384", descriptiveName: "playtime-brand-001", manager: false, status: "ENABLED", level: "1", currencyCode: "USD", timeZone: "Asia/Shanghai" } },
      { customerClient: { id: "5815843411", descriptiveName: "playtime-Entertainment-001", manager: false, status: "ENABLED", level: "1", currencyCode: "USD", timeZone: "Asia/Manila" } },
      { customerClient: { id: "1111111111", manager: true, status: "ENABLED" } }, // 子经理账户不同步
      { customerClient: { id: "2222222222", manager: false, status: "CLOSED" } }, // 停用不同步
      { customerClient: { id: "abc", manager: false, status: "ENABLED" } }, // 非法 ID
      { customerClient: { id: "5815843411", descriptiveName: "重复项", manager: false, status: "ENABLED", timeZone: "Asia/Manila" } },
    ];
    const accounts = selectSyncAccounts(rows);
    expect(accounts.map((a) => a.id)).toEqual(["5815843411", "9418580384"]);
    expect(accounts[0]).toMatchObject({ name: "重复项", timeZone: "Asia/Manila" }); // 同 ID 后者覆盖
    expect(accounts[1]).toMatchObject({ name: "playtime-brand-001", currencyCode: "USD", timeZone: "Asia/Shanghai" });
  });

  it("status 缺省视为启用；时区缺省回退 UTC；空列表返回空", () => {
    const accounts = selectSyncAccounts([{ customerClient: { id: "1234567890", manager: false } }]);
    expect(accounts).toEqual([{ id: "1234567890", name: "", currencyCode: "", timeZone: "UTC" }]);
    expect(selectSyncAccounts([])).toEqual([]);
    expect(selectSyncAccounts([{}])).toEqual([]);
  });
});

// ─── runGoogleAdsSync：配置守卫（不触网） ─────────────────────────────────────

describe("runGoogleAdsSync 配置守卫", () => {
  it("数据源未注册：抛 GoogleAdsSyncConfigError，不请求上游", async () => {
    prismaMock.$queryRawUnsafe.mockResolvedValueOnce([]);
    await expect(runGoogleAdsSync({})).rejects.toThrow(GoogleAdsSyncConfigError);
  });

  it("数据源存在但 customerId/loginCustomerId 均缺：抛 GoogleAdsSyncConfigError", async () => {
    prismaMock.$queryRawUnsafe.mockResolvedValueOnce([{ id: "data_source_x", config: { protocol: "google_ads", authType: "adc" } }]);
    await expect(runGoogleAdsSync({})).rejects.toThrow(GoogleAdsSyncConfigError);
  });

  it("非法日期窗口在请求上游前抛错", async () => {
    await expect(runGoogleAdsSync({ from: "2026-05-01" })).rejects.toThrow();
  });
});