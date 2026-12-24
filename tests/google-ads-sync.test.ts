import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// 隔离 DB 与环境变量依赖（与 adjust-sync.test.ts 同模式）
const prismaMock = vi.hoisted(() => ({
  $queryRawUnsafe: vi.fn(async () => [] as unknown[]),
  $executeRawUnsafe: vi.fn(async () => 0),
}));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgresql://localhost:5432/test?schema=cause" } }));
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import {
  ASSET_COLUMNS,
  ASSET_SOURCES,
  ASSET_TABLE,
  GOOGLE_ADS_SYNC_FIELDS,
  KEYWORD_COLUMNS,
  KEYWORD_SYNC_FIELDS,
  KEYWORD_TABLE,
  SEARCHKEY_COLUMNS,
  SEARCHKEY_SOURCES,
  SEARCHKEY_TABLE,
  BUDGET_COLUMNS,
  BUDGET_SYNC_FIELDS,
  BUDGET_TABLE,
  budgetOnDate,
  budgetRowToValues,
  buildBudgetChangeQuery,
  buildBudgetQuery,
  parseBudgetChanges,
  TCPA_COLUMNS,
  TCPA_SYNC_FIELDS,
  TCPA_TABLE,
  buildTcpaQuery,
  tcpaRowToValues,
  assertUniqueKeys,
  buildSearchkeyQuery,
  searchkeyRowToValues,
  searchkeySyncFields,
  assetRowToValues,
  assetSyncFields,
  buildAssetQuery,
  buildCreateTableSql,
  buildKeywordQuery,
  keywordRowToValues,
  GoogleAdsSyncConfigError,
  buildDailyQuery,
  buildEventQuery,
  buildSyncDates,
  dateInTimeZone,
  fetchDirectAccount,
  eventRowToValues,
  rowToValues,
  runGoogleAdsSync,
  mergeManagerAccounts,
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

  it("日报 SELECT 不含事件字段（事件走独立分段查询落事件表）", () => {
    expect(GOOGLE_ADS_SYNC_FIELDS.some((f) => f.includes("conversion_action"))).toBe(false);
    expect(buildDailyQuery("2026-11-30")).not.toContain("conversion_action");
  });
});

// ─── buildEventQuery / eventRowToValues：全部转化动作落独立事件表 ─────────────

