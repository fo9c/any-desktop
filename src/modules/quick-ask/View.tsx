// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-11-17 指定。
// 这一页没有大标题：空状态是一句邀请「问点什么」+ 居中略偏上的指令台；提问后指令台滑到底部停靠，
// 内容列最大宽 760、在内容区里居中（不对齐 L0——这是特殊摆放），窗口 820 时左右至少留 32。
// 答案是画面主体；过程（思考、搜索、来源）是一条退在后面的细时间线。
// 快速问答：智能体循环在 agent.ts（pi-agent-core），网络和 Key 在 Rust。对话只在这里的 React state 里（页面常驻，切走再回来还在；新问题清空；退出即丢）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, MotionConfig, animate, motion } from "motion/react";
import { AlertCircle, ArrowDown, ArrowUp, Globe, Plus, RotateCcw, RotateCw, Sparkles } from "lucide-react";
import { Button, Squircle } from "../../ui";
import { isWindows } from "../../lib/platform";
import { useOnPageActivate, usePageActive } from "../../lib/pageActive";
import { onPendingAsk, takePendingAsk } from "../../lib/pendingAsk";
import { motionTokens } from "../../lib/motion";
import type { ModuleDef } from "../../core/types";
import Markdown from "./Markdown";
import { Timeline, SourceStrip } from "./Process";
import { CopyButton, OnPill, iconBtn } from "./parts";
import { FileCards } from "./Files";
import { ContextPill, MetaPills, StoppedPill } from "./Stats";
import { askSend, askStop } from "./agent";
import { AttachStrip, FILE_EXT, IMAGE_EXT, MAX_ATTACH, MAX_IMAGES, PlusMenu, TurnAtts, buildContent, compressImage, looksImage } from "./Attach";
import type { ApiMessage, Att, AskEvent, AttachResult, FileInfo, Step, Turn } from "./types";

interface ConfigView {
  base_url: string;
  model: string;
  extra: string;
  mcp_servers: string[];
  has_key: boolean;
  web_search: boolean;
  context_window: number;
  context_window_auto: boolean;
}

/** 空状态的邀请语：每次进入空状态随机换一句（不和上一句重复）；按时段再混进几句 */
const GREETINGS = [
  "问点什么", "今天想弄清什么", "有什么想查的", "哪个词没看懂", "想知道点什么", "随便问",
  "想搞懂哪件事", "卡在哪了", "有什么要算的", "帮你查点什么", "想翻译点什么", "有什么拿不准的",
  "想比一比哪两个", "从哪说起都行", "说说你的问题", "有什么要写的", "哪里没想明白", "想了解点什么",
  "今天聊点什么", "需要我帮什么", "有个问题？", "想先弄清哪一步",
];
const BY_HOUR: [number, number, string[]][] = [
  [5, 11, ["早上好", "早，今天先查什么"]],
  [11, 14, ["中午好", "午休前问一句"]],
  [14, 18, ["下午好", "下午想弄清什么"]],
  [18, 23, ["晚上好", "今晚想查点什么"]],
  [23, 29, ["夜深了，还在想什么", "熬夜也能问"]],
];
function pickGreeting(prev?: string) {
  const h = new Date().getHours();
  const hh = h < 5 ? h + 24 : h;
  const extra = BY_HOUR.find(([a, b]) => hh >= a && hh < b)?.[2] ?? [];
  const pool = [...GREETINGS, ...extra].filter((g) => g !== prev);
  return pool[Math.floor(Math.random() * pool.length)];
}

// ---- 版式常量（这一页自己的数值，不进全局 tokens） ----
const COLUMN = "mx-auto w-full max-w-[824px] px-8"; // 760 + 左右各至少 32
const BAR_RADIUS = 20; // 指令台圆角
const BAR_H = 94; // 单行时指令台高：上下 14 + 文字 24 + 间距 10 + 按钮 32
// 空状态：标题（44）+ 间距 24 + 指令台（94）这一组的中心放在画面 48% 处（视觉中心略高于几何中心），
// 指令台顶边 = 48% − 162/2 + 68 = 48% − 13px
const EMPTY_TOP = "calc(48% - 13px)";
const TEXTAREA_MAX = 192; // 8 行 × 24

const glass = {
  background: "var(--glass-tint)",
  backdropFilter: "blur(24px) saturate(180%)",
  WebkitBackdropFilter: "blur(24px) saturate(180%)",
} as const;
const winBarStyle = {
  background: "var(--win-sidebar-bg)",
  boxShadow: "0 8px 28px rgba(0,0,0,0.08), inset 0 0 0 1px var(--line)",
} as const;
// 卡片自己的阴影永远不变（带 backdrop-filter 的元素做 box-shadow 过渡，WebKit 会重绘闪）；聚焦效果是另外两层只过渡 opacity 的层（见 FocusLayers）
const barShadow = "shadow-[0_8px_32px_rgba(0,0,0,0.08)]";

