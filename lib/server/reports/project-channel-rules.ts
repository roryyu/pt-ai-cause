/**
 * 各项目的渠道归类入口
 *
 * PT Gaming 按《PT渠道匹配规则》的名单全名匹配（adjust-channel-rules.ts）。
 * 其余五个项目没有名单，参照 PT 规则按「应用包类型 + network 名称特征」归类：
 *   - 厂商包 / FB 包 / DSP 包：不论 network 一律归 OEM / FB / DSP（对应 PT 的 Organic × 厂商包、Organic × PlayTime Fb001）
 *   - iOS 包的 Organic 归 iOS；GP 包的 Organic 归 GP包-Organic，GP 包其他来源一律付费
 *   - 其他包的 Organic 归免费；Branding、Operation link、ELI、ops_call、NWR Play 归免费（2026-12-24 确认）
 *   - Google Ads：GP / iOS 包归 Google Ads-App，其余归 H5。H5 只取 Google Ads 后台，Adjust 侧不计入
 * 对不上的来源为 pending，不计入日报并在日志中列出。
 */
import { PT_GAMING, type AdjustProject } from "@/lib/server/integrations/adjust-projects";
import { classifyAdjust, isDeprecatedApp, isExcludedNetwork, normalizeName, type AdjustChannel } from "./adjust-channel-rules";

type AppKind = "oem" | "fb" | "dsp" | "ios" | "gp" | "main";

const OEM_NAMES = /oppo|vivo|xiaomi|xiaomo|huawei|honor|transsion|chuanyin|samsung/;
const DSP_NAMES = /dsp|liftoff|moloco|mintegral|unity|gadmobe|adatha|yeahmobi|propeller/;
/** FB- / FBN- / FBPWA- / FBW2A- 开头或含 facebook；不能误伤 FBM 项目的 FBM-OPPO ADS */
const FB_NETWORKS = /^\.?fb(n|pwa|w2a)?-|facebook/;
const FREE_NETWORKS = /^web$|^branding|^eli[_-]|^ops_|operation ?link|^nwr play$|^hannonline-fb-official-1$/;
/** 名称带 fb 但不是 FB 投放包：2026-12-02 起接替 Hann 官网包，归 Organic（2026-12-24 确认） */
const MAIN_APPS = new Set(["hannonline-fb-official-1"]);

/** 应用包类型，按包名判断（各项目命名不同，如 ok-oppo、NWR-iOS、hannonline-fb-newrochella） */
function appKind(app: string): AppKind {
  const name = normalizeName(app);
  if (name === "googleplay") return "gp";
  if (MAIN_APPS.has(name)) return "main";
  if (OEM_NAMES.test(name)) return "oem";
  if (/facebook|-fb-/.test(name)) return "fb";
  if (/(^|-)dsp$/.test(name)) return "dsp";
  if (/(^|-)ios$/.test(name)) return "ios";
  return "main";
}

function classifyByName(network: string, app: string): AdjustChannel {
  const net = normalizeName(network);
  if (isDeprecatedApp(app) || isExcludedNetwork(net)) return "excluded";
  const kind = appKind(app);
  if (net === "untrusted devices") return kind === "gp" ? "paid-other" : "free";
  if (kind === "oem") return "OEM";
  if (kind === "fb") return "FB";
  if (kind === "dsp") return "DSP";
  if (net === "organic") return kind === "ios" ? "iOS" : kind === "gp" ? "gp-organic" : "free";
  if (net === "google organic search" && kind === "gp") return "Google Ads-App";
  if (net.startsWith("google ads")) return kind === "main" ? "adjust-h5" : "Google Ads-App";
  if (net.startsWith("tiktok")) return "TT";
  if (FB_NETWORKS.test(net)) return "FB";
  if (OEM_NAMES.test(net)) return "OEM";
  if (DSP_NAMES.test(net)) return "DSP";
  if (kind === "gp") return "paid-other";
  return FREE_NETWORKS.test(net) ? "free" : "pending";
}

/** 手机厂商，用于 OEM 按厂商合并广告、自然量与导入设备 */
const VENDORS: ReadonlyArray<[RegExp, string]> = [
  [/oppo/, "OPPO"], [/vivo/, "Vivo"], [/xiaom[io]/, "小米"], [/huawei/, "华为"], [/honor/, "荣耀"],
  [/transsion|chuanyin/, "传音"], [/samsung/, "三星"],
];

/** OEM 来源所属厂商：先看应用包（自然量、导入设备只能靠包名），再看 network */
export function vendorOf(network: string, app: string): string {
  for (const name of [normalizeName(app), normalizeName(network)]) {
    const hit = VENDORS.find(([re]) => re.test(name));
    if (hit) return hit[1];
  }
  return "其他厂商";
}

/** 单条 Adjust 明细归类（不含首存门槛） */
export const classifyForProject = (project: AdjustProject, network: string, app: string): AdjustChannel =>
  project === PT_GAMING ? classifyAdjust(network, app) : classifyByName(network, app);