describe("事件转化（data.google_ads_daily_event_metrics）", () => {
  it("buildEventQuery：单日分段取全部动作（无 IN 过滤），conversions / all_conversions 双口径", () => {
    const query = buildEventQuery("2026-11-30");
    expect(query).toContain("FROM campaign WHERE segments.date = '2026-11-30'");
    expect(query).not.toContain(" IN (");
    for (const f of ["segments.conversion_action,", "segments.conversion_action_name", "segments.conversion_action_category", "metrics.conversions", "metrics.all_conversions"]) {
      expect(query).toContain(f);
    }
    expect(() => buildEventQuery("2026-11-30' OR '1'='1")).toThrow();
  });

  it("eventRowToValues：资源名末段解析 action，类别翻译 aliasname，双口径原样", () => {
    const row = {
      segments: { date: "2026-11-30", conversionAction: "customers/9418580384/conversionActions/7350359503", conversionActionName: "Firstdeposit-s2s", conversionActionCategory: "PURCHASE" },
      customer: { id: "9418580384" },
      campaign: { id: "111", name: "XC_iOS" },
      metrics: { conversions: 3.25, allConversions: 3.5 },
    };
    expect(eventRowToValues(row)).toEqual(["2026-11-30", "9418580384", "111", "7350359503", "XC_iOS", "Firstdeposit-s2s", "购买", 3.25, 3.5]);
  });

  it("未知类别 aliasname 回「未知」；缺失指标补 0、缺失属性补空串", () => {
    const row = {
      segments: { date: "2026-11-30", conversionAction: "customers/9418580384/conversionActions/9999999999", conversionActionCategory: "SOMETHING_NEW" },
      customer: { id: "9418580384" },
      campaign: { id: "222" },
    };
    expect(eventRowToValues(row)).toEqual(["2026-11-30", "9418580384", "222", "9999999999", "", "", "未知", 0, 0]);
  });

  it("主键维缺失（无日期/账户/计划/动作资源名）返回 null 剔除", () => {
    const base = {
      segments: { date: "2026-11-30", conversionAction: "customers/9418580384/conversionActions/7350359503" },
      customer: { id: "9418580384" },
      campaign: { id: "111" },
    };
    expect(eventRowToValues({ ...base, segments: { ...base.segments, date: undefined } })).toBeNull();
    expect(eventRowToValues({ ...base, customer: {} })).toBeNull();
    expect(eventRowToValues({ ...base, campaign: {} })).toBeNull();
    expect(eventRowToValues({ ...base, segments: { date: "2026-11-30", conversionAction: "" } })).toBeNull();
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

  it("多经理：账户记录所属经理；合并时同一客户只保留首个经理，结果按 ID 排序", () => {
    const old = selectSyncAccounts([
      { customerClient: { id: "9418580384", descriptiveName: "playtime-brand-001", manager: false, status: "ENABLED" } },
      { customerClient: { id: "5815843411", descriptiveName: "playtime-Entertainment-001", manager: false, status: "ENABLED" } },
    ], "3352470562");
    const next = selectSyncAccounts([
      { customerClient: { id: "2496010497", descriptiveName: "PT Gaming", manager: false, status: "ENABLED", timeZone: "Asia/Manila" } },
      { customerClient: { id: "5815843411", descriptiveName: "也挂在新经理下", manager: false, status: "ENABLED" } },
    ], "8447782295");
    expect(next[0]).toMatchObject({ id: "2496010497", loginCustomerId: "8447782295" });
    const merged = mergeManagerAccounts([old, next]);
    expect(merged.map((a) => [a.id, a.loginCustomerId])).toEqual([
      ["2496010497", "8447782295"],
      ["5815843411", "3352470562"],
      ["9418580384", "3352470562"],
    ]);
  });

  it("直接授权账号：不带经理读取；经理账户、停用、无返回时报错", async () => {
    const search = (customer?: Record<string, unknown>) => vi.fn(async () => (customer ? [{ customer }] : []));
    const ok = search({ id: "8842728584", descriptiveName: "Hann Online", manager: false, status: "ENABLED", currencyCode: "USD", timeZone: "Asia/Manila" });
    expect(await fetchDirectAccount("8842728584", ok)).toEqual({ id: "8842728584", name: "Hann Online", currencyCode: "USD", timeZone: "Asia/Manila" });
    expect(ok).toHaveBeenCalledWith("8842728584", undefined, expect.stringContaining("FROM customer"));
    await expect(fetchDirectAccount("1", search({ id: "1", manager: true }))).rejects.toThrow("经理账户");
    await expect(fetchDirectAccount("1", search({ id: "1", status: "CANCELED" }))).rejects.toThrow("CANCELED");
    await expect(fetchDirectAccount("1", search())).rejects.toThrow("未返回账户信息");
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
// ─── 关键词表 / 素材表（data.google_ads_daily_keyword_metrics / data.google_ads_daily_asset_metrics） ───

/** 从迁移文件解析某表的「列名 → 类型」（按出现顺序） */
function migrationColumns(table: string, migration = "20261205100000_google_ads_keyword_asset_metrics"): Array<[string, string]> {
  const sql = readFileSync(resolve(__dirname, `../prisma/migrations/${migration}/migration.sql`), "utf8");
  const [schema, name] = table.split(".");
  const start = sql.indexOf(`CREATE TABLE IF NOT EXISTS "${schema}"."${name}" (`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = sql.slice(start, sql.indexOf("\n);", start));
  return [...body.matchAll(/^\s+"([a-z0-9_]+)"\s+(.+?),?$/gm)].map((m) => [m[1] ?? "", (m[2] ?? "").replace(/\s+/g, " ").replace(/,$/, "")]);
}

describe("关键词/素材表列规格与迁移同构（防 ensureTable 与迁移漂移）", () => {
  it.each([
    [KEYWORD_TABLE, KEYWORD_COLUMNS],
    [ASSET_TABLE, ASSET_COLUMNS],
  ] as const)("%s：列名/顺序/类型与迁移逐列一致", (table, columns) => {
    const expected = [...columns.map((c) => [c.col, c.type] as [string, string]), ["synced_at", "TIMESTAMPTZ NOT NULL DEFAULT now()"] as [string, string]];
    expect(migrationColumns(table)).toEqual(expected);
  });

  it("buildCreateTableSql：主键为前 N 维（关键词 5 维 / 素材 9 维）", () => {
    expect(buildCreateTableSql(KEYWORD_TABLE, KEYWORD_COLUMNS, 5)).toContain("PRIMARY KEY (stat_date, customer_id, campaign_id, ad_group_id, criterion_id)");
    expect(buildCreateTableSql(ASSET_TABLE, ASSET_COLUMNS, 9))
      .toContain("PRIMARY KEY (stat_date, customer_id, campaign_id, source, ad_group_id, asset_group_id, ad_id, asset_id, field_type)");
  });
});

describe("关键词同步（keyword_view）", () => {
  it("buildKeywordQuery：单日 + 仅有展示行；不含 keyword_view 不支持的预算错失份额", () => {
    const q = buildKeywordQuery("2026-12-02");
    expect(q).toContain("FROM keyword_view WHERE segments.date = '2026-12-02' AND metrics.impressions > 0");
    expect(q).not.toContain("search_budget_lost_impression_share");
    expect(new Set(KEYWORD_SYNC_FIELDS).size).toBe(KEYWORD_SYNC_FIELDS.length);
    expect(() => buildKeywordQuery("2026-12-02' OR '1'='1")).toThrow();
  });

  it("keywordRowToValues：实测响应结构转换（micros/质量得分/枚举文本），主键缺失剔除", () => {
    const row = {
      customer: { id: "9418580384", currencyCode: "USD" },
      campaign: { id: "23666557148", name: "XC_Search_Competitor", advertisingChannelType: "SEARCH" },
      adGroup: { id: "195297283878", name: "PLUS", status: "ENABLED" },
      adGroupCriterion: { criterionId: "4100146881", status: "ENABLED", effectiveCpcBidMicros: "10000", keyword: { text: "bingo plus", matchType: "PHRASE" }, qualityInfo: { qualityScore: 6, creativeQualityScore: "BELOW_AVERAGE", postClickQualityScore: "AVERAGE", searchPredictedCtr: "ABOVE_AVERAGE" } },
      metrics: { impressions: "68", clicks: "4", costMicros: "3307095", averageCpc: 826773.75, historicalQualityScore: "6", searchImpressionShare: 0.0999 },
      segments: { date: "2026-12-02" },
    };
    const v = keywordRowToValues(row)!;
    const at = (col: string) => v[KEYWORD_COLUMNS.findIndex((c) => c.col === col)];
    expect(v.slice(0, 5)).toEqual(["2026-12-02", "9418580384", "23666557148", "195297283878", "4100146881"]);
    expect(at("keyword_text")).toBe("bingo plus");
    expect(at("match_type")).toBe("PHRASE");
    expect(at("quality_score")).toBe(6);
    expect(at("historical_quality_score")).toBe(6);
    expect(at("creative_quality_score")).toBe("BELOW_AVERAGE");
    expect(at("effective_cpc_bid")).toBeCloseTo(0.01, 9);
    expect(at("cost_micros")).toBe(3_307_095);
    expect(at("cost")).toBeCloseTo(3.307095, 9);
    expect(at("average_cpc")).toBeCloseTo(0.82677375, 9);
    expect(at("conversions")).toBe(0);
    expect(keywordRowToValues({ ...row, adGroupCriterion: {} })).toBeNull();
  });
});

describe("素材同步（ad_group_ad_asset_view / asset_group_asset / video）", () => {
  it("三来源各自的 FROM 与过滤；VIDEO 限定 Video 广告系列防与 AD_ASSET 重复", () => {
    expect(buildAssetQuery("AD_ASSET", "2026-12-02")).toContain("FROM ad_group_ad_asset_view WHERE segments.date = '2026-12-02' AND metrics.impressions > 0");
    expect(buildAssetQuery("ASSET_GROUP", "2026-12-02")).toContain("FROM asset_group_asset WHERE");
    expect(buildAssetQuery("VIDEO", "2026-12-02")).toMatch(/FROM video WHERE .* AND campaign\.advertising_channel_type = 'VIDEO'$/);
    expect(() => buildAssetQuery("AD_ASSET", "x")).toThrow();
  });

  it("字段集不含各资源不支持的字段（v26 探针实测）", () => {
    expect(assetSyncFields("ASSET_GROUP")).not.toContain("asset_group_asset.performance_label");
    expect(assetSyncFields("VIDEO")).not.toContain("metrics.interactions");
    expect(assetSyncFields("AD_ASSET")).not.toContain("ad_group_ad_asset_view.primary_status");
    for (const source of ASSET_SOURCES) {
      const fields = assetSyncFields(source);
      expect(fields.some((f) => f.startsWith("="))).toBe(false);
      expect(new Set(fields).size).toBe(fields.length);
      // 每个来源都不得引用别的资源专属字段
      const foreign = { AD_ASSET: ["asset_group", "video."], ASSET_GROUP: ["ad_group_ad", "ad_group.", "video."], VIDEO: ["asset.", "asset_group", "ad_group_ad_asset_view"] }[source];
      expect(fields.filter((f) => foreign.some((p) => f.startsWith(p)))).toEqual([]);
    }
  });

  const pick = (values: unknown[], col: string) => values[ASSET_COLUMNS.findIndex((c) => c.col === col)];

  it("AD_ASSET：App 视频素材（performance_label / YouTube 字段），PMax 专属列为默认值", () => {
    const row = {
      customer: { id: "9418580384", currencyCode: "USD" },
      campaign: { id: "22485333261", name: "XC_iOS", advertisingChannelType: "MULTI_CHANNEL" },
      adGroup: { id: "173965618210", name: "Ad group 1" },
      adGroupAd: { ad: { id: "749268162163", type: "APP_AD" } },
      asset: { id: "412655517539", type: "YOUTUBE_VIDEO", youtubeVideoAsset: { youtubeVideoId: "abc123", youtubeVideoTitle: "Hampasin ang Piñata" } },
      adGroupAdAssetView: { fieldType: "YOUTUBE_VIDEO", performanceLabel: "BEST", source: "ADVERTISER" },
      metrics: { impressions: "38103", clicks: "60", costMicros: "28307425", conversions: 18 },
      segments: { date: "2026-12-02" },
    };
    const v = assetRowToValues("AD_ASSET", row)!;
    expect(v.slice(0, 9)).toEqual(["2026-12-02", "9418580384", "22485333261", "AD_ASSET", "173965618210", "", "749268162163", "412655517539", "YOUTUBE_VIDEO"]);
    expect(pick(v, "performance_label")).toBe("BEST");
    expect(pick(v, "youtube_video_id")).toBe("abc123");
    expect(pick(v, "primary_status")).toBe("");
    expect(pick(v, "cost")).toBeCloseTo(28.307425, 9);
    expect(pick(v, "video_quartile_p100_rate")).toBe(0);
  });

  it("ASSET_GROUP：PMax 素材落 asset_group_id，广告组/广告为空串", () => {
    const row = {
      customer: { id: "9418580384" }, campaign: { id: "24456763176", advertisingChannelType: "PERFORMANCE_MAX" },
      assetGroup: { id: "6772793957", name: "Xmas-kv1" },
      asset: { id: "303936225604", type: "TEXT", textAsset: { text: "No.1 Legit Gaming in PH" } },
      assetGroupAsset: { fieldType: "HEADLINE", primaryStatus: "REMOVED", source: "ADVERTISER" },
      metrics: { impressions: "4810", interactions: "1487" }, segments: { date: "2026-12-02" },
    };
    const v = assetRowToValues("ASSET_GROUP", row)!;
    expect(v.slice(3, 9)).toEqual(["ASSET_GROUP", "", "6772793957", "", "303936225604", "HEADLINE"]);
    expect(pick(v, "asset_text")).toBe("No.1 Legit Gaming in PH");
    expect(pick(v, "primary_status")).toBe("REMOVED");
    expect(pick(v, "interactions")).toBe(1487);
  });

  it("VIDEO：asset_id 记 YouTube 视频 ID，field_type/asset_type 为常量 YOUTUBE_VIDEO，含完播率", () => {
    const row = {
      customer: { id: "9418580384" }, campaign: { id: "24191660310", advertisingChannelType: "VIDEO" },
      adGroup: { id: "196705564541" }, adGroupAd: { ad: { id: "832575570612", type: "VIDEO_RESPONSIVE_AD" } },
      video: { id: "VOm1VOhprc0", title: "Angpao", durationMillis: "34261" },
      metrics: { impressions: "397164", videoQuartileP100Rate: 0.0497, videoTrueviewViews: "4277" }, segments: { date: "2026-12-02" },
    };
    const v = assetRowToValues("VIDEO", row)!;
    expect(v.slice(3, 9)).toEqual(["VIDEO", "196705564541", "", "832575570612", "VOm1VOhprc0", "YOUTUBE_VIDEO"]);
    expect(pick(v, "asset_type")).toBe("YOUTUBE_VIDEO");
    expect(pick(v, "youtube_video_id")).toBe("VOm1VOhprc0");
    expect(pick(v, "video_duration_millis")).toBe(34261);
    expect(pick(v, "video_quartile_p100_rate")).toBe(0.0497);
    expect(assetRowToValues("VIDEO", { ...row, video: {} })).toBeNull();
  });
});

// ─── 搜索词表（data.google_ads_daily_searchkey_metrics） ──────────────────────

describe("搜索词同步（search_term_view / campaign_search_term_view）", () => {
  it("列规格与迁移 20261208100000 逐列一致；主键 9 维", () => {
    const expected = [...SEARCHKEY_COLUMNS.map((c) => [c.col, c.type] as [string, string]), ["synced_at", "TIMESTAMPTZ NOT NULL DEFAULT now()"] as [string, string]];
    expect(migrationColumns(SEARCHKEY_TABLE, "20261208100000_google_ads_searchkey_metrics")).toEqual(expected);
    expect(buildCreateTableSql(SEARCHKEY_TABLE, SEARCHKEY_COLUMNS, 9))
      .toContain("PRIMARY KEY (stat_date, customer_id, campaign_id, source, ad_group_id, criterion_id, search_term, search_term_match_type, search_term_match_source)");
  });

  it("两来源各自的 FROM；PMAX 限定 Performance Max 防与 KEYWORD 重复", () => {
    expect(buildSearchkeyQuery("KEYWORD", "2026-12-02")).toMatch(/FROM search_term_view WHERE segments\.date = '2026-12-02' AND metrics\.impressions > 0$/);
    expect(buildSearchkeyQuery("PMAX", "2026-12-02")).toMatch(/FROM campaign_search_term_view WHERE .* AND campaign\.advertising_channel_type = 'PERFORMANCE_MAX'$/);
    expect(() => buildSearchkeyQuery("KEYWORD", "2026-12-02' OR '1'='1")).toThrow();
    for (const source of SEARCHKEY_SOURCES) {
      const fields = searchkeySyncFields(source);
      expect(new Set(fields).size).toBe(fields.length);
      expect(fields.some((f) => f.startsWith("="))).toBe(false);
    }
    // PMax 资源无广告组/关键词字段
    expect(searchkeySyncFields("PMAX").filter((f) => f.startsWith("ad_group") || f.startsWith("segments.keyword") || f.startsWith("search_term_view"))).toEqual([]);
    expect(searchkeySyncFields("KEYWORD").filter((f) => f.startsWith("campaign_search_term_view"))).toEqual([]);
  });

  const pick = (values: unknown[], col: string) => values[SEARCHKEY_COLUMNS.findIndex((c) => c.col === col)];

  it("KEYWORD：criterion_id 从 ad_group_criterion 资源名解析，可与关键词表主键对齐", () => {
    const row = {
      customer: { id: "9418580384", currencyCode: "USD" },
      campaign: { id: "23666557148", name: "XC_Search_Competitor", advertisingChannelType: "SEARCH" },
      adGroup: { id: "195297283878", name: "PLUS" },
      searchTermView: { searchTerm: "bingo plus apk download", status: "NONE" },
      segments: {
        date: "2026-12-02", searchTermMatchType: "PHRASE", searchTermMatchSource: "ADVERTISER_PROVIDED_KEYWORD",
        keyword: { info: { text: "bingo plus", matchType: "PHRASE" }, adGroupCriterion: "customers/9418580384/adGroupCriteria/195297283878~4100146881" },
      },
      metrics: { impressions: "1", clicks: "1", costMicros: "866332", ctr: 1, averageCpc: 866332, interactions: "1", conversions: 0 },
    };
    const v = searchkeyRowToValues("KEYWORD", row)!;
    expect(v.slice(0, 9)).toEqual(["2026-12-02", "9418580384", "23666557148", "KEYWORD", "195297283878", "4100146881", "bingo plus apk download", "PHRASE", "ADVERTISER_PROVIDED_KEYWORD"]);
    expect(pick(v, "keyword_text")).toBe("bingo plus");
    expect(pick(v, "keyword_match_type")).toBe("PHRASE");
    expect(pick(v, "search_term_status")).toBe("NONE");
    expect(pick(v, "cost")).toBeCloseTo(0.866332, 9);
    expect(pick(v, "average_cpc")).toBeCloseTo(0.866332, 9);
    // 关键词资源名缺失/格式不符 → 无法关联关键词，剔除
    expect(searchkeyRowToValues("KEYWORD", { ...row, segments: { ...row.segments, keyword: { adGroupCriterion: "bad" } } })).toBeNull();
    expect(searchkeyRowToValues("KEYWORD", { ...row, searchTermView: { searchTerm: "" } })).toBeNull();
  });

  it("PMAX：无关键词，广告组/关键词列为空串", () => {
    const row = {
      customer: { id: "9418580384", currencyCode: "USD" },
      campaign: { id: "24456763176", name: "XC-PMAX-Xmas", advertisingChannelType: "PERFORMANCE_MAX" },
      campaignSearchTermView: { searchTerm: "777 casino" },
      segments: { date: "2026-12-02", searchTermMatchSource: "PERFORMANCE_MAX" },
      metrics: { impressions: "3", clicks: "1", costMicros: "450000", conversions: 2 },
    };
    const v = searchkeyRowToValues("PMAX", row)!;
    expect(v.slice(0, 9)).toEqual(["2026-12-02", "9418580384", "24456763176", "PMAX", "", "", "777 casino", "", "PERFORMANCE_MAX"]);
    expect(pick(v, "keyword_text")).toBe("");
    expect(pick(v, "conversions")).toBe(2);
  });

  it("assertUniqueKeys：批内主键重复抛错（防 ON CONFLICT 同批二次命中）", () => {
    expect(() => assertUniqueKeys([["a", 1, "x"], ["a", 2, "x"]], 2, "t")).not.toThrow();
    expect(() => assertUniqueKeys([["a", 1, "x"], ["a", 1, "y"]], 2, "t")).toThrow(/主键重复/);
  });
});

describe("Campaign tCPA 同步（metrics.average_target_cpa_micros）", () => {
  it("列规格与迁移 20261208110000 逐列一致；主键与日报表相同 3 维", () => {
    const expected = [...TCPA_COLUMNS.map((c) => [c.col, c.type] as [string, string]), ["synced_at", "TIMESTAMPTZ NOT NULL DEFAULT now()"] as [string, string]];
    expect(migrationColumns(TCPA_TABLE, "20261208110000_google_ads_campaign_tcpa_metrics")).toEqual(expected);
    expect(buildCreateTableSql(TCPA_TABLE, TCPA_COLUMNS, 3)).toContain("PRIMARY KEY (stat_date, customer_id, campaign_id)");
  });

  it("单日 GAQL：FROM campaign，只取当日有目标 CPA 的行；同源双列去重", () => {
    expect(buildTcpaQuery("2026-11-09")).toMatch(/FROM campaign WHERE segments\.date = '2026-11-09' AND metrics\.average_target_cpa_micros > 0$/);
    expect(() => buildTcpaQuery("2026-11-09' OR '1'='1")).toThrow();
    expect(new Set(TCPA_SYNC_FIELDS).size).toBe(TCPA_SYNC_FIELDS.length);
    expect(TCPA_SYNC_FIELDS).toContain("metrics.average_target_cpa_micros");
  });

  const pick = (values: unknown[], col: string) => values[TCPA_COLUMNS.findIndex((c) => c.col === col)];
  // 实测 11-09 XC_Search_Product：13:55 目标由 19 调至 19.5，当日加权平均 19.337337
  const row = {
    customer: { id: "9418580384", currencyCode: "USD" },
    campaign: { id: "23892143177", name: "XC_Search_Product", status: "PAUSED", advertisingChannelType: "SEARCH", biddingStrategyType: "MAXIMIZE_CONVERSIONS" },
    metrics: { averageTargetCpaMicros: "19337337", impressions: "24400", clicks: "2282", costMicros: "1361414954", conversions: 59.31926, conversionsValue: 0, allConversions: 369.432602, costPerConversion: 22950639.53933343 },
    segments: { date: "2026-11-09" },
  };

  it("行转换：目标 CPA 双列（micros 原值 + 币种单位），附实际 CPA", () => {
    const v = tcpaRowToValues(row)!;
    expect(v.slice(0, 3)).toEqual(["2026-11-09", "9418580384", "23892143177"]);
    expect(pick(v, "bidding_strategy_type")).toBe("MAXIMIZE_CONVERSIONS");
    expect(pick(v, "average_target_cpa_micros")).toBe(19337337);
    expect(pick(v, "average_target_cpa")).toBeCloseTo(19.337337, 9);
    expect(pick(v, "cost")).toBeCloseTo(1361.414954, 9);
    expect(pick(v, "cost_per_conversion")).toBeCloseTo(22.95063954, 6);
  });

  it("无目标 CPA（0/缺失）或主键缺失的行剔除", () => {
    expect(tcpaRowToValues({ ...row, metrics: { ...row.metrics, averageTargetCpaMicros: "0" } })).toBeNull();
    expect(tcpaRowToValues({ ...row, metrics: { impressions: "1" } })).toBeNull();
    expect(tcpaRowToValues({ ...row, campaign: { ...row.campaign, id: "" } })).toBeNull();
  });
});

describe("Campaign 预算同步（campaign_budget + change_event 还原）", () => {
  it("列规格与迁移 20261216100000 逐列一致；主键与日报表相同 3 维", () => {
    const expected = [...BUDGET_COLUMNS.map((c) => [c.col, c.type] as [string, string]), ["synced_at", "TIMESTAMPTZ NOT NULL DEFAULT now()"] as [string, string]];
    expect(migrationColumns(BUDGET_TABLE, "20261216100000_google_ads_campaign_budget_metrics")).toEqual(expected);
    expect(buildCreateTableSql(BUDGET_TABLE, BUDGET_COLUMNS, 3)).toContain("PRIMARY KEY (stat_date, customer_id, campaign_id)");
  });

  it("单日 GAQL：FROM campaign 按天分段；派生列不进字段集，同源双列去重", () => {
    expect(buildBudgetQuery("2026-12-14")).toMatch(/FROM campaign WHERE segments\.date = '2026-12-14'$/);
    expect(() => buildBudgetQuery("2026-12-14' OR '1'='1")).toThrow();
    expect(new Set(BUDGET_SYNC_FIELDS).size).toBe(BUDGET_SYNC_FIELDS.length);
    expect(BUDGET_SYNC_FIELDS).toContain("campaign_budget.amount_micros");
    expect(BUDGET_SYNC_FIELDS).not.toContain("");
  });

  it("变更记录 GAQL：限定 CAMPAIGN_BUDGET、两端日期、LIMIT 10000", () => {
    const q = buildBudgetChangeQuery("2026-11-17", "2026-12-16");
    expect(q).toContain("FROM change_event");
    expect(q).toContain("change_event.change_date_time >= '2026-11-17' AND change_event.change_date_time <= '2026-12-16 23:59:59'");
    expect(q).toContain("change_resource_type = 'CAMPAIGN_BUDGET'");
    expect(q).toMatch(/LIMIT 10000$/);
    expect(() => buildBudgetChangeQuery("x", "2026-12-16")).toThrow();
  });

  // 实测 XC-PMAX-Xmas（预算 16029112014）：12-04 新建 5000，12-05 改 7000，12-06 两次改为 5000→6000，12-15 改 4000
  const B = "customers/9418580384/campaignBudgets/16029112014";
  const ev = (at: string, oldM: string | undefined, newM: string) => ({
    changeEvent: {
      changeDateTime: at, changeResourceName: B,
      ...(oldM ? { oldResource: { campaignBudget: { amountMicros: oldM } } } : {}),
      newResource: { campaignBudget: { amountMicros: newM } },
    },
  });
  const changes = parseBudgetChanges([
    ev("2026-12-15 18:03:00.1", "6000000000", "4000000000"),
    ev("2026-12-05 21:21:00.1", "5000000000", "7000000000"),
    ev("2026-12-06 14:54:00.1", "7000000000", "5000000000"),
    ev("2026-12-06 19:21:00.1", "5000000000", "6000000000"),
    ev("2026-12-04 10:00:00.1", undefined, "5000000000"),
    // 只改名称等其他字段（金额不变）的记录剔除
    { changeEvent: { changeDateTime: "2026-12-07 10:00:00", changeResourceName: B, oldResource: { campaignBudget: { amountMicros: "6000000000" } }, newResource: { campaignBudget: { amountMicros: "6000000000" } } } },
  ]);

  it("parseBudgetChanges：按时间升序，剔除金额未变的记录，新建记录变更前为 null", () => {
    expect(changes.map((c) => c.at.slice(0, 10))).toEqual(["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-06", "2026-12-15"]);
    expect(changes[0]?.oldMicros).toBeNull();
  });

  it("budgetOnDate：倒推当日结束时预算；窗口内精确、窗口外估计", () => {
    const at = (d: string) => budgetOnDate(d, 4_000_000_000, changes, "2026-11-17");
    expect(at("2026-12-05")).toEqual({ micros: 7_000_000_000, source: "change_history", changeCount: 1 });
    expect(at("2026-12-06")).toEqual({ micros: 6_000_000_000, source: "change_history", changeCount: 2 });
    expect(at("2026-12-10").micros).toBe(6_000_000_000);
    expect(at("2026-12-15")).toEqual({ micros: 4_000_000_000, source: "change_history", changeCount: 1 });
    expect(at("2026-12-04").micros).toBe(5_000_000_000);
    // 新建之前的日期：无变更前金额，取新建值并标记估计
    expect(at("2026-12-03")).toEqual({ micros: 5_000_000_000, source: "estimated", changeCount: 0 });
    // 早于变更窗口的日期：取窗口内第一次变更前的金额，标记估计
    expect(budgetOnDate("2026-11-01", 4_000_000_000, changes.slice(1), "2026-11-17")).toEqual({ micros: 5_000_000_000, source: "estimated", changeCount: 0 });
    // 无变更：当前值
    expect(budgetOnDate("2026-12-01", 1_000_000_000, [], "2026-11-17")).toEqual({ micros: 1_000_000_000, source: "change_history", changeCount: 0 });
  });

  const pick = (values: unknown[], col: string) => values[BUDGET_COLUMNS.findIndex((c) => c.col === col)];
  const row = {
    customer: { id: "9418580384", currencyCode: "USD" },
    campaign: { id: "24456763176", name: "XC-PMAX-Xmas", status: "ENABLED", advertisingChannelType: "PERFORMANCE_MAX", biddingStrategyType: "MAXIMIZE_CONVERSIONS" },
    campaignBudget: { id: "16029112014", name: "XC-PMAX-Xmas", status: "ENABLED", period: "DAILY", type: "STANDARD", deliveryMethod: "STANDARD", explicitlyShared: false, referenceCount: "1", amountMicros: "4000000000", hasRecommendedBudget: false },
    metrics: { impressions: "100", clicks: "10", costMicros: "5400000000", conversions: 12, searchBudgetLostImpressionShare: 0.1 },
    segments: { date: "2026-12-06" },
  };

  it("行转换：当日预算按变更记录还原，并计算利用率", () => {
    const v = budgetRowToValues(row, new Map([[B, changes]]), "2026-11-17")!;
    expect(v.slice(0, 3)).toEqual(["2026-12-06", "9418580384", "24456763176"]);
    expect(pick(v, "budget_amount_micros")).toBe(6_000_000_000);
    expect(pick(v, "budget_amount")).toBe(6000);
    expect(pick(v, "budget_amount_source")).toBe("change_history");
    expect(pick(v, "budget_change_count")).toBe(2);
    expect(pick(v, "budget_explicitly_shared")).toBe("false");
    expect(pick(v, "budget_reference_count")).toBe(1);
    expect(pick(v, "cost")).toBeCloseTo(5400, 9);
    expect(pick(v, "budget_utilization")).toBeCloseTo(0.9, 9);
    expect(pick(v, "search_budget_lost_impression_share")).toBe(0.1);
    expect(v).toHaveLength(BUDGET_COLUMNS.length);
  });

  it("变更记录拉取失败（窗口起点为远期哨兵）时全部记为估计值，预算取当前值", () => {
    const v = budgetRowToValues(row, new Map(), "9999-12-31")!;
    expect(pick(v, "budget_amount")).toBe(4000);
    expect(pick(v, "budget_amount_source")).toBe("estimated");
  });

  it("非 DAILY 预算利用率记 0；主键或预算缺失的行剔除", () => {
    const custom = budgetRowToValues({ ...row, campaignBudget: { ...row.campaignBudget, period: "CUSTOM_PERIOD" } }, new Map(), "2026-11-17")!;
    expect(pick(custom, "budget_utilization")).toBe(0);
    expect(budgetRowToValues({ ...row, campaign: { ...row.campaign, id: "" } }, new Map(), "2026-11-17")).toBeNull();
    expect(budgetRowToValues({ ...row, campaignBudget: undefined }, new Map(), "2026-11-17")).toBeNull();
  });
});

describe("runGoogleAdsSync tables 选项", () => {
  it("未知表名在请求上游前拒绝", async () => {
    await expect(runGoogleAdsSync({ tables: ["nope" as never] })).rejects.toThrow(/未知表/);
  });
});
