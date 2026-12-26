// 菜单栏 / 托盘小组件（macOS 原生 Popover 毛玻璃面板 + Windows 磨砂弹窗，完整适配浅/深色模式）。
// 布局：品牌顶栏 + 剪贴板智能采集条（按需）+ 局域网/汇率双栏 Bento + 近期续费提醒（按需）+ 近 30 分钟网络曲线 + 快捷工具栏 + 问 Annie 输入框。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import {
  Activity,
  AppWindow,
  ArrowLeftRight,
  ArrowUp,
  AtSign,
  Check,
  Clipboard,
  CreditCard,
  Download,
  Image as ImageIcon,
  Send,
  Settings,
  Sparkles,
} from "lucide-react";
import { StatusDot } from "./ui";
import { iconByName } from "./ui/Icon";
import { BiliMark, DouyinMark, XMark, YouTubeMark } from "./ui/BrandMarks";
import { useAllStatuses } from "./services";
import { useModules } from "./core/registry";
import { summarize, valueText } from "./core/format";
import { isCollectable, keyOf, platformOf, type Platform } from "./modules/collector/links";
import type { LineKey, Overview, Timeline } from "./modules/netwatch/types";
import type { LanStateView } from "./modules/lan/api";
import type { Snapshot as SubsSnapshot, Sub } from "./modules/subscriptions/types";
import "./tray.css";

const WIDTH = 316;
const PLATFORM_NAME: Record<Platform, string> = {
  x: "X 帖子",
  bili: "B 站视频",
  douyin: "抖音作品",
  youtube: "YouTube 视频",
};

interface FxPrefs {
  from?: string;
  to?: string;
  amount?: number;
}
interface FxCacheSnapshot {
  table_ts: number;
  table_date: string;
  rates: Record<string, number>;
}
interface FxQuick {
  from: string;
  to: string;
  amount: number;
  converted: number;
  unitRate: number;
}

function Mark({ p, size = 15 }: { p: Platform; size?: number }) {
  return p === "x" ? (
    <XMark size={size - 2} />
  ) : p === "bili" ? (
    <BiliMark size={size + 1} />
  ) : p === "douyin" ? (
    <DouyinMark size={size} />
  ) : (
    <YouTubeMark size={size + 1} />
  );
}

// ---------- 网络：近 30 分钟延迟 ----------

const SPAN = 30;
const LINES: { key: LineKey; label: string; color: string; fill?: boolean }[] = [
  { key: "entry", label: "直连", color: "var(--series-2)" },
  { key: "overseas", label: "海外", color: "var(--series-1)", fill: true },
  { key: "domestic", label: "国内", color: "var(--series-4)" },
];
const CH_W = WIDTH - 20 - 20; // 外层左右 10 + 卡片左右 10
const CH_H = 46;

type Recent30 = { lines: Record<LineKey, (number | null)[]>; bad: boolean[]; any: boolean };

function slice30(t: Timeline): Recent30 {
  const n = t.lines.entry.length;
  const lastHas = LINES.some((l) => t.lines[l.key][n - 1] != null);
  const end = lastHas ? n : n - 1;
  const from = Math.max(0, end - SPAN);
  const lines = Object.fromEntries(LINES.map((l) => [l.key, t.lines[l.key].slice(from, end)])) as Recent30["lines"];
  const bad = Array.from({ length: end - from }, (_, i) =>
    LINES.some((l) => {
      const st = t.state[l.key][from + i];
      return st === 2 || st === 3;
    }),
  );
  return { lines, bad, any: LINES.some((l) => lines[l.key].some((v) => v != null)) };
}

