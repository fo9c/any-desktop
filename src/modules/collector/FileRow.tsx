// 采集页面共用的文件列表（X、B 站、抖音都用这一套，长相统一）：
// 分割线下等高的行，每行「图标 | 名称 | 参数 | 大小」四列对齐；平时右侧只显示大小，
// 鼠标移到某一行，大小换成这一行的复制 / 保存（和画面上悬停出按钮是同一套逻辑）。
// 画质行：档位做成小胶囊，每个档位后面跟编码参数（如「4K HEVC」），当前下载的那档高亮；
// 默认不下、点了才下的高画质带下载图标和大小，4K 以上用淡金底标出。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDownToLine, Check, Copy, Loader2, Lock, SlidersHorizontal } from "lucide-react";
import { formatBytes } from "../../services";
import { fraction, type Progress } from "../x-collector/types";

type Phase = null | { kind: "copy" | "save"; phase: "busy" | "ok" | "err"; msg?: string };

function useAction(reset: string) {
  const [state, setState] = useState<Phase>(null);
  useEffect(() => setState(null), [reset]);
  useEffect(() => {
    if (state?.phase !== "ok") return;
    const t = setTimeout(() => setState(null), 2500);
    return () => clearTimeout(t);
  }, [state]);
  const run = async (kind: "copy" | "save", fn: () => Promise<unknown>) => {
    setState({ kind, phase: "busy" });
    try {
      const r = await fn();
      if (r === false) setState(null);
      else setState({ kind, phase: "ok" });
    } catch (e) {
      setState({ kind, phase: "err", msg: String(e) });
    }
  };
  return { state, run };
}

function IconButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-[26px] w-[26px] items-center justify-center rounded-full text-text-2 transition-[background-color,color,transform] duration-fast ease-standard hover:bg-fill-search hover:text-text active:scale-90 disabled:pointer-events-none"
    >
      {children}
    </button>
  );
}

/** 一行：右侧平时是大小，悬停（或正在执行 / 刚完成）时换成复制、保存 */
export function FileRow({
  icon,
  k,
  children,
  size,
  actions,
  scroll,
}: {
  icon: ReactNode;
  k: string;
  children: ReactNode;
  size?: string;
  actions?: { reset: string; copy: () => Promise<unknown>; save: () => Promise<unknown>; what: string };
  /** 内容放不下时单行横向滑动（画质档位多的时候），两端渐隐 */
  scroll?: boolean;
}) {
  const { state, run } = useAction(actions?.reset ?? "");
  const pinned = !!state && state.phase !== "err";
  const glyph = (kind: "copy" | "save") =>
    state?.kind === kind && state.phase === "busy" ? (
      <Loader2 size={14} className="animate-spin" />
    ) : state?.kind === kind && state.phase === "ok" ? (
      <Check size={14} className="text-[var(--ok)]" />
    ) : kind === "copy" ? (
      <Copy size={14} />
    ) : (
      <ArrowDownToLine size={14} />
    );
  return (
    <>
      <div className="group/row flex h-[32px] items-center gap-[10px] whitespace-nowrap text-body">
        <span className="flex w-[15px] shrink-0 justify-center text-text-3">{icon}</span>
        <span className="w-[36px] shrink-0 font-medium text-text">{k}</span>
        {scroll ? (
          <Strip>{children}</Strip>
        ) : (
          <div className="flex min-w-0 flex-1 select-text items-center gap-[6px] overflow-hidden tabular-nums text-text-2">{children}</div>
        )}
        <span className="relative flex h-[26px] min-w-[56px] shrink-0 items-center justify-end">
          {size && (
            <span
              className={`tabular-nums text-text-3 transition-opacity duration-fast ease-standard ${actions ? "group-hover/row:opacity-0" : ""} ${pinned ? "opacity-0" : ""}`}
            >
              {size}
            </span>
          )}
          {actions && (
            <span
              className={`absolute right-0 flex items-center gap-[2px] transition-opacity duration-fast ease-standard group-hover/row:opacity-100 ${
                pinned ? "opacity-100" : "opacity-0"
              }`}
            >
              <IconButton label={`复制${actions.what}`} onClick={() => run("copy", actions.copy)} disabled={state?.phase === "busy"}>
                {glyph("copy")}
              </IconButton>
              <IconButton label={`保存${actions.what}到下载`} onClick={() => run("save", actions.save)} disabled={state?.phase === "busy"}>
                {glyph("save")}
              </IconButton>
            </span>
          )}
        </span>
      </div>
      {state?.phase === "err" && (
        <div className="pb-[4px] pl-[61px] text-body" style={{ color: "var(--fail)" }}>
          {state.msg}
        </div>
      )}
    </>
  );
}


