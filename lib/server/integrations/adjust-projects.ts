/**
 * Adjust 账户与项目定义
 *
 * 同一个 ADJUST_API_TOKEN 可访问三个账户，请求头 X-Account-ID 指定账户，不带时只返回 PlayMate。
 * PlayMate、Premier Online 各对应一个项目；PhilWeb 账户含四个项目，按应用名前缀区分。
 */
export const ADJUST_PROJECTS = ["PT Gaming", "Nustar", "Okada", "FBM", "Hann", "NWR"] as const;
export type AdjustProject = (typeof ADJUST_PROJECTS)[number];

/** daily-metrics 接口只取该项目 */
export const PT_GAMING: AdjustProject = "PT Gaming";

/** 用于文件名的项目标识，如 PT-Gaming */
export const projectSlug = (project: AdjustProject): string => project.replace(/\s+/g, "-");

export interface AdjustAccount {
  id: string;
  name: string;
  /** 单项目账户直接归属；多项目账户按应用名前缀（不分大小写）匹配 */
  projects: ReadonlyArray<{ project: AdjustProject; appPrefix?: string }>;
}

export const ADJUST_ACCOUNTS: readonly AdjustAccount[] = [
  { id: "31801", name: "PlayMate", projects: [{ project: "PT Gaming" }] },
  { id: "36048", name: "Premier Online", projects: [{ project: "Nustar" }] },
  {
    id: "37300",
    name: "PhilWeb",
    projects: [
      { project: "Okada", appPrefix: "ok-" },
      { project: "FBM", appPrefix: "fbmplay" },
      { project: "Hann", appPrefix: "hannonline-" },
      { project: "NWR", appPrefix: "nwr-" },
    ],
  },
];

/** 「首充且投注」事件：PlayMate 账户的 id 是 firstdepositbet，另两个账户是带空格的 firstdeposit bet */
const DEPOSIT_BET = { firstdepositbet_events: "firstdeposit bet_events" } as const;

/** 事件名与标准指标 slug（以 PlayMate 为准）不同的项目：标准 slug → 该项目实际的 slug（Hann 的事件用中文命名） */
export const PROJECT_EVENT_SLUGS: Partial<Record<AdjustProject, Readonly<Record<string, string>>>> = {
  Nustar: DEPOSIT_BET,
  Okada: DEPOSIT_BET,
  FBM: DEPOSIT_BET,
  Hann: { register_events: "注册_events", firstdeposit_events: "首充_events", ...DEPOSIT_BET },
  NWR: DEPOSIT_BET,
};

/** 账户是否含多个项目（需要应用名才能区分） */
export const isMultiProject = (account: AdjustAccount): boolean => account.projects.length > 1;

/** 应用所属项目；多项目账户中前缀都对不上（如新建应用）时返回 null */
export function projectOfApp(account: AdjustAccount, app: string): AdjustProject | null {
  if (!isMultiProject(account)) return account.projects[0]!.project;
  const name = app.trim().toLowerCase();
  return account.projects.find((p) => p.appPrefix && name.startsWith(p.appPrefix))?.project ?? null;
}

/** 把标准指标 slug 换成该账户实际要请求的 slug（各项目取并集）；请求账户内不存在的事件会使整个请求返回 400 */
export const accountSlugs = (account: AdjustAccount, slugs: readonly string[]): string[] =>
  [...new Set(slugs.flatMap((slug) => account.projects.map((p) => PROJECT_EVENT_SLUGS[p.project]?.[slug] ?? slug)))];

/** 取某项目的指标值：事件名不同的项目换用自己的 slug */
export const metricValue = (record: Record<string, unknown>, project: AdjustProject, slug: string): unknown =>
  record[PROJECT_EVENT_SLUGS[project]?.[slug] ?? slug];