/** 单调三次平滑（不过冲），遇到空值断开 */
function buildPath(vals: (number | null)[], x: (i: number) => number, y: (v: number) => number) {
  const segs: [number, number][][] = [];
  let cur: [number, number][] = [];
  vals.forEach((v, i) => {
    if (v == null) {
      if (cur.length) segs.push(cur);
      cur = [];
    } else cur.push([x(i), y(v)]);
  });
  if (cur.length) segs.push(cur);
  const stroke = segs
    .map((p) => {
      if (p.length === 1) return `M${p[0][0]},${p[0][1]}h0.01`;
      const n = p.length;
      const d = p.slice(1).map((q, i) => (q[1] - p[i][1]) / (q[0] - p[i][0]));
      const m = p.map((_, i) => (i === 0 ? d[0] : i === n - 1 ? d[n - 2] : d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2));
      let s = `M${p[0][0]},${p[0][1]}`;
      for (let i = 0; i < n - 1; i++) {
        const h = (p[i + 1][0] - p[i][0]) / 3;
        s += `C${p[i][0] + h},${p[i][1] + m[i] * h} ${p[i + 1][0] - h},${p[i + 1][1] - m[i + 1] * h} ${p[i + 1][0]},${p[i + 1][1]}`;
      }
      return s;
    })
    .join("");
  const area = segs
    .filter((p) => p.length >= 2)
    .map((p) => {
      const n = p.length;
      const d = p.slice(1).map((q, i) => (q[1] - p[i][1]) / (q[0] - p[i][0]));
      const m = p.map((_, i) => (i === 0 ? d[0] : i === n - 1 ? d[n - 2] : d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2));
      let s = `M${p[0][0]},${CH_H} L${p[0][0]},${p[0][1]}`;
      for (let i = 0; i < n - 1; i++) {
        const h = (p[i + 1][0] - p[i][0]) / 3;
        s += `C${p[i][0] + h},${p[i][1] + m[i] * h} ${p[i + 1][0] - h},${p[i + 1][1] - m[i + 1] * h} ${p[i + 1][0]},${p[i + 1][1]}`;
      }
      s += ` L${p[n - 1][0]},${CH_H} Z`;
      return s;
    })
    .join("");
  return { stroke, area };
}

function niceMax(v: number) {
  for (const s of [50, 100, 200, 300, 500, 800, 1000, 1500, 2000, 3000, 5000]) if (v <= s) return s;
  return Math.ceil(v / 1000) * 1000;
}

