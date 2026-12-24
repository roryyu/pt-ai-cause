"use client";

import { useCallback, useEffect, useState } from "react";
import { Send, Loader2, Plus, Trash2, RefreshCw, CheckCircle2, XCircle, MinusCircle, AlertTriangle } from "lucide-react";
import { apiFetch } from "@/lib/api-fetch";
import { cn } from "@/lib/utils";

/**
 * 报告订阅（每日数据报告的收件人管理）
 * 绑定接收 PDF 日报的企业邮箱（机器人私聊）或 Lark 群 ID（oc_ 开头，发到群里）；
 * 每个收件人可选接收哪些日报：六个项目各一份（综述、图、PDF），另有「pt options」文字日报。
 * 每日定时发送（scripts/send-daily-reports.ts）发给启用的订阅，「立即发送」走同一链路并强制重发。
 * 数据来源：/api/v1/report-subscriptions。
 */

/** Lark 群 ID（chat_id）以 oc_ 开头，与服务端 isChatId 一致 */
const isGroup = (value: string) => /^oc_[A-Za-z0-9]+$/.test(value.trim());

type RecipientKind = "email" | "group";
const RECIPIENT_KINDS: Array<{ value: RecipientKind; label: string; placeholder: string }> = [
  { value: "email", label: "企业邮箱", placeholder: "企业邮箱，如 ceo@company.com" },
  { value: "group", label: "Lark 群", placeholder: "群会话 ID，如 oc_4b1a7b75bd1979292d679ff71bc30741" },
];

interface Subscription {
  id: string;
  email: string;
  name: string;
  projects: string[];
  enabled: boolean;
  lastSentAt: string | null;
  lastStatus: "sending" | "sent" | "skipped" | "failed" | null;
  lastError: string | null;
  createdAt: string;
}

interface ListResponse {
  subscriptions: Subscription[];
  /** 可选日报，按固定顺序 */
  projects: string[];
  larkConfigured: boolean;
  scheduleEnabled: boolean;
}

const inputStyle = { borderColor: "var(--line)", background: "var(--paper)", color: "var(--ink)" } as const;
const JSON_HEADERS = { "content-type": "application/json" };

/** UTC+8 昨天（与服务端默认统计截止日一致） */
const yesterdayUtc8 = () => {
  const d = new Date(Date.now() + 8 * 3600_000);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};
const formatTime = (iso: string) => new Date(iso).toLocaleString("zh-CN", { hour12: false });

/** 后台发送期间刷新结果的间隔 */
const POLL_MS = 3_000;
/** 已点击发送的标识：同一收件人换统计截止日或所选项目后可再发 */
const sentKey = (endDate: string, s: Pick<Subscription, "id" | "projects">) => `${endDate}|${s.id}|${s.projects.join(",")}`;

const STATUS_META = {
  sending: { label: "发送中", bg: "var(--purple-pale)", fg: "var(--purple)", Icon: Loader2 },
  sent: { label: "已发送", bg: "var(--success-pale)", fg: "var(--success)", Icon: CheckCircle2 },
  skipped: { label: "已跳过", bg: "var(--warning-pale)", fg: "var(--warning)", Icon: MinusCircle },
  failed: { label: "失败", bg: "var(--danger-pale)", fg: "var(--danger)", Icon: XCircle },
} as const;

/** 状态胶囊 */
function Pill({ on, onLabel, offLabel }: { on: boolean; onLabel: string; offLabel: string }) {
  return (
    <span
      className="rounded-full px-2 py-px text-xs font-medium"
      style={on ? { background: "var(--success-pale)", color: "var(--success)" } : { background: "var(--warning-pale)", color: "var(--warning)" }}
    >
      {on ? onLabel : offLabel}
    </span>
  );
}

/** 勾选框 + 文本 */
function Check({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <label className={cn("inline-flex cursor-pointer items-center gap-1.5 text-xs", disabled && "cursor-not-allowed opacity-50")} style={{ color: "var(--ink-soft)" }}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="h-3.5 w-3.5 accent-[var(--purple)]"
      />
      {label}
    </label>
  );
}

