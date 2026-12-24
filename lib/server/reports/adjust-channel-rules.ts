/**
 * PT Gaming 的 Adjust 渠道匹配规则（其他项目见 project-channel-rules.ts）：按「network + app 包名」把每条 Adjust 明细归到唯一渠道分类
 *
 * 规则来源：《最新PT渠道匹配规则.xlsx》（统计规则 / 渠道映射 / 包名规则三张表，2026-12-24 版）。
 * 名单更新时直接改本文件；匹配前 network 与 app 均去首尾空格、转小写后全名匹配，不按前缀猜测。
 *
 * 判定顺序：废弃包 → 排除渠道 →（首存门槛由调用方按 60 天汇总判断）→ GP 包优先判量别 → 渠道映射 → 包名规则。
 */

/** 归类结果：七个付费渠道（Google Ads-H5 不取自 Adjust）+ 其他付费 / 免费 / Adjust 的 H5（仅核对，不入表）/ 暂挂 / 排除 */
export type AdjustChannel =
  | "OEM" | "DSP" | "FB" | "TT" | "Google Ads-App"
  | "iOS" // iOS 包的 Organic（App Store 自然量），计付费
  | "paid-other" // GP 包中没有明确媒体的非 Organic 来源，计付费
  | "free"
  | "gp-organic" // 免费：三个有效 GP 包的 Organic，单列为「GP包-Organic」
  | "adjust-h5" // Google Ads-H5 只取 Google Ads 后台，Adjust 侧不计入
  | "pending" // 未匹配或暂挂，不进付费或免费
  | "excluded";

/** 直接归类：network → 渠道（非 GP 包） */
const DIRECT_NETWORKS: Record<"OEM" | "DSP" | "FB" | "TT" | "free", readonly string[]> = {
  DSP: [
    "1morestorm01", "1moredtore02", "Adatha", "adatha-dsp-apk", "dsp-adatha-apk", "YA -dsp-adatha-ios", "Auramobi02",
    "backgardon 01", "Freebound", "Gadmobe apk -0818", "Gadmobe apk6", "Gadmobe apk7", "Gadmobe apk8", "gadmobe-apk",
    "Gadmobe-apk4", "gadmobe-ios", "Gadmoberegister", "Googledsp", "Grid02", "HIYA", "Liftoff Gatherone- iOS",
    "Liftoff Gatherone-gplite", "mapleads01", "mintegral-gp", "Mintegral-ios", "Moloco Gatherone-gplite",
    "MOLOCO-gatherone", "nasimobi", "Dsp-adatha-propellerads", "Propeller- H5-001", "Redgloves1", "Redgloves2",
    "Shareit", "shareit03", "ShortDrama-apk", "ShortDrama-ios", "ShortDrama-ios 0827", "unity-gp", "unity-ios",
    "Dsp-Yeahmobi7", "yeahmobi10", "Yeahmobi11",
  ],
  FB: [
    "FBN-Adatha", "FBN-Adatha10", "FBN-Adatha5", "FBN-Adatha6", "FBPWA-Adatha2", "FBN-Alfungo", "FBN-Alfungo10",
    "FBN-Alfungo12", "FBN-Alfungo13", "FBN-Alfungo14", "FBN-Alfungo15", "FBN-Alfungo20", "FBN-Alfungo22",
    "FBN-Alfungo23", "FBN-Alfungo24", "FBN-Alfungo25", "FBN-Alfungo26", "FBN-Alfungo27", "FBN-Alfungo28",
    "FBN-Alfungo30", "FBN-Alfungo6", "FBN-Alfungo8", "FBPWA-alfungo", "FBPWA-alfungo04", "FBPWA-IOS-Alfungo",
    "FBPWA-IOS-Alfungo3", "FBPWA-IOS-Alfungo4", "FBW2A-IOS-alfungo", "FBW2A-IOS-alfungo05", "FBW2A-IOS-Alfungo2",
    "FBN-Gatherone1", "FBN-Gatherone2", "FBN-Gatherone3", ".FBN-kinglion10", "FBN-Kinglion", "FBN-Kinglion17",
    "FBN-Kinglion18", "FBN-Kinglion23", "FBN-Kinglion24", "FBN-kinglion26", "FBN-kinglion27", "FBN-kinglion28",
    "FBN-Kinglion29", "FBN-Kinglion3", "FBN-Kinglion30", "FBN-kinglion33", "FBN-kinglion34", "FBN-NewRochelle",
    "FBN-NewRochelle04", "FBN-NewRochelle05", "FBN-NewRochelle06", "FBN-Newrochelle07", "FBN-Newrochelle08",
    "FBN-Newrochelle09", "FBN-Newrochelle10", "FBN-Newrochelle11", "FBN-Newrochelle12", "FBN-Newrochelle14",
    "FBN-Newrochelle15", "FBN-Newrochelle16", "FBN-Newrochelle17", "FBN-Newrochelle22", "FBN-Newrochelle23",
    "FBN-Newrochelle25", "FBN-Newrochelle27", "FBN-NewRochelle3", "FBN-Newrochelle30", "FBN-Newrochelle31",
    "FBN-Newrochelle32", "FBN-Newrochelle33", "FBN-Newrochelle34", "FBPWA-Newrochelle02", "Snapchat Installs",
  ],
  OEM: [
    "Huawei Ads-wanzhong", "Huawei Ads—Brand", "Oppo Ads", "Oppo Ads-chengfeng", "Oppo Ads-smart",
    "oppo-browser-push-store", "Chuanyin Ads", "Chuanyin Ads-DTI", "chuanyin-browser", "Vivo Ads",
    "Vivo Brand-Chrome名站", "Xiaomi Ads", "Xiaomo Ads-dti", "Xiaomo Ads-Minicard",
  ],
  free: [
    "Branding-box", "Branding-ios", "EGGameShare", "Operation1", "Operation2", "Operation3", "brand_X", "gcash",
    "officialpopup", "xmasraffle", "web", "Untrusted Devices",
  ],
  TT: [
    "TikTok SAN", "Tiktok_Web_Brand_DY",
  ],
};