/** 聚焦时出现的描边环 + 加深阴影，以及拖入文件时的描边：绝对定位在玻璃层外面，平时 opacity 0 */
function FocusLayers({ drag }: { drag: boolean }) {
  const layer = "pointer-events-none absolute inset-0 rounded-[20px] transition-opacity duration-[200ms] ease-standard will-change-[opacity]";
  return (
    <>
      <span aria-hidden className={`${layer} opacity-0 shadow-[0_12px_40px_rgba(0,0,0,0.12)] group-focus-within/bar:opacity-100`} />
      <span aria-hidden className={`${layer} opacity-0 shadow-[0_0_0_1px_color-mix(in_srgb,var(--accent)_30%,transparent)] group-focus-within/bar:opacity-100`} />
      <span aria-hidden className={`${layer} shadow-[0_0_0_2px_var(--accent),0_12px_40px_rgba(0,0,0,0.16)]`} style={{ opacity: drag ? 1 : 0 }} />
    </>
  );
}

const FLIP_MS = 420; // 指令台在中间 ↔ 底部之间滑动的时长
const FADE_MS = 160; // 「新问题」时对话内容淡出的时长
/** 系统深浅色：切换时让玻璃层重新挂载。WebKit 不会给 backdrop-filter 层和 SVG 渐变重新取 CSS 变量，不重挂会残留旧配色 */
function useScheme() {
  const q = "(prefers-color-scheme: dark)";
  const [dark, setDark] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setDark(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return dark ? "dark" : "light";
}

const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const isBusy = (t?: Turn) => t?.status === "streaming";

// ---- 事件 → 一轮问答的状态（纯函数，按帧批量应用） ----
function endThink(steps: Step[], at: number): Step[] {
  const l = steps[steps.length - 1];
  return l && l.kind === "think" && l.t1 === undefined ? [...steps.slice(0, -1), { ...l, t1: at }] : steps;
}

function apply(t: Turn, ev: AskEvent, at: number): Turn {
  switch (ev.type) {
    case "round_start": {
      if (!t.text.trim()) return t;
      return { ...t, steps: [...endThink(t.steps, at), { kind: "note", id: `n${t.steps.length}`, text: t.text.trim() }], text: "" };
    }
    case "reasoning": {
      const l = t.steps[t.steps.length - 1];
      if (l && l.kind === "think" && l.t1 === undefined) return { ...t, steps: [...t.steps.slice(0, -1), { ...l, text: l.text + ev.text }] };
      return { ...t, steps: [...t.steps, { kind: "think", id: `th${t.steps.length}`, text: ev.text, t0: at }] };
    }
    case "delta":
      return { ...t, steps: endThink(t.steps, at), text: t.text + ev.text };
    case "tool_start": {
      let steps = endThink(t.steps, at);
      // 工具调用前说的过渡句归进时间线，不留在回答里
      if (t.text.trim()) steps = [...steps, { kind: "note", id: `n${steps.length}`, text: t.text.trim() }];
      steps = [...steps, { kind: "tool", id: ev.id, name: ev.name, query: ev.query, state: "running", summary: "", sources: [] }];
      return { ...t, steps, text: "" };
    }
    case "tool_end": {
      const have = new Set(t.sources.map((s) => s.n));
      const fresh = ev.sources.filter((s, i) => !have.has(s.n) && ev.sources.findIndex((x) => x.n === s.n) === i).map((s, i) => ({ ...s, order: i }));
      return {
        ...t,
        steps: t.steps.map((s) => (s.kind === "tool" && s.id === ev.id ? { ...s, state: ev.ok ? "ok" : "fail", summary: ev.summary, sources: ev.sources, file: ev.file } : s)),
        sources: [...t.sources, ...fresh].sort((a, b) => a.n - b.n),
      };
    }
    case "notice":
      return { ...t, steps: [...t.steps, { kind: "note", id: `n${t.steps.length}`, text: ev.message, warn: true }] };
    case "done":
      return { ...t, steps: endThink(t.steps, at), status: "done", meta: {
          model: ev.model,
          ms: ev.ms,
          rounds: ev.rounds,
          toolCalls: ev.tool_calls,
          firstMs: ev.first_ms,
          usage: ev.usage,
          toolMs: ev.tool_ms,
          modelMs: ev.model_ms,
          outputTps: ev.output_tps,
          context: ev.context,
          promptLast: ev.prompt_last,
          completionLast: ev.completion_last,
        },
      };
    case "error":
      return { ...t, steps: endThink(t.steps, at), status: "error", error: ev.message };
    case "stopped":
      return { ...t, steps: endThink(t.steps, at), status: "stopped" };
  }
  return t;
}

function TurnView({ turn, first, last, onRetry }: { turn: Turn; first: boolean; last: boolean; onRetry: () => void }) {
  const [cite, setCite] = useState<number | null>(null);
  const streaming = turn.status === "streaming";
  const l = turn.steps[turn.steps.length - 1];
  const thinkingNow = streaming && l?.kind === "think" && l.t1 === undefined;
  const toolRunning = turn.steps.some((s) => s.kind === "tool" && s.state === "running");
  const showAnswer = !!turn.text;
  const files = turn.steps.flatMap((s): FileInfo[] => (s.kind === "tool" && s.file ? [s.file] : []));
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={motionTokens.mid} className={`group/turn ${first ? "" : "mt-12"}`}>
      <TurnAtts atts={turn.atts} />
      <div className="select-text whitespace-pre-wrap break-words text-[22px] font-semibold leading-[30px] text-text">{turn.question}</div>
      <Timeline turn={turn} />
      <SourceStrip sources={turn.sources} highlight={cite} />
      {showAnswer && (
        <div className="mt-4">
          <Markdown text={turn.text} caret={streaming && !thinkingNow && !toolRunning} sources={turn.sources} onCite={setCite} />
        </div>
      )}
      <FileCards files={files} />
      {turn.status === "error" && (
        <div className="mt-4 flex items-center gap-2 rounded-[12px] bg-[color-mix(in_srgb,var(--fail)_6%,transparent)] px-3 py-[10px]">
          <AlertCircle size={16} className="shrink-0 text-fail" />
          <span className="min-w-0 flex-1 select-text break-words text-[14px] leading-[20px] text-text">{turn.error}</span>
          {last && (
            <button type="button" onClick={onRetry} className="shrink-0 text-[14px] font-medium text-accent transition-opacity duration-[80ms] active:opacity-50">
              重试
            </button>
          )}
        </div>
      )}
      {(turn.status === "done" || turn.status === "stopped") && (
        <div className="mt-3 flex h-[28px] items-center justify-between text-text-3 transition-colors duration-fast ease-standard group-hover/turn:text-text-2">
          {turn.status === "stopped" || !turn.meta ? <StoppedPill /> : <MetaPills meta={turn.meta} />}
          <span className="flex shrink-0 items-center gap-[2px]">
            {turn.text && <CopyButton text={turn.text} label="复制回答" />}
            {last && (
              <button type="button" title="重新回答" aria-label="重新回答" onClick={onRetry} className={iconBtn}>
                <RotateCw size={14} />
              </button>
            )}
          </span>
        </div>
      )}
    </motion.div>
  );
}

