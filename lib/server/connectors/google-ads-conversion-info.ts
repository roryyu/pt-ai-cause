/** 根据真实报表识别有贡献的转化指标，只返回名称及中文名称。 */
export type ConversionInfoRow = {
  campaign?: { id?: string };
  segments?: { conversionAction?: string; conversionActionName?: string; conversionActionCategory?: string };
  metrics?: { conversions?: number | string };
};

/** Google Ads 转化动作类别 → 中文别称（同步事件表 action_aliasname 与 conversionInfo 共用） */
export const CATEGORY_LABELS: Record<string, string> = {
  PURCHASE: "购买", SIGNUP: "注册", DOWNLOAD: "下载", ADD_TO_CART: "加入购物车",
  BEGIN_CHECKOUT: "开始结账", SUBSCRIBE_PAID: "付费订阅", PAGE_VIEW: "页面浏览",
  CONTACT: "联系", SUBMIT_LEAD_FORM: "提交线索表单", QUALIFIED_LEAD: "合格线索",
  CONVERTED_LEAD: "已转化线索", IMPORTED_LEAD: "导入线索", PHONE_CALL_LEAD: "电话线索",
  MESSAGE_LEAD: "消息线索", BOOK_APPOINTMENT: "预约", REQUEST_QUOTE: "请求报价",
  GET_DIRECTIONS: "获取路线", OUTBOUND_CLICK: "出站点击", ENGAGEMENT: "互动",
  STORE_VISIT: "到店访问", STORE_SALE: "门店销售", IN_APP_AD_REVENUE: "应用内广告收入",
  YOUTUBE_FOLLOW_ON_VIEWS: "YouTube 后续观看", DEFAULT: "其他",
};

/** 与 Google Ads LAST_30_DAYS 一致：账户时区最近 30 个完整日，不含今日。 */
export function conversionInfoWindow(timeZone: string, now = new Date()) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const midnight = Date.parse(`${today}T00:00:00Z`);
  return {
    from: new Date(midnight - 30 * 86400000).toISOString().slice(0, 10),
    to: new Date(midnight - 86400000).toISOString().slice(0, 10),
  };
}

function count(value: number | string | undefined) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) throw new Error("上游转化数无效");
  return n;
}

export function googleAdsConversionMetrics(rows: ConversionInfoRow[]) {
  const seen = new Set<string>();
  return [...rows].sort((a, b) => (a.segments?.conversionAction ?? "").localeCompare(b.segments?.conversionAction ?? ""))
    .flatMap((row) => {
      const resource = row.segments?.conversionAction ?? "";
      if (!/^customers\/\d{10}\/conversionActions\/[1-9]\d{0,18}$/.test(resource)) throw new Error("上游转化动作资源名无效");
      if (seen.has(resource)) throw new Error("上游转化动作重复");
      seen.add(resource);
      if (count(row.metrics?.conversions) === 0) return [];
      const metric = row.segments?.conversionActionName;
      if (!metric) throw new Error("上游转化动作名称缺失");
      const category = row.segments?.conversionActionCategory ?? "UNKNOWN";
      // API 返回类别枚举；中文仅翻译该类别，不按动作 ID 或名称推断业务含义。
      return [{ metric, category, metric_zh: CATEGORY_LABELS[category] ?? "未知" }];
    });
}