/** 需查包名的 network → 规则组 */
const PACKAGE_GROUPS: Record<string, readonly string[]> = {
  "Google Ads": [
    "Google Ads (unknown)", "Google Ads ACI", "Google Ads H5- Inhouse", "Google Ads Local, Smart & Discovery",
    "Google Ads Performance Max", "Google Ads Search", "Google Ads Video",
  ],
  "Google Organic Search": [
    "Google Organic Search",
  ],
  "Imported devices": [
    "Imported devices",
  ],
  "Organic": [
    "Organic",
  ],
};

/** 包名规则：规则组 → app → 渠道 */
const PACKAGE_RULES: Record<string, Record<string, AdjustChannel>> = {
  "Google Ads": {
    "Googleplay": "Google Ads-App",
    "IOS": "Google Ads-App",
    "PtgamingGoogleplayLite": "Google Ads-App",
    "ptgaminglite": "Google Ads-App",
    "PlayTime": "adjust-h5",
  },
  "Google Organic Search": {
    "Googleplay": "Google Ads-App",
    "PtgamingGoogleplayLite": "Google Ads-App",
    "ptgaminglite": "Google Ads-App",
  },
  "Imported devices": {
    "Huawei": "OEM",
    "Oppo": "OEM",
    "Vivo": "OEM",
    "Xiaomi": "OEM",
  },
  "Organic": {
    "IOS": "iOS",
    "PlayTime Fb001": "FB",
    "Googleplay": "gp-organic",
    "PtgamingGoogleplayLite": "gp-organic",
    "ptgaminglite": "gp-organic",
    "Honor": "OEM",
    "Huawei": "OEM",
    "Oppo": "OEM",
    "Transsion": "OEM",
    "Vivo": "OEM",
    "Xiaomi": "OEM",
    "appdownload": "free",
    "gcashdownloadapp": "free",
    "PlayTime": "free",
    "PlayTimeVip": "free",
    "socialMediaActivity": "free",
    "FBinhouse": "pending",
    "Foodpanda": "pending",
    "Grab": "pending",
    "PlayTime-Samsung": "pending",
    "PlayTimeVip2": "pending",
    "PlayTimevip3": "pending",
    "PlayTimeVip4": "pending",
  },
};

/** 有效 GP 包：只有 network = Organic 计免费，其余来源都计付费 */
const GP_APPS = new Set(["googleplay", "ptgaminggoogleplaylite", "ptgaminglite"]);
/** 废弃包：排除全部指标（规则表全名为 GooglePlay（Deprecated），Adjust 接口返回 Deprecated） */
const DEPRECATED_APPS = new Set(["googleplay（deprecated）", "googleplay(deprecated)", "deprecated"]);
const EXCLUDED_NETWORKS = new Set(["apple search ads", "viber", "twitter installs", "ptgaming_x_ios"]);

/** 名称规范化：去首尾空格、转小写 */
export const normalizeName = (s: string): string => s.trim().toLowerCase();

const DIRECT = new Map(
  Object.entries(DIRECT_NETWORKS).flatMap(([channel, names]) => names.map((n) => [normalizeName(n), channel as AdjustChannel] as const)),
);
const GROUP_OF = new Map(Object.entries(PACKAGE_GROUPS).flatMap(([group, names]) => names.map((n) => [normalizeName(n), group] as const)));
const PACKAGES = new Map(
  Object.entries(PACKAGE_RULES).flatMap(([group, apps]) =>
    Object.entries(apps).map(([app, channel]) => [`${group}|${normalizeName(app)}`, channel] as const)),
);

export const isDeprecatedApp = (app: string): boolean => DEPRECATED_APPS.has(normalizeName(app));

/** 按 network 排除全部指标的来源；入参须已规范化 */
export const isExcludedNetwork = (net: string): boolean => EXCLUDED_NETWORKS.has(net) || net.includes("作废");

/** 单条 Adjust 明细归类（不含首存门槛） */
export function classifyAdjust(network: string, app: string): AdjustChannel {
  const net = normalizeName(network);
  const pkg = normalizeName(app);
  if (isDeprecatedApp(app) || isExcludedNetwork(net)) return "excluded";

  const group = GROUP_OF.get(net);
  const channel = group ? PACKAGES.get(`${group}|${pkg}`) : DIRECT.get(net);
  if (GP_APPS.has(pkg) && net !== "organic") {
    // GP 包的非 Organic 来源一律付费：有明确媒体归原媒体，默认免费或未识别的归「其他付费」
    return channel === undefined || channel === "free" ? "paid-other" : channel;
  }
  return channel ?? "pending";
}