/** 日报多选：至少保留一个 */
function ProjectPicker({ options, value, onChange, disabled, label }: {
  options: string[];
  value: string[];
  onChange: (v: string[]) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1">
      {options.map((p) => {
        const on = value.includes(p);
        const last = on && value.length === 1;
        return (
          <button
            key={p}
            type="button"
            aria-pressed={on}
            disabled={disabled || last}
            title={last ? "至少保留一份日报" : undefined}
            onClick={() => onChange(options.filter((x) => (x === p ? !on : value.includes(x))))}
            className={cn("whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors", last ? "cursor-not-allowed" : "disabled:opacity-50")}
            style={on
              ? { background: "var(--purple-pale)", borderColor: "var(--purple)", color: "var(--purple)" }
              : { borderColor: "var(--line)", color: "var(--muted)" }}
          >
            {p}
          </button>
        );
      })}
    </div>
  );
}

export function ReportSubscriptionsClient() {
  const [data, setData] = useState<ListResponse | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clicked, setClicked] = useState<ReadonlySet<string>>(new Set());
  const [endDate, setEndDate] = useState(yesterdayUtc8);
  // 新增表单：收件人类型（企业邮箱私聊 / Lark 群）
  const [kind, setKind] = useState<RecipientKind>("email");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [projects, setProjects] = useState<string[]>(["PT Gaming"]);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    const json = await apiFetch<ListResponse>("/api/v1/report-subscriptions");
    if (json.ok) {
      setData(json.data);
      setError("");
    } else setError(json.error?.message ?? "加载失败");
  }, []);

  useEffect(() => {
    // 微任务延迟，避免 effect 内同步 setState（react-hooks/set-state-in-effect）
    Promise.resolve().then(load);
  }, [load]);

  const add = async () => {
    // 前端先按所选类型做格式提示，最终以服务端校验为准
    const value = email.trim();
    if (kind === "group" && !isGroup(value)) {
      setError("Lark 群会话 ID 以 oc_ 开头，如 oc_4b1a7b75bd1979292d679ff71bc30741");
      return;
    }
    if (kind === "email" && isGroup(value)) {
      setError("这是 Lark 群会话 ID，请切换到「Lark 群」后绑定");
      return;
    }
    setAdding(true);
    setNotice("");
    const json = await apiFetch<Subscription>("/api/v1/report-subscriptions", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ email, name, projects }),
    });
    if (json.ok) {
      setEmail("");
      setName("");
      setError("");
      setNotice(`已绑定${isGroup(json.data.email) ? " Lark 群" : ""} ${json.data.email}`);
      await load();
    } else setError(json.error?.message ?? "绑定失败");
    setAdding(false);
  };

  /** 行内修改：启用定时发送、接收的日报 */
  const patch = async (s: Subscription, change: Partial<Pick<Subscription, "enabled" | "projects">>) => {
    setBusyId(s.id);
    const json = await apiFetch<Subscription>(`/api/v1/report-subscriptions/${s.id}`, {
      method: "PATCH",
      headers: JSON_HEADERS,
      body: JSON.stringify(change),
    });
    if (json.ok) {
      setData((d) => (d ? { ...d, subscriptions: d.subscriptions.map((x) => (x.id === s.id ? { ...x, ...json.data } : x)) } : d));
      setError("");
    } else setError(json.error?.message ?? "保存失败");
    setBusyId(null);
  };

  const remove = async (s: Subscription) => {
    if (!window.confirm(`解绑 ${s.email}？解绑后不再收到每日报告。`)) return;
    setBusyId(s.id);
    const json = await apiFetch(`/api/v1/report-subscriptions/${s.id}`, { method: "DELETE" });
    if (json.ok) await load();
    else setError(json.error?.message ?? "解绑失败");
    setBusyId(null);
  };

  const subs = data?.subscriptions ?? [];
  const sending = subs.some((s) => s.lastStatus === "sending");

  // 后台发送期间轮询结果；只更新列表，不影响页面上的提示
  useEffect(() => {
    if (!sending) return;
    const timer = setInterval(async () => {
      const json = await apiFetch<ListResponse>("/api/v1/report-subscriptions");
      if (json.ok) setData(json.data);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [sending]);

  /** 按钮是否显示「已发送」：点击后立即生效，发送失败时恢复可点以便重试；换统计截止日或项目可再发 */
  const isSent = (s: Subscription) => s.lastStatus === "sending" || (clicked.has(sentKey(endDate, s)) && s.lastStatus !== "failed");
  const enabledSubs = subs.filter((s) => s.enabled);
  /** 「全部立即发送」只发给还没点过的启用订阅，避免重复 */
  const remaining = enabledSubs.filter((s) => !isSent(s));
  const allSent = enabledSubs.length > 0 && remaining.length === 0;

  /** 立即发送：服务端受理后在后台发送，页面随即显示「已发送」 */
  const send = async (targets: Subscription[]) => {
    if (!targets.length) {
      setError("没有可发送的订阅（全部发送只发给已启用定时发送的收件人）");
      return;
    }
    const who = targets.length === 1 ? `${targets[0]!.email}（${targets[0]!.projects.join("、")}）` : `${targets.length} 个收件人（各自所选日报）`;
    if (!window.confirm(`立即把截至 ${endDate} 的日报经 Lark 发送给 ${who}？\n当天已发送过也会再发一次。`)) return;
    const ids = targets.map((s) => s.id);
    const keys = targets.map((s) => sentKey(endDate, s));
    setNotice("");
    setError("");
    setClicked((c) => new Set([...c, ...keys]));
    setData((d) => (d ? { ...d, subscriptions: d.subscriptions.map((x) => (ids.includes(x.id) ? { ...x, lastStatus: "sending", lastError: null } : x)) } : d));
    const json = await apiFetch<{ endDate: string; ids: string[] }>("/api/v1/report-subscriptions/send", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ date: endDate, ids }),
    });
    if (json.ok) return;
    // 未受理：恢复按钮，并重新读取真实状态（正在发送的仍会保持不可点）
    setClicked((c) => new Set([...c].filter((k) => !keys.includes(k))));
    await load();
    setError(json.error?.message ?? "发送失败");
  };

  if (!data && !error) {
    return (
      <div className="flex justify-center py-24">
        <Loader2 size={24} className="animate-spin" style={{ color: "var(--purple)" }} />
      </div>
    );
  }

  const larkReady = data?.larkConfigured ?? false;

  return (
    <div className="space-y-5">
      <header>
        <h1 className="flex items-center gap-2 text-lg font-bold" style={{ color: "var(--ink)" }}>
          <Send size={18} style={{ color: "var(--purple)" }} />
          报告订阅
        </h1>
        <p className="mt-0.5 text-sm" style={{ color: "var(--muted)" }}>
          绑定接收每日投放日报的企业邮箱（机器人私聊）或 Lark 群 ID（发到群里，需先把机器人拉进群），每个项目各发一份：综述、渠道总体情况图和详细数据 PDF；pt options 为一条文字消息
          <span className="ml-2 font-semibold" style={{ color: "var(--purple)" }}>共 {subs.length} 个</span>
        </p>
      </header>

      {/* 状态 + 立即发送 */}
      <div
        className="flex flex-wrap items-center gap-3 rounded-[var(--radius-sm)] border px-4 py-3"
        style={{ borderColor: "var(--line)", background: "var(--surface)" }}
      >
        <span className="flex items-center gap-1.5 text-xs" style={{ color: "var(--ink-soft)" }}>
          Lark 凭据 <Pill on={larkReady} onLabel="已配置" offLabel="未配置" />
        </span>
        <span className="flex items-center gap-1.5 text-xs" style={{ color: "var(--ink-soft)" }}>
          每日定时发送 <Pill on={data?.scheduleEnabled ?? false} onLabel="已开启" offLabel="未开启" />
        </span>
        <label className="ml-auto flex items-center gap-1.5 text-xs" style={{ color: "var(--ink-soft)" }}>
          统计截止日
          <input
            type="date"
            value={endDate}
            max={yesterdayUtc8()}
            onChange={(e) => setEndDate(e.target.value || yesterdayUtc8())}
            className="rounded-[8px] border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--purple)]"
            style={inputStyle}
          />
        </label>
        <button
          onClick={() => void send(remaining)}
          disabled={!larkReady || allSent || busyId !== null}
          title={larkReady ? "发送给全部已启用定时发送的收件人" : "未配置 Lark 应用凭据"}
          className="flex items-center gap-1.5 rounded-[8px] px-3 py-1.5 text-xs font-medium text-white transition-opacity disabled:opacity-50"
          style={{ background: "var(--purple)" }}
        >
          {allSent ? <CheckCircle2 size={12} /> : <Send size={12} />}
          {allSent ? "已发送" : "全部立即发送"}
        </button>
        <button
          onClick={() => void load()}
          className="flex items-center gap-1.5 rounded-[8px] border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-black/5"
          style={{ borderColor: "var(--line)", color: "var(--ink-soft)" }}
        >
          <RefreshCw size={12} />
          刷新
        </button>
      </div>

      {!larkReady && data && (
        <p className="flex items-start gap-2 rounded-[8px] px-3 py-2 text-xs" style={{ background: "var(--warning-pale)", color: "var(--warning)" }}>
          <AlertTriangle size={13} className="mt-px shrink-0" />
          服务端未配置 LARK_APP_ID / LARK_APP_SECRET，可以先绑定收件人，配置凭据并重启后才能发送。
        </p>
      )}
      {notice && (
        <p className="rounded-[8px] px-3 py-2 text-xs" style={{ background: "var(--success-pale)", color: "var(--success)" }}>
          {notice}
        </p>
      )}
      {error && (
        <p className="rounded-[8px] px-3 py-2 text-xs" style={{ background: "var(--danger-pale)", color: "var(--danger)" }}>
          {error}
        </p>
      )}

      {/* 绑定收件人（邮箱或群 ID） */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
        className="flex flex-wrap items-center gap-3 rounded-[var(--radius-sm)] border px-4 py-3"
        style={{ borderColor: "var(--line)", background: "var(--surface)" }}
      >
        <div role="radiogroup" aria-label="收件人类型" className="inline-flex overflow-hidden rounded-[8px] border text-xs" style={{ borderColor: "var(--line)" }}>
          {RECIPIENT_KINDS.map((k) => (
            <button
              key={k.value}
              type="button"
              role="radio"
              aria-checked={kind === k.value}
              onClick={() => {
                setKind(k.value);
                setError("");
              }}
              className="px-2.5 py-1.5 font-medium transition-colors"
              style={kind === k.value ? { background: "var(--purple)", color: "#fff" } : { color: "var(--ink-soft)" }}
            >
              {k.label}
            </button>
          ))}
        </div>
        <input
          required
          type={kind === "email" ? "email" : "text"}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder={RECIPIENT_KINDS.find((k) => k.value === kind)!.placeholder}
          aria-label={kind === "email" ? "企业邮箱" : "Lark 群会话 ID"}
          className="w-72 rounded-[8px] border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--purple)]"
          style={inputStyle}
        />
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="备注（姓名 / 职务，可选）"
          aria-label="备注"
          maxLength={100}
          className="w-48 rounded-[8px] border px-2.5 py-1.5 text-xs outline-none focus:border-[var(--purple)]"
          style={inputStyle}
        />
        <ProjectPicker options={data?.projects ?? []} value={projects} onChange={setProjects} label="接收的日报" />
        <button
          type="submit"
          disabled={adding || !email.trim()}
          className="flex items-center gap-1.5 rounded-[8px] border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-black/5 disabled:opacity-50"
          style={{ borderColor: "var(--purple)", color: "var(--purple)" }}
        >
          {adding ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
          绑定
        </button>
        <span className="text-[11px]" style={{ color: "var(--muted)" }}>
          {kind === "email" ? "成员须在 Lark 应用的可用范围与通讯录数据范围内（机器人私聊）" : "需先在群设置里把应用机器人加入该群（发到群里）"}
        </span>
      </form>

      {/* 订阅列表 */}
      <section className="overflow-hidden rounded-[var(--radius-sm)] border" style={{ borderColor: "var(--line)", background: "var(--surface)" }}>
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b" style={{ borderColor: "var(--line)", color: "var(--muted)" }}>
              <th className="px-4 py-2.5 font-medium">收件人（邮箱 / 群）</th>
              <th className="px-3 py-2.5 font-medium">接收的日报</th>
              <th className="px-3 py-2.5 font-medium">每日定时发送</th>
              <th className="px-3 py-2.5 font-medium">最近发送</th>
              <th className="px-3 py-2.5 font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {subs.map((s) => {
              const busy = busyId === s.id;
              const sent = isSent(s);
              const status = s.lastStatus ? STATUS_META[s.lastStatus] : null;
              return (
                <tr key={s.id} className="border-b last:border-b-0 hover:bg-black/[0.02]" style={{ borderColor: "var(--line)" }}>
                  <td className="px-4 py-2.5">
                    <span className="flex items-center gap-1.5 font-medium" style={{ color: "var(--ink)" }}>
                      {isGroup(s.email) && (
                        <span className="rounded px-1 py-px text-[10px] font-semibold" style={{ background: "var(--purple-pale)", color: "var(--purple)" }}>群</span>
                      )}
                      {s.email}
                    </span>
                    {s.name && <span className="block text-[11px]" style={{ color: "var(--muted)" }}>{s.name}</span>}
                  </td>
                  <td className="px-3 py-2.5">
                    <ProjectPicker
                      options={data?.projects ?? []}
                      value={s.projects}
                      disabled={busy || s.lastStatus === "sending"}
                      onChange={(v) => void patch(s, { projects: v })}
                      label={`${s.email} 接收的日报`}
                    />
                  </td>
                  <td className="px-3 py-2.5">
                    <Check checked={s.enabled} disabled={busy} onChange={(v) => void patch(s, { enabled: v })} label={s.enabled ? "启用" : "停用"} />
                  </td>
                  <td className="px-3 py-2.5">
                    {status ? (
                      <div className="space-y-0.5">
                        <span className="inline-flex items-center gap-1 rounded-full px-2 py-px text-xs font-medium" style={{ background: status.bg, color: status.fg }}>
                          <status.Icon size={11} className={s.lastStatus === "sending" ? "animate-spin" : undefined} />
                          {status.label}
                        </span>
                        {s.lastSentAt && <span className="block text-[11px]" style={{ color: "var(--muted)" }}>{formatTime(s.lastSentAt)}</span>}
                        {s.lastError && (
                          <span className="block max-w-[280px] truncate text-[11px]" style={{ color: "var(--danger)" }} title={s.lastError}>
                            {s.lastError}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span style={{ color: "var(--muted)" }}>未发送</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => void send([s])}
                        disabled={!larkReady || busy || sent}
                        title={larkReady ? `立即发送截至 ${endDate} 的日报` : "未配置 Lark 应用凭据"}
                        className="flex items-center gap-1 rounded-[8px] border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-black/5 disabled:opacity-50"
                        style={{ borderColor: "var(--line)", color: "var(--purple)" }}
                      >
                        {sent ? <CheckCircle2 size={11} /> : <Send size={11} />}
                        {sent ? "已发送" : "立即发送"}
                      </button>
                      <button
                        onClick={() => void remove(s)}
                        disabled={busy || s.lastStatus === "sending"}
                        aria-label={`解绑 ${s.email}`}
                        className="rounded-[8px] p-1.5 transition-colors hover:bg-black/5 disabled:opacity-50"
                        style={{ color: "var(--danger)" }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {!subs.length && (
              <tr>
                <td colSpan={5} className="px-4 py-12 text-center" style={{ color: "var(--muted)" }}>
                  还没有绑定收件人，在上方输入企业邮箱或 Lark 群 ID 后点击「绑定」
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}
