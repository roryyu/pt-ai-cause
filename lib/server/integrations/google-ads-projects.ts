/**
 * Google Ads 客户账号与项目的对应关系，以及各项目的注册、首充转化动作
 *
 * 各账号的转化动作命名不同；只取服务端回传的动作，不取网页埋点（GTM）的同类动作，避免同一次转化算两遍。
 * 不在此表的客户账号（如 okplay-001 4163155701）照常同步入库，但不计入任何项目的日报。
 */
import type { AdjustProject } from "./adjust-projects";

export interface GoogleAdsProject {
  customerIds: readonly string[];
  /** 计为安装的转化类别别名（action_aliasname）；为空表示 H5 不计安装 */
  installAliases: readonly string[];
  registerActions: readonly string[];
  firstDepositActions: readonly string[];
}

export const GOOGLE_ADS_PROJECTS: Readonly<Record<AdjustProject, GoogleAdsProject>> = {
  "PT Gaming": {
    customerIds: ["9418580384", "5815843411", "2496010497"], // playtime-brand-001、playtime-Entertainment-001、PT Gaming
    installAliases: ["下载"],
    registerActions: ["Register-s2s", "iOS sign_up <>Register"],
    firstDepositActions: ["Firstdeposit-s2s", "iOS ecommerce_purchase <> FirstDeposit"],
  },
  // Nustar 搜索广告带来的应用安装已由 Adjust 计入 Google Ads-App，这里不再计
  Nustar: { customerIds: ["3858134141"], installAliases: [], registerActions: ["Regist"], firstDepositActions: ["Firstdeposit"] },
  // Okada Play 截至 2026-12-23 没有投放，动作取自该账号已建好的转化设置
  Okada: { customerIds: ["4174904100"], installAliases: [], registerActions: ["API_Register"], firstDepositActions: ["API_FirstDeposit"] },
  FBM: { customerIds: ["6395770141"], installAliases: [], registerActions: ["Register-s2s"], firstDepositActions: ["FirstDeposit"] },
  Hann: { customerIds: ["8842728584"], installAliases: [], registerActions: ["Register-s2s"], firstDepositActions: ["FirstDeposit"] },
  NWR: { customerIds: ["8319458309"], installAliases: [], registerActions: ["API_Register"], firstDepositActions: ["API_FirstDeposit"] },
};