export default function QuickAskView({ module: _module }: { module: ModuleDef }) {
  const [cfg, setCfg] = useState<ConfigView | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [away, setAway] = useState(false);
  const history = useRef<ApiMessage[]>([]);
  const runRef = useRef(0);
  const idRef = useRef(0);
  const follow = useRef(true);
  const root = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null); // 指令台外层：FLIP 的位移加在它身上
  const cardRef = useRef<HTMLDivElement>(null); // 指令台卡片：量位置用
  const flipFrom = useRef<number | null>(null);
  const flipAnim = useRef<{ stop: () => void } | null>(null);
  const helloTimer = useRef(0);
  const [fading, setFading] = useState(false); // 「新问题」：对话内容正在淡出
  const fadingRef = useRef(false);
  const [helloOn, setHelloOn] = useState(true);
  const [webOn, setWebOn] = useState(true); // 联网搜索开关：页面常驻期间保持，App 重启回到开
  const [filesOn, setFilesOn] = useState(true); // 生成文件开关（只在「+」菜单里）：默认开，页面常驻期间保持
  const [atts, setAtts] = useState<Att[]>([]);
  const attsRef = useRef<Att[]>([]);
  attsRef.current = atts;
  const attId = useRef(0);
  const [menu, setMenu] = useState(false);
  const [drag, setDrag] = useState(false);
  const [toast, setToast] = useState("");
  const pageActive = usePageActive();
  const activeRef = useRef(pageActive);
  activeRef.current = pageActive;

  const last = turns[turns.length - 1];
  const busy = isBusy(last);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const configured = !!cfg && cfg.has_key && !!cfg.model && !!cfg.base_url;
  const hasTurns = turns.length > 0;
  const scheme = useScheme();
  const hasSearch = !!cfg && (cfg.web_search || cfg.mcp_servers.length > 0);
  const [greeting, setGreeting] = useState(() => pickGreeting());

  const loadCfg = useCallback(() => {
    invoke<ConfigView>("ask_config_get").then(setCfg, () => {});
  }, []);
  useEffect(loadCfg, [loadCfg]);

  const focus = useCallback(() => setTimeout(() => area.current?.focus(), 0), []);
  useEffect(() => {
    focus();
  }, [focus, configured]);
  useOnPageActivate(() => {
    loadCfg();
    focus();
  });

  // 被页面 LRU 卸载时，别让请求在后台继续
  useEffect(
    () => () => {
      if (busyRef.current) askStop();
    },
    [],
  );

  // 长内容超过 8 行时输入框内部滚动：上下边缘按滚动位置渐隐 16px，文字不再被硬切
  const [fade, setFade] = useState("none");
  const edgeFade = useCallback(() => {
    const el = area.current;
    if (!el) return;
    const top = el.scrollTop > 1;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight > 1;
    setFade(top || bottom ? `linear-gradient(to bottom, ${top ? "transparent" : "#000"} 0, #000 16px, #000 calc(100% - 16px), ${bottom ? "transparent" : "#000"} 100%)` : "none");
  }, []);

  // 输入框自动增高：1–8 行；宽度变化（窗口缩放、首次布局）时也重算
  const adjust = useCallback(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, TEXTAREA_MAX)}px`;
    edgeFade();
  }, []);
  useLayoutEffect(adjust, [adjust, input, configured]);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    let w = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== w) {
        w = el.clientWidth;
        adjust();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [adjust, configured]);

  // 滚动容器：自动跟随到底；用户往上滚就不再强制，滚回底部或下次发送再恢复
  const scroller = () => root.current?.closest<HTMLElement>(".content-scroll") ?? null;
  useEffect(() => {
    const el = scroller();
    if (!el) return;
    let lastTop = el.scrollTop;
    let lastH = el.scrollHeight;
    const gap = () => el.scrollHeight - el.scrollTop - el.clientHeight;
    const onScroll = () => {
      if (el.scrollHeight === lastH && el.scrollTop < lastTop - 2) follow.current = false;
      if (gap() < 40) follow.current = true;
      setAway(!follow.current && gap() > 80);
      lastTop = el.scrollTop;
      lastH = el.scrollHeight;
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) follow.current = false;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
    };
  }, []);
  useLayoutEffect(() => {
    const el = scroller();
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [turns]);

  // ---- 附件 ----
  const toastTimer = useRef(0);
  const say = useCallback((m: string) => {
    setToast(m);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 4000);
  }, []);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  /** 按上限挑出能加的：一次提问最多 6 个附件、其中图片最多 4 张；超出的忽略并提示 */
  const admit = useCallback(
    <T,>(items: T[], isImg: (t: T) => boolean): T[] => {
      let total = attsRef.current.length;
      let imgs = attsRef.current.filter((a) => (a.status === "loading" ? looksImage(a.name) : a.kind === "image")).length;
      const ok: T[] = [];
      for (const it of items) {
        const img = isImg(it);
        if (total >= MAX_ATTACH || (img && imgs >= MAX_IMAGES)) continue;
        total++;
        if (img) imgs++;
        ok.push(it);
      }
      if (ok.length < items.length) say(`一次最多 ${MAX_ATTACH} 个附件、其中图片最多 ${MAX_IMAGES} 张，多出的已忽略`);
      return ok;
    },
    [say],
  );
  const put = (next: Att[]) => {
    attsRef.current = next;
    setAtts(next);
  };

  const addPaths = useCallback(
    async (paths: string[]) => {
      const name = (p: string) => p.split("/").pop() ?? p;
      const take = admit(paths, (p) => looksImage(name(p)));
      if (!take.length) return;
      const holds: Att[] = take.map((p) => ({ id: ++attId.current, status: "loading", kind: looksImage(name(p)) ? "image" : "text", name: name(p) }));
      put([...attsRef.current, ...holds]);
      let res: AttachResult[] = [];
      try {
        res = await invoke<AttachResult[]>("ask_attach", { paths: take });
      } catch (e) {
        res = take.map((p) => ({ kind: "error", name: name(p), error: String(e) }));
      }
      const errs: string[] = [];
      let cur = attsRef.current;
      holds.forEach((h, i) => {
        const r = res[i];
        if (!cur.some((a) => a.id === h.id)) return; // 处理期间被用户删了
        if (!r || r.kind === "error") {
          errs.push(`${r?.name ?? h.name}：${r?.error ?? "处理失败"}`);
          cur = cur.filter((a) => a.id !== h.id);
        } else {
          const done: Att =
            r.kind === "image"
              ? { id: h.id, status: "ok", kind: "image", name: r.name, dataUrl: r.data_url }
              : { id: h.id, status: "ok", kind: "text", name: r.name, text: r.text ?? "", chars: r.chars, truncated: r.truncated };
          cur = cur.map((a) => (a.id === h.id ? done : a));
        }
      });
      put(cur);
      if (errs.length) say(errs.join("；"));
    },
    [admit, say],
  );

  const addImageFiles = useCallback(
    async (files: File[]) => {
      const take = admit(files, () => true);
      if (!take.length) return;
      const holds: Att[] = take.map((f, i) => ({ id: ++attId.current, status: "loading", kind: "image", name: f.name && f.name !== "image.png" ? f.name : `粘贴的图片 ${i + 1}.jpg` }));
      put([...attsRef.current, ...holds]);
      const errs: string[] = [];
      await Promise.all(
        take.map(async (f, i) => {
          try {
            const { dataUrl } = await compressImage(f);
            put(attsRef.current.map((a) => (a.id === holds[i].id ? { ...a, status: "ok", dataUrl } : a)));
          } catch {
            errs.push(holds[i].name);
            put(attsRef.current.filter((a) => a.id !== holds[i].id));
          }
        }),
      );
      if (errs.length) say(`${errs.join("、")}：读不出这张图片`);
    },
    [admit, say],
  );

  async function pickFiles() {
    setMenu(false);
    try {
      const sel = await openDialog({ multiple: true, filters: [{ name: "图片和文档", extensions: [...IMAGE_EXT, ...FILE_EXT] }] });
      const list = Array.isArray(sel) ? sel : sel ? [sel] : [];
      if (list.length) addPaths(list);
    } catch (e) {
      say(String(e));
    }
    focus();
  }

  // 把文件拖到窗口上：Tauri 给路径
  const configuredRef = useRef(false);
  configuredRef.current = configured;
  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        const t = e.payload.type;
        if (!activeRef.current || !configuredRef.current) return;
        if (t === "enter") setDrag(true);
        else if (t === "leave") setDrag(false);
        else if (t === "drop") {
          setDrag(false);
          addPaths(e.payload.paths);
        }
      })
      .then((f) => (dead ? f() : (off = f)))
      .catch(() => {});
    return () => {
      dead = true;
      off?.();
    };
  }, [addPaths]);

  // 「+」菜单：点外面关闭
  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => {
      if (!(e.target as Element).closest("[data-plus-menu],[data-plus-btn]")) setMenu(false);
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [menu]);

  // ---- 指令台位置的 FLIP：状态切换前（同步）记旧位置，切换后读新位置，从旧位置滑到 0 ----
  const markBar = () => {
    flipFrom.current = cardRef.current?.getBoundingClientRect().top ?? null;
  };
  useLayoutEffect(() => {
    const from = flipFrom.current;
    flipFrom.current = null;
    const wrap = wrapRef.current;
    const card = cardRef.current;
    if (from == null || !wrap || !card) return;
    flipAnim.current?.stop();
    // 位移始终留着（0 也写上）+ will-change 常驻：带毛玻璃的元素不在动画首尾新建/销毁合成层，WebKit 就不会重绘闪一下
    wrap.style.transform = "translateY(0px)";
    wrap.style.pointerEvents = "";
    const dy = from - card.getBoundingClientRect().top;
    if (Math.abs(dy) < 1 || reduced()) return;
    wrap.style.transform = `translateY(${dy}px)`; // 首帧 = 旧位置，视觉不动
    // 滑动期间指令台从静止的鼠标下面经过，按钮会被反复判成悬停/离开而闪：移动时关掉指令台的鼠标命中，到位后恢复
    wrap.style.pointerEvents = "none";
    flipAnim.current = animate(wrap, { y: [dy, 0] }, {
      duration: FLIP_MS / 1000,
      ease: motionTokens.mid.ease,
      onComplete: () => {
        wrap.style.transform = "translateY(0px)";
        wrap.style.pointerEvents = "";
      },
    });
  }, [hasTurns]);
  useEffect(
    () => () => {
      flipAnim.current?.stop();
      clearTimeout(helloTimer.current);
    },
    [],
  );

  function toBottom() {
    const el = scroller();
    follow.current = true;
    setAway(false);
    el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  async function start(question: string, sendAtts: Att[], retry?: Turn) {
    if (!retry && !hasTurns) markBar(); // 第一次发送：指令台从中间滑到底部
    const run = ++runRef.current;
    const id = retry?.id ?? ++idRef.current;
    if (retry) history.current = history.current.slice(0, retry.histLen);
    const base = history.current;
    const userMsg = { role: "user" as const, content: buildContent(question, sendAtts), timestamp: Date.now() };
    const fresh: Turn = { id, question, atts: sendAtts, status: "streaming", text: "", steps: [], sources: [], histLen: base.length };
    setTurns((t) => (retry ? t.map((x) => (x.id === id ? fresh : x)) : [...t, fresh]));
    follow.current = true;
    setAway(false);

    const patch = (fn: (t: Turn) => Turn) => setTurns((ts) => ts.map((x) => (x.id === id ? fn(x) : x)));
    // 思考和文字增量按帧合并成一次更新，避免每个字都重排；顺序保持
    const queue: { ev: AskEvent; at: number }[] = [];
    let raf = 0;
    const flush = () => {
      raf = 0;
      const items = queue.splice(0);
      if (items.length) patch((t) => items.reduce((acc, it) => apply(acc, it.ev, it.at), t));
    };

    const onEvent = (ev: AskEvent) => {
      if (run !== runRef.current) return;
      if (ev.type === "done") history.current = [...base, userMsg, ...ev.messages];
      queue.push({ ev, at: Date.now() });
      if (ev.type === "done" || ev.type === "error" || ev.type === "stopped") {
        cancelAnimationFrame(raf);
        flush();
      } else if (!raf) raf = requestAnimationFrame(flush);
    };
    try {
      await askSend({ history: base, user: userMsg, webSearch: hasSearch && webOn, makeFiles: filesOn, onEvent });
    } catch (e) {
      if (run === runRef.current) {
        queue.push({ ev: { type: "error", message: String(e) }, at: Date.now() });
        cancelAnimationFrame(raf);
        flush();
      }
    }
  }

  function send() {
    const q = input.trim();
    const ready = atts.filter((a) => a.status === "ok");
    if ((!q && !ready.length) || busy || !configured || fadingRef.current) return;
    if (atts.some((a) => a.status === "loading")) return; // 附件还在处理
    setInput("");
    put([]);
    setMenu(false);
    start(q || "请看附件", ready);
  }

  // 菜单栏小窗口发来的问题：配置读完、没有在回答时接着当前对话发送；没配置好就放进输入框
  const [askTick, setAskTick] = useState(0);
  useEffect(() => onPendingAsk(() => setAskTick((t) => t + 1)), []);
  useEffect(() => {
    if (!cfg || busy || fadingRef.current) return;
    const q = takePendingAsk();
    if (!q) return;
    if (!configured) {
      setInput(q);
      return;
    }
    start(q, []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askTick, cfg, busy]);

  function stop() {
    askStop();
  }

  /** 新问题：先让对话淡出，再清空、归零滚动、切到空状态，同一帧开始 FLIP；标题和提示词在指令台到位前 100ms 淡入 */
  function reset() {
    if (fadingRef.current) return;
    if (busy) {
      runRef.current++; // 旧请求的后续事件作废
      stop();
    }
    history.current = [];
    area.current?.blur(); // 一开始就退出聚焦：聚焦描边在对话淡出阶段淡掉，滑动过程中输入栏是静止的未聚焦样子
    follow.current = false; // 淡出期间不滚动
    fadingRef.current = true;
    setFading(true);
    setAway(false);
    setInput("");
    put([]);
    setMenu(false);
    clearTimeout(helloTimer.current);
    setHelloOn(false);
    window.setTimeout(
      () => {
        markBar();
        const el = scroller();
        if (el) el.scrollTop = 0;
        follow.current = true;
        setTurns([]);
        setGreeting((g) => pickGreeting(g));
        fadingRef.current = false;
        setFading(false);
        helloTimer.current = window.setTimeout(() => setHelloOn(true), reduced() ? 0 : FLIP_MS - 100);
        // 不自动重新聚焦：回到中间后保持未聚焦的样子，点一下输入框再开始输入
      },
      reduced() ? 0 : FADE_MS,
    );
  }

  // 上下文用量：最近一轮完成的回答里，最后一次请求的 prompt + 回复
  const ctx = (() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      const m = turns[i].meta;
      if (turns[i].status !== "done" || !m) continue;
      const c = m.context;
      const est = c ? c.system + c.tools + c.messages : 0;
      const used = m.promptLast != null ? m.promptLast + (m.completionLast ?? m.usage.completion_tokens ?? 0) : est;
      return used > 0 ? { used, parts: c } : null;
    }
    return null;
  })();
  const hasText = !!input.trim() || atts.some((a) => a.status === "ok");
  const searching = hasSearch && webOn;
  const placeholder = hasTurns ? "继续追问" : searching ? "问任何事，需要时会联网搜索" : "问任何事";
  const stripFade = `transition-opacity duration-[160ms] ease-standard`;
  // 底部的渐隐和底条不跟着指令台一起滑（会拖出一道色带）：「新问题」时在对话淡出阶段先消失；停靠到底部、滑动结束后再淡入
  const strip = { opacity: hasTurns && !fading ? 1 : 0, transitionDelay: hasTurns && !fading ? `${FLIP_MS}ms` : "0ms" };

  return (
    <MotionConfig reducedMotion="user">
      <div ref={root} data-ask-col-root className="relative flex min-h-[100vh] flex-col">
        {/* 对话列：顶部沿用其他页面的安全距离；「新问题」时先淡出 */}
        <div data-ask-col className={`${COLUMN} flex-1 pt-page-header`} style={{ opacity: fading ? 0 : 1, transition: fading ? `opacity ${FADE_MS}ms var(--ease)` : "none" }}>
          {turns.map((t, i) => (
            <TurnView key={t.id} turn={t} first={i === 0} last={i === turns.length - 1} onRetry={() => start(t.question, t.atts, t)} />
          ))}
          {/* 底部留白 = 指令台上方 48 的渐隐 + 8：滚到底时最后一条回答的数据胶囊落在渐隐区外面，不被染白 */}
          {hasTurns && <div className="h-[56px]" />}
        </div>

        {/* 指令台：空状态在 42% 处，提问后停靠底部。两种摆法之间用显式 FLIP 滑动（见上面的 markBar / useLayoutEffect），首尾帧就是两个静止位置 */}
        <div ref={wrapRef} className={`z-10 ${hasTurns ? "sticky bottom-0" : "absolute inset-x-0"}`} style={{ ...(hasTurns ? {} : { top: EMPTY_TOP }), willChange: "transform" }}>
          {/* 停靠时：上方 48 渐隐到页面底色，下方 20 实色（内容在指令台后面滑过） */}
          <div
            className={`pointer-events-none absolute inset-x-0 top-[-48px] h-[48px] ${stripFade}`}
            style={{ background: "linear-gradient(to bottom, rgb(var(--bg-rgb) / 0), rgb(var(--bg-rgb)))", ...strip }}
          />
          <div className={`pointer-events-none absolute inset-x-0 bottom-0 h-[20px] bg-bg ${stripFade}`} style={strip} />
          <div data-ask-col className={`${COLUMN} relative pb-[20px]`}>
            <div className="relative">
              {/* 空状态的邀请：提问后淡出；「新问题」回到空状态时在指令台到位前 100ms 开始淡入 */}
              <AnimatePresence>
                {!hasTurns && configured && helloOn && (
                  <motion.div key="hello" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={motionTokens.mid} className="pointer-events-none absolute inset-x-0 bottom-[calc(100%+24px)] text-center text-text" style={{ fontFamily: '"Songti SC", "STSong", "New York", Georgia, serif', fontSize: 34, lineHeight: "44px", fontWeight: 500 }}>
                    {greeting}
                  </motion.div>
                )}
              </AnimatePresence>

              <AnimatePresence>
                {away && hasTurns && (
                  <motion.button
                    key="down"
                    type="button"
                    aria-label="回到底部"
                    initial={{ opacity: 0, scale: 0.9 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.9 }}
                    transition={motionTokens.fast}
                    onClick={toBottom}
                    className="absolute bottom-[calc(100%+12px)] right-0 flex h-[28px] w-[28px] items-center justify-center rounded-full bg-bg text-text-2 shadow-[0_0_0_0.5px_var(--line),0_4px_12px_rgba(0,0,0,0.12)] hover:text-text"
                  >
                    <ArrowDown size={14} />
                  </motion.button>
                )}
              </AnimatePresence>

              <AnimatePresence>
                {toast && (
                  <motion.div key="toast" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={motionTokens.fast} className="pointer-events-none absolute bottom-[calc(100%+12px)] left-0 right-[44px] truncate text-[13px] leading-[28px] text-text-2">
                    {toast}
                  </motion.div>
                )}
              </AnimatePresence>

              {!cfg ? (
                <div style={{ height: BAR_H }} />
              ) : configured ? (
                <div
                  ref={cardRef}
                  data-ask-bar
                  // 指令台里的按钮按下时不抢输入框的焦点：聚焦描边不会在点「新问题」、按钮消失、FLIP 过程中灭了又亮
                  onMouseDown={(e) => {
                    if ((e.target as HTMLElement).closest("button")) e.preventDefault();
                  }}
                  className={`group/bar relative rounded-[20px] ${barShadow}`}
                  style={{ transform: drag ? "scale(1.01)" : "scale(1)", transition: "transform 200ms var(--ease)" }}
                >
                  <PlusMenu open={menu} onPick={pickFiles} filesOn={filesOn} onToggleFiles={() => setFilesOn((v) => !v)} />
                  <FocusLayers drag={drag} />
                  {(() => {
                    const barBody = (
                      <>
                    <AttachStrip atts={atts} onRemove={(id) => put(attsRef.current.filter((a) => a.id !== id))} />
                    <div className="relative">
                    {/* 占位文字是叠在输入框上的自绘层：换文案时新旧两句交叉淡化，不跳 */}
                    <div className="pointer-events-none absolute inset-0 overflow-hidden">
                      <AnimatePresence initial={false}>
                        {!input && (
                          <motion.div key={placeholder} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease: motionTokens.mid.ease }} className="absolute inset-x-0 top-0 truncate text-[16px] leading-[24px] text-text-3">
                            {placeholder}
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                    <textarea
                      ref={area}
                      rows={1}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onPaste={(e) => {
                        const imgs = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
                        if (!imgs.length) return;
                        e.preventDefault();
                        addImageFiles(imgs);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                          e.preventDefault();
                          send();
                        }
                      }}
                      spellCheck={false}
                      onScroll={edgeFade}
                      className="relative block w-full select-text resize-none bg-transparent text-[16px] leading-[24px] text-text outline-none"
                      style={{ WebkitMaskImage: fade, maskImage: fade }}
                    />
                    </div>
                    <div className="mt-[10px] flex h-[32px] items-center gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-[8px]">
                        <button
                          type="button"
                          data-plus-btn
                          title="添加文件或图片"
                          aria-label="添加文件或图片"
                          onClick={() => setMenu((m) => !m)}
                          className={`${iconBtn} shrink-0 text-text-2`}
                        >
                          <Plus size={18} />
                        </button>
                        {hasSearch && <OnPill icon={<Globe size={16} />} label="联网搜索" on={webOn} onClick={() => setWebOn((v) => !v)} title={webOn ? "联网搜索已开启" : "联网搜索已关闭"} />}
                      </div>
                      <AnimatePresence initial={false}>
                        {ctx && cfg && (
                          <motion.span key="ctx" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={motionTokens.fast}>
                            <ContextPill used={ctx.used} windowSize={cfg.context_window} parts={ctx.parts} />
                          </motion.span>
                        )}
                      </AnimatePresence>
                      <AnimatePresence initial={false}>
                        {hasTurns && (
                          <motion.span key="new" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={motionTokens.fast} className="group/tip relative">
                            <button type="button" aria-label="新问题" onClick={reset} className={`${iconBtn} text-text-2 hover:text-text`}>
                              <RotateCcw size={15} />
                            </button>
                            <span className="pointer-events-none absolute bottom-[calc(100%+6px)] left-1/2 -translate-x-1/2 whitespace-nowrap rounded-[6px] bg-text px-2 py-[2px] text-[12px] leading-[18px] text-bg opacity-0 transition-opacity duration-fast ease-standard group-hover/tip:opacity-100">
                              新问题
                            </span>
                          </motion.span>
                        )}
                      </AnimatePresence>
                      <button
                        type="button"
                        aria-label={busy ? "停止" : "发送"}
                        onClick={busy ? stop : send}
                        className="relative h-[28px] w-[28px] shrink-0 rounded-full"
                      >
                        {/* 空 / 有内容：圆底 + 箭头，颜色交叉过渡 */}
                        <span
                          className="absolute inset-0 flex items-center justify-center rounded-full transition-[background-color,color,opacity] duration-fast ease-standard"
                          style={{
                            backgroundColor: hasText ? "var(--accent)" : "var(--fill-selected)",
                            color: hasText ? "#fff" : "var(--text-3)",
                            opacity: busy ? 0 : 1,
                          }}
                        >
                          <ArrowUp size={15} strokeWidth={2.2} />
                        </span>
                        {/* 生成中：灰底圆 + 正文色小方块（停止），不用强调色 */}
                        <span className="absolute inset-0 flex items-center justify-center rounded-full bg-fill-selected transition-opacity duration-fast ease-standard" style={{ opacity: busy ? 1 : 0 }}>
                          <span className="h-[9px] w-[9px] rounded-[2px] bg-text" />
                        </span>
                      </button>
                    </div>
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[color-mix(in_srgb,var(--bg)_70%,transparent)] text-[15px] font-medium text-accent transition-opacity duration-[200ms] ease-standard" style={{ opacity: drag ? 1 : 0 }}>
                      松开以添加
                    </div>
                      </>
                    );
                    return isWindows() ? (
                      <div className="relative overflow-hidden rounded-[20px] px-4 py-[14px]" style={winBarStyle}>
                        {barBody}
                      </div>
                    ) : (
                      <Squircle key={scheme} radius={BAR_RADIUS} rim className="px-4 py-[14px]" style={glass}>
                        {barBody}
                      </Squircle>
                    );
                  })()}
                </div>
              ) : (
                <div className={`rounded-[20px] ${barShadow}`}>
                  {isWindows() ? (
                    <div className="flex items-center gap-3 rounded-[20px] px-4 py-[14px]" style={winBarStyle}>
                      <span className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full bg-fill-selected text-text-2">
                        <Sparkles size={16} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[15px] font-semibold leading-[20px] text-text">还没有配置模型服务</div>
                        <div className="truncate text-[13px] leading-[18px] text-text-2">在设置里填写接口地址、API Key 和模型</div>
                      </div>
                      <Button variant="primary" onClick={() => emit("navigate", "settings")}>
                        去设置
                      </Button>
                    </div>
                  ) : (
                    <Squircle key={scheme} radius={BAR_RADIUS} rim className="flex items-center gap-3 px-4 py-[14px]" style={glass}>
                      <span className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full bg-fill-selected text-text-2">
                        <Sparkles size={16} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[15px] font-semibold leading-[20px] text-text">还没有配置模型服务</div>
                        <div className="truncate text-[13px] leading-[18px] text-text-2">在设置里填写接口地址、API Key 和模型</div>
                      </div>
                      <Button variant="primary" onClick={() => emit("navigate", "settings")}>
                        去设置
                      </Button>
                    </Squircle>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </MotionConfig>
  );
}