const ms = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v)}ms`);

function fmtFxNum(v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1000) return Math.round(v).toLocaleString("en-US");
  if (Math.abs(v) >= 100) return v.toFixed(1).replace(/\.0$/, "");
  if (Math.abs(v) >= 1) return v.toFixed(2).replace(/\.00$/, "");
  return v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function daysUntilDue(dueDate: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dueDate);
  if (!m) return 999;
  const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((due - today) / 86_400_000);
}

const CURRENCY_SYMBOL: Record<string, string> = { CNY: "¥", USD: "$", EUR: "€", GBP: "£", JPY: "¥", HKD: "HK$" };

function NetChart({ data }: { data: Recent30 }) {
  const model = useMemo(() => {
    const all = LINES.flatMap((l) => data.lines[l.key]).filter((v): v is number => v != null);
    const top = niceMax(Math.max(1, ...all) * 1.12);
    const x = (i: number) => (SPAN <= 1 ? 0 : ((i + (SPAN - data.bad.length)) / (SPAN - 1)) * CH_W);
    const y = (v: number) => 3 + (1 - Math.min(v, top) / top) * (CH_H - 6);
    return { top, x, paths: LINES.map((l) => buildPath(data.lines[l.key], x, y)) };
  }, [data]);
  return (
    <div className="relative">
      <svg width={CH_W} height={CH_H} className="block overflow-visible">
        <defs>
          <linearGradient id="tray-net-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--series-1)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--series-1)" stopOpacity="0.0" />
          </linearGradient>
        </defs>
        <line x1={0} x2={CH_W} y1={CH_H - 0.5} y2={CH_H - 0.5} stroke="var(--tray-divider)" strokeWidth={1} />
        <line x1={0} x2={CH_W} y1={0.5} y2={0.5} stroke="var(--tray-divider)" strokeWidth={1} strokeDasharray="2 3" />
        {LINES.map((l, k) =>
          l.fill && model.paths[k].area ? <path key={`${l.key}-a`} d={model.paths[k].area} fill="url(#tray-net-fill)" /> : null,
        )}
        {data.bad.map((b, i) =>
          b ? <rect key={i} x={model.x(i) - 1.5} y={CH_H - 3.5} width={3} height={3} rx={1} fill="var(--fail)" /> : null,
        )}
        {LINES.map((l, k) => (
          <path
            key={l.key}
            d={model.paths[k].stroke}
            fill="none"
            stroke={l.color}
            strokeWidth={1.6}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
      </svg>
      <span className="absolute left-0 top-[2px] text-[10px] leading-[12px] tabular-nums text-text-3">{model.top} ms</span>
    </div>
  );
}

export default function TrayApp() {
  const modules = useModules();
  const statuses = useAllStatuses();
  const { tracked, failing, warning } = summarize(modules, statuses);

  const [clip, setClip] = useState<string | null>(null);
  const [net, setNet] = useState<Recent30 | null>(null);
  const [envName, setEnvName] = useState<string | null>(null);
  const [lan, setLan] = useState<LanStateView | null>(null);
  const [fx, setFx] = useState<FxQuick | null>(null);
  const [soonSub, setSoonSub] = useState<{ sub: Sub; days: number } | null>(null);
  const [clipSendState, setClipSendState] = useState<"idle" | "sending" | "ok" | "err">("idle");
  const [ask, setAsk] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  // 同步系统浅/深色主题到 html[data-theme]：兜底 macOS 非激活态 NSPanel 下 WebKit 媒体查询滞后
  const syncTheme = useCallback(() => {
    getCurrentWindow()
      .theme()
      .then((t) => {
        if (t === "dark" || t === "light") {
          document.documentElement.dataset.theme = t;
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    syncTheme();
    const unTheme = getCurrentWindow().onThemeChanged(({ payload }) => {
      if (payload === "dark" || payload === "light") {
        document.documentElement.dataset.theme = payload;
      }
    });
    return () => {
      unTheme.then((f) => f());
    };
  }, [syncTheme]);

  const loadNet = useCallback(() => {
    invoke<Timeline>("netwatch_timeline", { range: "24h" })
      .then((t) => setNet(slice30(t)))
      .catch(() => {});
    invoke<Overview>("netwatch_overview")
      .then((ov) => setEnvName(ov?.env?.name ?? null))
      .catch(() => {});
  }, []);

  const loadWidgets = useCallback(() => {
    // 1. 局域网在线设备
    invoke<LanStateView>("lan_state")
      .then((s) => setLan(s))
      .catch(() => {});

    // 2. 汇率本地磁盘缓存（0ms 零网络请求）
    Promise.all([
      invoke<FxPrefs | null>("fx_prefs_get").catch(() => null),
      invoke<FxCacheSnapshot | null>("fx_cache_get").catch(() => null),
    ]).then(([prefs, cache]) => {
      if (!cache?.rates) return;
      const from = prefs?.from || "CNY";
      const to = prefs?.to || "JPY";
      const rFrom = cache.rates[from];
      const rTo = cache.rates[to];
      if (!rFrom || !rTo) return;
      const unitRate = rTo / rFrom;
      const amount = prefs?.amount && prefs.amount > 0 ? prefs.amount : from === "CNY" ? 100 : 1;
      setFx({ from, to, amount, converted: amount * unitRate, unitRate });
    });

    // 3. 近期 7 天内到期的订阅
    invoke<SubsSnapshot>("subs_list")
      .then((snap) => {
        const upcoming = (snap?.subs ?? [])
          .map((sub) => ({ sub, days: daysUntilDue(sub.due_date) }))
          .filter((x) => x.days <= 7)
          .sort((a, b) => a.days - b.days);
        setSoonSub(upcoming[0] ?? null);
      })
      .catch(() => {});
  }, []);

  // 面板每次弹出（获得焦点）：同步深浅色、看一眼剪贴板、刷新小卡片与延迟；开着时每 30 秒刷新一次延迟
  const refresh = useCallback(async () => {
    syncTheme();
    loadNet();
    loadWidgets();
    try {
      const t = ((await readText()) ?? "").trim();
      setClip(isCollectable(t) ? t : null);
    } catch {
      setClip(null);
    }
  }, [syncTheme, loadNet, loadWidgets]);

  useEffect(() => {
    void refresh();
    let timer = window.setInterval(loadNet, 30_000);
    const un = getCurrentWindow().onFocusChanged(({ payload }) => {
      window.clearInterval(timer);
      if (payload) {
        void refresh();
        timer = window.setInterval(loadNet, 30_000);
      }
    });
    return () => {
      window.clearInterval(timer);
      un.then((f) => f());
    };
  }, [refresh, loadNet]);

  // 窗口高度跟内容走
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let last = 0;
    const fit = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h && h !== last) {
        last = h;
        getCurrentWindow().setSize(new LogicalSize(WIDTH, h)).catch(() => {});
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const openMain = () => invoke("show_main_window");
  const go = async (id: string) => {
    await emitTo("main", "navigate", id);
    openMain();
  };
  const collect = async (url: string) => {
    await emitTo("main", "collector-paste", url);
    openMain();
  };
  const sendAsk = async () => {
    const q = ask.trim();
    if (!q) return;
    setAsk("");
    await emitTo("main", "ask-send", q);
    openMain();
  };

  const onlinePeer = useMemo(() => {
    const peers = lan?.peers ?? [];
    return peers.find((p) => p.trusted && p.online) ?? peers.find((p) => p.trusted) ?? null;
  }, [lan]);

  const sendClipToPeer = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!onlinePeer || clipSendState === "sending") return;
    setClipSendState("sending");
    try {
      await invoke("lan_send_clipboard", { peerId: onlinePeer.device_id });
      setClipSendState("ok");
      window.setTimeout(() => setClipSendState("idle"), 2000);
    } catch {
      setClipSendState("err");
      window.setTimeout(() => setClipSendState("idle"), 2200);
    }
  };

  const statusText = failing.length ? `${failing.length} 项异常` : warning.length ? `${warning.length} 项留意` : "一切正常";
  const rank = (id: string) => ({ fail: 0, warn: 1, running: 2, ok: 3 })[statuses[id]?.status ?? "ok"] ?? 4;
  const rows = [...tracked].sort((a, b) => rank(a.id) - rank(b.id));
  const p = clip ? platformOf(clip) : null;
  const key = clip ? (keyOf(clip)?.split(":")[1] ?? clip.replace(/^https?:\/\/(www\.)?/, "")) : null;
  const lastOf = (k: LineKey) => {
    const v = net?.lines[k];
    for (let i = (v?.length ?? 0) - 1; i >= 0; i--) if (v![i] != null) return v![i];
    return null;
  };

  return (
    <div ref={rootRef} className="tray-card">
      {/* 1. 顶部品牌 + 状态 + 快捷操作 */}
      <div className="tray-header">
        <div className="tray-brand">
          <div className="tray-logo">a</div>
          <span className="tray-title">Any</span>
          <span className="tray-status-pill">
            <StatusDot status={failing.length ? "fail" : warning.length ? "warn" : "ok"} />
            <span>{statusText}</span>
          </span>
        </div>
        <div className="tray-head-actions">
          <button type="button" className="tray-icon-btn" title="打开主窗口" aria-label="打开主窗口" onClick={openMain}>
            <AppWindow size={14} />
          </button>
          <button type="button" className="tray-icon-btn" title="设置" aria-label="设置" onClick={() => void go("settings")}>
            <Settings size={14} />
          </button>
        </div>
      </div>

      {/* 2. 剪贴板可采集链接智能横幅（仅检测到作品链接时出现） */}
      {clip && p && (
        <button type="button" onClick={() => void collect(clip)} className="tray-clip-card">
          <span className="tray-clip-icon">
            <Mark p={p} size={14} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[12px] font-semibold leading-[15px] text-text">{PLATFORM_NAME[p]}</div>
            <div className="truncate text-[11px] leading-[14px] tabular-nums text-text-2">{key}</div>
          </div>
          <span className="tray-clip-cta">采集</span>
        </button>
      )}

      {/* 3. 双栏 Bento 核心卡片：局域网互传 + 汇率速览 */}
      <div className="tray-bento">
        {/* 左卡：局域网快传（支持直接从菜单栏把剪贴板发给已配对电脑） */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => void go(onlinePeer ? "lan-transfer" : "lan")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              void go(onlinePeer ? "lan-transfer" : "lan");
            }
          }}
          className="tray-bento-card clickable"
        >
          <div className="tray-bento-head">
            <span className="tray-bento-label">
              <span className={`tray-badge-icon ${onlinePeer?.online ? "green" : "neutral"}`}>
                <Send size={10.5} />
              </span>
              <span>互传</span>
            </span>
            {onlinePeer && (
              <span
                className="h-[6px] w-[6px] rounded-full"
                style={{ background: onlinePeer.online ? "var(--ok)" : "var(--text-3)" }}
              />
            )}
          </div>

          {onlinePeer ? (
            <>
              <div className="mt-[6px] truncate text-[12px] font-semibold leading-[15px] text-text">{onlinePeer.name}</div>
              <button
                type="button"
                disabled={clipSendState === "sending"}
                onClick={(e) => void sendClipToPeer(e)}
                className={`tray-mini-action ${clipSendState === "ok" ? "ok" : clipSendState === "err" ? "err" : ""}`}
                title={`将当前剪贴板直接发送给 ${onlinePeer.name}`}
              >
                {clipSendState === "ok" ? (
                  <>
                    <Check size={11} />
                    <span>已发出</span>
                  </>
                ) : clipSendState === "err" ? (
                  <span>剪贴板为空</span>
                ) : (
                  <>
                    <Clipboard size={10.5} />
                    <span>{clipSendState === "sending" ? "发送中…" : "发剪贴板"}</span>
                  </>
                )}
              </button>
            </>
          ) : (
            <div className="mt-[6px]">
              <div className="text-[12px] font-medium leading-[15px] text-text-2">设备互联</div>
              <div className="mt-[2px] text-[10.5px] leading-[13px] text-text-3">配对后一键传剪贴板</div>
            </div>
          )}
        </div>

        {/* 右卡：汇率速览（瞬时读取本地缓存，零延迟） */}
        <button type="button" onClick={() => void go("fx")} className="tray-bento-card clickable">
          <div className="tray-bento-head">
            <span className="tray-bento-label">
              <span className="tray-badge-icon blue">
                <ArrowLeftRight size={10.5} />
              </span>
              <span>汇率</span>
            </span>
            <span className="font-mono text-[10px] font-medium text-text-3">
              {fx ? `${fx.from}/${fx.to}` : "FX"}
            </span>
          </div>

          {fx ? (
            <div className="mt-[6px]">
              <div
                className="truncate text-[15px] font-bold leading-[19px] tabular-nums text-text"
                style={{ fontFamily: "var(--font-num)" }}
              >
                {fmtFxNum(fx.converted)}{" "}
                <span className="text-[11px] font-semibold text-text-2">{fx.to}</span>
              </div>
              <div className="mt-[3px] truncate text-[10.5px] leading-[14px] tabular-nums text-text-3">
                {fmtFxNum(fx.amount)} {fx.from} · 1={fmtFxNum(fx.unitRate)}
              </div>
            </div>
          ) : (
            <div className="mt-[6px]">
              <div className="text-[12px] font-medium leading-[15px] text-text-2">汇率换算</div>
              <div className="mt-[2px] text-[10.5px] leading-[13px] text-text-3">点击查看实时汇率</div>
            </div>
          )}
        </button>
      </div>

      {/* 4. 近期 7 天内续费提醒（无临期订阅时自动隐藏） */}
      {soonSub && (
        <button type="button" onClick={() => void go("subscriptions")} className="tray-sub-row">
          <span className="flex min-w-0 items-center gap-[7px]">
            <span
              className="h-[6px] w-[6px] shrink-0 rounded-full"
              style={{ background: soonSub.days <= 2 ? "var(--warn)" : "var(--accent)" }}
            />
            <span className="truncate text-[12px] font-medium text-text">{soonSub.sub.name}</span>
          </span>
          <span className="shrink-0 text-[11px] tabular-nums text-text-2">
            {soonSub.days < 0 ? `已逾期 ${-soonSub.days} 天` : soonSub.days === 0 ? "今日到期" : `${soonSub.days} 天后`}
            {" · "}
            <span className="font-semibold text-text">
              {CURRENCY_SYMBOL[soonSub.sub.currency] ?? `${soonSub.sub.currency} `}
              {soonSub.sub.amount}
            </span>
          </span>
        </button>
      )}

      {/* 5. 近 30 分钟网络延迟曲线卡 */}
      <button type="button" onClick={() => void go("netwatch")} className="tray-tile clickable">
        <div className="mb-[5px] flex items-center justify-between gap-2">
          <span className="tray-bento-label">
            <span className="tray-badge-icon purple">
              <Activity size={10.5} />
            </span>
            <span>网络延迟</span>
          </span>
          <span className="truncate text-[10.5px] text-text-3">{envName || "近 30 分钟"}</span>
        </div>

        {net?.any ? (
          <NetChart data={net} />
        ) : (
          <div className="flex items-center justify-center text-[11.5px] text-text-3" style={{ height: CH_H }}>
            {net ? "暂无延迟数据" : "加载中…"}
          </div>
        )}

        <div className="tray-net-metrics">
          {LINES.map((l) => (
            <div key={l.key} className="tray-net-cell">
              <span className="flex items-center gap-[4px]">
                <span className="h-[5px] w-[5px] rounded-full" style={{ background: l.color }} />
                <span>{l.label}</span>
              </span>
              <span className="font-mono text-[10.5px] font-semibold tabular-nums text-text">{ms(lastOf(l.key))}</span>
            </div>
          ))}
        </div>
      </button>

      {/* 6. 快捷工具四格 */}
      <div className="tray-quick-grid">
        <button type="button" className="tray-quick-btn" onClick={() => void go("image")}>
          <span className="tray-badge-icon purple">
            <ImageIcon size={11} />
          </span>
          <span>图片工具</span>
        </button>
        <button type="button" className="tray-quick-btn" onClick={() => void go("collector")}>
          <span className="tray-badge-icon blue">
            <Download size={11} />
          </span>
          <span>采集</span>
        </button>
        <button type="button" className="tray-quick-btn" onClick={() => void go("ledger")}>
          <span className="tray-badge-icon cyan">
            <AtSign size={11} />
          </span>
          <span>账号</span>
        </button>
        <button type="button" className="tray-quick-btn" onClick={() => void go("subscriptions")}>
          <span className="tray-badge-icon amber">
            <CreditCard size={11} />
          </span>
          <span>订阅</span>
        </button>
      </div>

      {/* 7. 自定义监控模块状态（存在时展示） */}
      {rows.length > 0 && (
        <div className="tray-tile flex flex-col gap-[2px] py-[6px]">
          {rows.map((m) => {
            const s = statuses[m.id];
            const Icon = iconByName(m.icon);
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => void go(m.id)}
                className="flex h-[26px] w-full items-center gap-[7px] rounded-[7px] px-[4px] text-left text-[12px] text-text transition-colors hover:bg-fill-selected"
              >
                <Icon size={13} className="shrink-0 text-text-2" />
                <span className="min-w-0 flex-1 truncate">{m.title}</span>
                {s && <StatusDot status={s.status} />}
                <span className="max-w-[110px] shrink-0 truncate font-mono text-[11px] tabular-nums text-text-2">
                  {valueText(m, s)}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* 8. 问 Annie 输入胶囊 */}
      <div className="tray-ask">
        <Sparkles size={13} className="shrink-0 text-accent" />
        <input
          value={ask}
          onChange={(e) => setAsk(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void sendAsk();
            }
          }}
          placeholder="问 Annie…"
          spellCheck={false}
          className="min-w-0 flex-1 select-text bg-transparent text-[12.5px] leading-[16px] text-text outline-none placeholder:text-text-3"
        />
        <button
          type="button"
          onClick={() => void sendAsk()}
          aria-label="发送"
          className={`flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-full bg-accent text-white transition-all duration-[120ms] ${
            ask.trim() ? "scale-100 opacity-100" : "pointer-events-none scale-90 opacity-0"
          }`}
        >
          <ArrowUp size={13} strokeWidth={2.5} />
        </button>
      </div>
    </div>
  );
}
