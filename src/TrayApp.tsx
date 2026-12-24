// 菜单栏小组件（原生面板，见 src-tauri/src/services/tray_panel.rs）：背景是系统菜单的毛玻璃，这里内容本身透明。
// 像系统菜单栏小组件一样紧凑：13px 正文、11px 分组标题、28px 行高、6px 圆角悬停底。窗口高度跟内容走。
// 从上到下：标题 + 总状态 → 采集（剪贴板里有作品链接时一行「平台 · 编号  采集」，否则「未识别到可采集链接」）
// → 网络（近 30 分钟延迟折线，读 netwatch_timeline 的每分钟数据）→ 模块状态 → 打开 Any / 设置 → 问智能体输入框（回车交给主窗口智能体发送）。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { AppWindow, ArrowUp, ClipboardList, Settings } from "lucide-react";
import { StatusDot } from "./ui";
import { iconByName } from "./ui/Icon";
import { BiliMark, DouyinMark, XMark, YouTubeMark } from "./ui/BrandMarks";
import { useAllStatuses } from "./services";
import { useModules } from "./core/registry";
import { summarize, valueText } from "./core/format";
import { isCollectable, keyOf, platformOf, type Platform } from "./modules/collector/links";
import type { LineKey, Timeline } from "./modules/netwatch/types";

const WIDTH = 272;
const PLATFORM_NAME: Record<Platform, string> = { x: "X 帖子", bili: "B 站视频", douyin: "抖音作品", youtube: "YouTube 视频" };

function Mark({ p, size = 15 }: { p: Platform; size?: number }) {
  return p === "x" ? <XMark size={size - 2} /> : p === "bili" ? <BiliMark size={size + 1} /> : p === "douyin" ? <DouyinMark size={size} /> : <YouTubeMark size={size + 1} />;
}

/** 分组标题：11px、灰、和行内文字左对齐 */
function Caption({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex h-[24px] items-end justify-between px-[6px] pb-[4px] text-[11px] font-semibold leading-[14px] text-text-3">
      <span>{children}</span>
      {right}
    </div>
  );
}