/** 单行横向滑动：放不下的那一端渐隐（不是生硬截断），滚到头渐隐消失；鼠标竖向滚轮也能横向滑 */
export function Strip({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ l: false, r: false });
  const update = () => {
    const el = ref.current;
    if (!el) return;
    setEdge({ l: el.scrollLeft > 1, r: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 });
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    // 只有放不下时才接管竖向滚轮，不影响页面上下滚动
    const wheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const max = el.scrollWidth - el.clientWidth;
      const next = Math.min(max, Math.max(0, el.scrollLeft + e.deltaY));
      if (next === el.scrollLeft) return;
      e.preventDefault();
      el.scrollLeft = next;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("wheel", wheel);
    };
  }, []);
  const fade = 28;
  const mask = `linear-gradient(to right, ${edge.l ? `transparent, #000 ${fade}px` : "#000, #000"}, ${edge.r ? `#000 calc(100% - ${fade}px), transparent` : "#000, #000"})`;
  return (
    <div
      ref={ref}
      onScroll={update}
      className={className ?? "xc-noscroll flex h-full min-w-0 flex-1 items-center gap-[6px] overflow-x-auto overscroll-x-contain tabular-nums text-text-2"}
      style={{ WebkitMaskImage: mask, maskImage: mask }}
    >
      {children}
    </div>
  );
}

/** 文件列表外框：分割线 + 上边距 */
export function FileSection({ children }: { children: ReactNode }) {
  return <div className="mt-[20px] border-t-hair border-line pt-[8px]">{children}</div>;
}

/** 可点的画质档位：下载图标 + 档位名 + 大小；gold（4K 以上）用淡金底标出。hover 只加深底色 */
function TierButton({ label, size, gold, disabled, onClick }: { label: string; size: string; gold?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      title={`下载 ${label}，约 ${size}`}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-[22px] shrink-0 items-center gap-[4px] rounded-full px-[8px] text-[12px] transition-[background-color,opacity] duration-mid ease-standard disabled:pointer-events-none disabled:opacity-50 ${
        gold ? "bg-gold-fill font-semibold text-gold hover:bg-gold-fill-hover" : "bg-fill-search text-text-2 hover:bg-[var(--line)]"
      }`}
    >
      <ArrowDownToLine size={11} strokeWidth={2.4} />
      {label}
      <span className={gold ? "font-medium opacity-70" : "text-text-3"}>{size}</span>
    </button>
  );
}

interface TierLike<S> {
  id: number;
  label: string;
  available: boolean;
  lock: string | null;
  codec?: string | null;
  stream?: S | null;
}

/** 画质行（YouTube、B 站共用）：默认那档和更高的可以点，点了换成这一档并保存；下载中当前档显示进度 */
export function TierRow<S extends { est_bytes: number }>({
  tiers,
  current,
  defaultMax,
  goldFrom,
  progress,
  busy,
  onPick,
}: {
  tiers: TierLike<S>[];
  current: number;
  /** 默认画质的上限，和 Rust 的 DEFAULT_TIER 一致 */
  defaultMax: number;
  /** 从哪一档开始算 4K 以上 */
  goldFrom: number;
  progress?: Progress;
  busy: boolean;
  onPick: (s: S) => void;
}) {
  const ready = tiers.filter((t) => t.stream);
  const base = (ready.find((t) => t.id <= defaultMax) ?? ready[ready.length - 1])?.id ?? Infinity;
  const working = !busy || progress?.stage === "done" ? undefined : progress?.stage === "convert" ? "合成中" : `${Math.round(fraction(progress) * 100)}%`;
  return (
    <FileRow scroll icon={<SlidersHorizontal size={14} />} k="画质">
      {tiers.map((t) => {
        const st = t.stream;
        return st && t.id >= base && t.id !== current ? (
          <TierButton key={t.id} label={t.label} size={formatBytes(st.est_bytes)} gold={t.id >= goldFrom} disabled={busy} onClick={() => onPick(st)} />
        ) : (
          <TierChip key={t.id} label={t.label} param={t.codec} current={t.id === current} lock={t.lock} working={t.id === current ? working : undefined} />
        );
      })}
    </FileRow>
  );
}

/** 画质档位胶囊：档位名 + 编码参数；当前下载的高亮打勾（正在下时转圈，编码换成进度），拿不到的带锁和原因 */
export function TierChip({ label, param, current, lock, working }: { label: string; param?: string | null; current?: boolean; lock?: string | null; working?: string }) {
  return (
    <span
      title={current ? "当前下载的画质" : lock ? `${label} ${lock}` : undefined}
      className={`flex h-[22px] shrink-0 items-center gap-[4px] rounded-full px-[8px] text-[12px] ${
        current ? "bg-[rgba(10,132,255,0.12)] font-semibold text-accent" : lock ? "bg-fill-search text-text-3" : "bg-fill-search text-text-2"
      }`}
    >
      {current && (working ? <Loader2 size={11} strokeWidth={2.6} className="animate-spin" /> : <Check size={11} strokeWidth={2.6} />)}
      {lock && <Lock size={10} strokeWidth={2.2} />}
      {label}
      {(working || param) && <span className={current ? "opacity-70" : "text-text-3"}>{working ?? param}</span>}
      {lock && <span>{lock}</span>}
    </span>
  );
}