/** 一行：28px 高，悬停出 6px 圆角的浅底，和系统菜单一致 */
function Row({ onClick, children, className = "" }: { onClick?: () => void; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-[28px] w-full items-center gap-[8px] rounded-[6px] px-[6px] text-left text-[13px] leading-[16px] text-text transition-colors duration-[80ms] hover:bg-fill-selected ${className}`}
    >
      {children}
    </button>
  );
}

const Divider = () => <div className="mx-[6px] my-[5px] border-t-hair border-line" />;

// ---------- 网络：近 30 分钟延迟 ----------

const SPAN = 30;
const LINES: { key: LineKey; label: string; color: string }[] = [
  { key: "entry", label: "直连", color: "var(--series-2)" },
  { key: "overseas", label: "海外", color: "var(--series-1)" },
  { key: "domestic", label: "国内", color: "var(--series-4)" },
];
const CH_W = WIDTH - 12 - 12; // 面板左右各 6 + 行内各 6
const CH_H = 44;

type Recent30 = { lines: Record<LineKey, (number | null)[]>; bad: boolean[]; any: boolean };

function slice30(t: Timeline): Recent30 {
  const n = t.lines.entry.length;
  // 最后一格是正在进行的这一分钟，可能还没有样本：有就带上，没有就往前取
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
function path(vals: (number | null)[], x: (i: number) => number, y: (v: number) => number) {
  const segs: [number, number][][] = [];
  let cur: [number, number][] = [];
  vals.forEach((v, i) => {
    if (v == null) {
      if (cur.length) segs.push(cur);
      cur = [];
    } else cur.push([x(i), y(v)]);
  });
  if (cur.length) segs.push(cur);
  return segs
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
}

function niceMax(v: number) {
  for (const s of [50, 100, 200, 300, 500, 800, 1000, 1500, 2000, 3000, 5000]) if (v <= s) return s;
  return Math.ceil(v / 1000) * 1000;
}

const ms = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v)}`);

function NetChart({ data }: { data: Recent30 }) {
  const model = useMemo(() => {
    const all = LINES.flatMap((l) => data.lines[l.key]).filter((v): v is number => v != null);
    const top = niceMax(Math.max(1, ...all) * 1.1);
    const x = (i: number) => (SPAN <= 1 ? 0 : ((i + (SPAN - data.bad.length)) / (SPAN - 1)) * CH_W);
    const y = (v: number) => 2 + (1 - Math.min(v, top) / top) * (CH_H - 4);
    return { top, x, paths: LINES.map((l) => path(data.lines[l.key], x, y)) };
  }, [data]);
  return (
    <div className="relative">
      <svg width={CH_W} height={CH_H} className="block overflow-visible">
        <line x1={0} x2={CH_W} y1={CH_H - 0.5} y2={CH_H - 0.5} stroke="var(--line)" strokeWidth={1} />
        <line x1={0} x2={CH_W} y1={0.5} y2={0.5} stroke="var(--line)" strokeWidth={1} strokeDasharray="2 3" />
        {data.bad.map((b, i) =>
          b ? <rect key={i} x={model.x(i) - 1.5} y={CH_H - 3} width={3} height={3} rx={1} fill="var(--fail)" /> : null,
        )}
        {LINES.map((l, k) => (
          <path key={l.key} d={model.paths[k]} fill="none" stroke={l.color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
        ))}
      </svg>
      <span className="absolute left-0 top-[3px] text-[10px] leading-[12px] tabular-nums text-text-3">{model.top} ms</span>
    </div>
  );
}

export default function TrayApp() {
  const modules = useModules();
  const statuses = useAllStatuses();
  const { tracked, failing, warning } = summarize(modules, statuses);
  const [clip, setClip] = useState<string | null>(null);
  const [net, setNet] = useState<Recent30 | null>(null);
  const [ask, setAsk] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  const loadNet = useCallback(() => {
    invoke<Timeline>("netwatch_timeline", { range: "24h" })
      .then((t) => setNet(slice30(t)))
      .catch(() => {});
  }, []);

  // 面板每次弹出（获得焦点）：看一眼剪贴板、刷新延迟；开着时每 30 秒刷新一次延迟
  const refresh = useCallback(async () => {
    loadNet();
    try {
      const t = ((await readText()) ?? "").trim();
      setClip(isCollectable(t) ? t : null);
    } catch {
      setClip(null);
    }
  }, [loadNet]);
  useEffect(() => {
    refresh();
    let timer = window.setInterval(loadNet, 30_000);
    const un = getCurrentWindow().onFocusChanged(({ payload }) => {
      window.clearInterval(timer);
      if (payload) {
        refresh();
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

  const bad = failing.length + warning.length;
  const status = failing.length ? `${failing.length} 项需要处理` : warning.length ? `${warning.length} 项需要留意` : "一切正常";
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
    <div ref={rootRef} className="tray-card select-none rounded-[12px] px-[6px] pb-[6px] pt-[10px] shadow-[inset_0_0_0_0.5px_var(--line)]">
      {/* 标题 + 总状态 */}
      <div className="flex items-center justify-between px-[6px] pb-[2px]">
        <span className="text-[13px] font-semibold leading-[16px] text-text">Any</span>
        <span className="flex items-center gap-[6px] text-[12px] leading-[16px] text-text-2">
          <StatusDot status={failing.length ? "fail" : warning.length ? "warn" : "ok"} />
          {status}
        </span>
      </div>

      <Caption>采集</Caption>
      {clip && p ? (
        // 剪贴板里有作品链接：整行可点，右侧蓝字「采集」
        <Row onClick={() => collect(clip)} className="group">
          <span className="flex w-[16px] shrink-0 justify-center text-text">
            <Mark p={p} size={14} />
          </span>
          <span className="shrink-0">{PLATFORM_NAME[p]}</span>
          <span className="min-w-0 flex-1 truncate text-[12px] tabular-nums text-text-3">{key}</span>
          <span className="shrink-0 text-[12px] font-semibold text-accent">采集</span>
        </Row>
      ) : (
        <div className="flex h-[28px] items-center gap-[8px] px-[6px] text-[13px] leading-[16px] text-text-3">
          <ClipboardList size={14} className="w-[16px] shrink-0" />
          未识别到可采集链接
        </div>
      )}

      <Divider />
      <Caption right={<span className="font-normal">近 30 分钟</span>}>网络</Caption>
      <button
        type="button"
        onClick={() => go("netwatch")}
        className="block w-full rounded-[6px] px-[6px] pb-[6px] pt-[2px] text-left transition-colors duration-[80ms] hover:bg-fill-selected"
      >
        {net?.any ? (
          <NetChart data={net} />
        ) : (
          <div className="flex items-center justify-center text-[12px] text-text-3" style={{ height: CH_H }}>
            {net ? "暂无延迟数据" : ""}
          </div>
        )}
        <div className="mt-[6px] flex justify-between text-[11px] leading-[14px] text-text-2">
          {LINES.map((l) => (
            <span key={l.key} className="flex items-center gap-[5px]">
              <span className="h-[6px] w-[6px] rounded-full" style={{ background: l.color }} />
              {l.label}
              <span className="tabular-nums text-text">{ms(lastOf(l.key))}</span>
            </span>
          ))}
        </div>
      </button>

      {rows.length > 0 && (
        <>
          <Divider />
          <Caption right={bad ? undefined : <span className="font-normal">{rows.length} 个</span>}>模块</Caption>
          {rows.map((m) => {
            const s = statuses[m.id];
            const Icon = iconByName(m.icon);
            return (
              <Row key={m.id} onClick={() => go(m.id)}>
                <Icon size={14} className="shrink-0 text-text-2" />
                <span className="min-w-0 flex-1 truncate">{m.title}</span>
                {s && <StatusDot status={s.status} />}
                <span className="max-w-[120px] shrink-0 truncate text-[12px] tabular-nums text-text-2">{valueText(m, s)}</span>
              </Row>
            );
          })}
        </>
      )}

      <Divider />
      <div className="grid grid-cols-2 gap-[2px]">
        <Row onClick={openMain}>
          <AppWindow size={14} className="shrink-0 text-text-2" />
          打开 Any
        </Row>
        <Row onClick={() => go("settings")}>
          <Settings size={14} className="shrink-0 text-text-2" />
          设置
        </Row>
      </div>

      {/* 问 Annie：回车交给主窗口的 Annie 发送 */}
      <div className="mt-[6px] flex h-[30px] items-center gap-[6px] rounded-[8px] bg-fill-search pl-[10px] pr-[4px] shadow-[inset_0_0_0_0.5px_var(--line)]">
        <input
          value={ask}
          onChange={(e) => setAsk(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              sendAsk();
            }
          }}
          placeholder="问 Annie…"
          spellCheck={false}
          className="min-w-0 flex-1 select-text bg-transparent text-[13px] leading-[16px] text-text outline-none placeholder:text-text-3"
        />
        <button
          type="button"
          onClick={sendAsk}
          aria-label="发送"
          className={`flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-accent text-white transition-opacity duration-[120ms] ${ask.trim() ? "opacity-100" : "pointer-events-none opacity-0"}`}
        >
          <ArrowUp size={13} strokeWidth={2.5} />
        </button>
      </div>
    </div>
  );
}
