// 回答下方的请求详情胶囊（用时、Token）和指令台里的上下文胶囊，以及它们的悬浮卡片。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { Database, Gauge } from "lucide-react";
import { motionTokens } from "../../lib/motion";
import type { ContextParts, Meta } from "./types";

export const fmtN = (n: number) => Math.round(n).toLocaleString("en-US");
const fmtS = (ms: number) => `${(ms / 1000).toFixed(1)} 秒`;
/** 6106 → 6.1K，1000000 → 1M */
export function fmtK(n: number): string {
  const f = (v: number, u: string) => `${v.toFixed(1).replace(/\.0$/, "")}${u}`;
  if (n >= 1_000_000) return f(n / 1_000_000, "M");
  if (n >= 1000) return f(n / 1000, "K");
  return String(Math.round(n));
}

const pillBase = "flex h-[26px] shrink-0 items-center gap-[6px] rounded-[8px] px-2 text-[13px] leading-[18px] tabular-nums transition-colors duration-fast ease-standard";
const pillFill = "bg-[color-mix(in_srgb,var(--fill-selected)_60%,transparent)] hover:bg-fill-selected";

// ---------- 悬浮卡片 ----------

/** 卡片本体：宽 300、圆角 14。放进 body（指令台的玻璃层有 clip-path，会裁掉里面的弹出层），按胶囊位置 fixed 定位在上方；靠近内容列边缘就收进去 */
function Card({ anchor, align, children }: { anchor: HTMLElement; align: "left" | "right"; children: ReactNode }) {
  // 卡片贴着自己的胶囊：胶囊上方 6，左（或右）边和胶囊对齐；和「+」菜单贴「+」按钮同一套摆法
  const bar = anchor.closest<HTMLElement>("[data-ask-bar]");
  const a = anchor.getBoundingClientRect();
  const col = anchor.closest<HTMLElement>("[data-ask-col]")?.getBoundingClientRect();
  const W = 300;
  let left = align === "left" ? a.left : a.right - W;
  if (col && !bar) left = Math.max(col.left + 32, Math.min(left, col.right - 32 - W));
  left = Math.max(8, Math.min(left, window.innerWidth - W - 8));
  return createPortal(
    <div className="fixed z-[60] pb-[6px]" style={{ left, bottom: window.innerHeight - a.top }}>
      <motion.div
        data-ask-card
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: 4 }}
        transition={motionTokens.fast}
        className="w-[300px] select-none rounded-[14px] px-[16px] py-[12px] text-left"
        style={{
          background: "color-mix(in srgb, var(--bg) 92%, transparent)",
          backdropFilter: "blur(24px) saturate(180%)",
          WebkitBackdropFilter: "blur(24px) saturate(180%)",
          boxShadow: "0 0 0 0.5px var(--line), 0 12px 40px rgba(0,0,0,0.12)",
        }}
      >
        {children}
      </motion.div>
    </div>,
    document.body,
  );
}

/** 同一时间只开一张卡片：新卡片打开时关掉上一张 */
let openCard: { id: number; close: () => void } | null = null;
let nextId = 1;

/** 点击弹出卡片（用户 2026-11-19 定：不悬停弹出）；再点胶囊或点别处收起 */
function Pop({ align = "left", card, children }: { align?: "left" | "right"; card: ReactNode; children: (p: { onClick: () => void }) => ReactNode }) {
  const [pinned, setPinned] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const id = useRef(0);
  if (!id.current) id.current = nextId++;
  useEffect(() => {
    if (!pinned) {
      if (openCard?.id === id.current) openCard = null;
      return;
    }
    if (openCard && openCard.id !== id.current) openCard.close();
    openCard = { id: id.current, close: () => setPinned(false) };
  }, [pinned]);
  useEffect(() => {
    if (!pinned) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Element;
      if (!ref.current?.contains(t) && !t.closest("[data-ask-card]")) setPinned(false);
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [pinned]);
  return (
    <span ref={ref} className="relative">
      {children({ onClick: () => setPinned((v) => !v) })}
      <AnimatePresence>
        {pinned && ref.current && (
          <Card key="card" anchor={ref.current} align={align}>
            {card}
          </Card>
        )}
      </AnimatePresence>
    </span>
  );
}

function Head({ icon, title, right }: { icon?: ReactNode; title: string; right?: string }) {
  return (
    <div className="flex items-center gap-2 text-[14px] leading-[20px]">
      {icon && <span className="flex shrink-0 text-text-2">{icon}</span>}
      <span className="min-w-0 flex-1 truncate font-semibold text-text">{title}</span>
      {right && <span className="shrink-0 font-bold tabular-nums text-text">{right}</span>}
    </div>
  );
}

const Divider = () => <div className="my-[8px] h-[0.5px] bg-line" />;

function Rows({ rows }: { rows: [string, string | null | undefined][] }) {
  return (
    <div className="flex flex-col gap-[2px]">
      {rows
        .filter((r): r is [string, string] => !!r[1])
        .map(([k, v]) => (
          <div key={k} className="flex items-center justify-between text-[13px] leading-[20px]">
            <span className="text-text-3">{k}</span>
            <span className="tabular-nums text-text">{v}</span>
          </div>
        ))}
    </div>
  );
}

// ---------- 回答下方的两个胶囊 ----------

export function MetaPills({ meta }: { meta: Meta }) {
  const u = meta.usage ?? {};
  const prompt = u.prompt_tokens;
  const completion = u.completion_tokens;
  const total = u.total_tokens ?? (prompt != null || completion != null ? (prompt ?? 0) + (completion ?? 0) : undefined);
  const cached = u.cached_tokens;
  return (
    <span className="flex min-w-0 items-center gap-[6px]">
      <Pop
        card={
          <>
            <Head icon={<Gauge size={14} />} title="请求统计" right={`${meta.rounds} 轮 ${meta.rounds + meta.toolCalls} 步`} />
            <Divider />
            <Rows
              rows={[
                ["模型用时", meta.modelMs != null ? fmtS(meta.modelMs) : null],
                ["工具用时", meta.toolCalls > 0 && meta.toolMs != null ? fmtS(meta.toolMs) : null],
                ["首字时间", meta.firstMs != null ? fmtS(meta.firstMs) : null],
                ["输出速度", meta.outputTps != null ? `${Math.round(meta.outputTps)} tok/s` : null],
              ]}
            />
          </>
        }
      >
        {(p) => (
          <button type="button" onClick={p.onClick} title={`模型 ${meta.model}`} className={`${pillBase} ${pillFill} text-text-2`}>
            <Gauge size={14} className="shrink-0" />
            <span>{fmtS(meta.ms)}</span>
            {meta.outputTps != null && <span className="ml-[4px] text-text-3">{Math.round(meta.outputTps)} tok/s</span>}
          </button>
        )}
      </Pop>
      {total != null && (
        <Pop
          card={
            <>
              <Head icon={<Database size={14} />} title="Token 用量" right={`${fmtN(total)} tok`} />
              <Divider />
              <Rows
                rows={[
                  ["缓存命中", cached != null && prompt ? `${Math.round((cached / prompt) * 100)}%` : null],
                  [cached != null ? "未缓存输入" : "输入", prompt != null ? fmtN(Math.max(0, prompt - (cached ?? 0))) : null],
                  ["缓存读取", cached != null ? fmtN(cached) : null],
                  ["输出", completion != null ? fmtN(completion) : null],
                  ["其中思考", u.reasoning_tokens ? fmtN(u.reasoning_tokens) : null],
                ]}
              />
            </>
          }
        >
          {(p) => (
            <button type="button" onClick={p.onClick} className={`${pillBase} ${pillFill} text-text-2`}>
              <Database size={14} className="shrink-0" />
              <span>{fmtK(total)} tok</span>
              {cached != null && prompt ? <span className="ml-[4px] text-text-3">缓存 {Math.round((cached / prompt) * 100)}%</span> : null}
            </button>
          )}
        </Pop>
      )}
    </span>
  );
}

export function StoppedPill() {
  return <span className={`${pillBase} ${pillFill.split(" ")[0]} text-text-3`}>已停止</span>;
}

// ---------- 指令台里的上下文胶囊 ----------

/** 估算值按比例缩放到真实已用 token，再分给三段 */
function split(parts: ContextParts | undefined, used: number): [number, number, number] {
  const sum = parts ? parts.system + parts.tools + parts.messages : 0;
  if (!parts || sum <= 0) return [0, 0, used];
  const k = used / sum;
  return [parts.system * k, parts.tools * k, parts.messages * k];
}

const R = 4.75; // 12 的环（13 号数字的字面高约 9–10，环比字略大一点即可）：1.5px 描边，外径 = 4.75×2 + 1.5 ≈ 11
const CIRC = 2 * Math.PI * R;

export function ContextPill({ used, windowSize, parts }: { used: number; windowSize: number; parts?: ContextParts }) {
  const frac = windowSize > 0 ? Math.min(1, used / windowSize) : 0;
  const pct = frac * 100;
  const label = pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;
  const hot = frac > 0.8;
  const [sys, tools, msgs] = split(parts, used);
  const seg = (n: number) => `${windowSize > 0 ? Math.min(100, (n / windowSize) * 100) : 0}%`;
  const legend: [string, number, string][] = [
    ["系统提示词", sys, "var(--text-3)"],
    ["工具定义", tools, "#a78bfa"],
    ["对话消息", msgs, "var(--accent)"],
  ];
  return (
    <Pop
      align="right"
      card={
        <>
          <div className="flex items-baseline justify-between gap-2 text-[14px] leading-[20px]">
            <span className="font-semibold text-text">上下文已用 {label}</span>
            <span className="shrink-0 tabular-nums text-text-2">
              ~{fmtK(used)} / {fmtK(windowSize)}
            </span>
          </div>
          <div className="mt-[8px] flex h-[6px] overflow-hidden rounded-[3px] bg-fill-selected">
            {legend.map(([k, n, c]) => (
              <span key={k} className="h-full shrink-0" style={{ width: seg(n), background: c }} />
            ))}
          </div>
          <div className="mt-[8px] flex flex-col gap-[2px]">
            {legend.map(([k, n, c]) => (
              <div key={k} className="flex items-center gap-2 text-[13px] leading-[20px]">
                <span className="h-[10px] w-[10px] shrink-0 rounded-[2px]" style={{ background: c }} />
                <span className="min-w-0 flex-1 text-text-3">{k}</span>
                <span className="tabular-nums text-text">~{fmtK(n)}</span>
              </div>
            ))}
          </div>
        </>
      }
    >
      {(p) => (
        <button type="button" onClick={p.onClick} aria-label="上下文用量" className={`${pillBase} text-text-2 hover:bg-fill-selected`}>
          {/* 数字的字面中心比行框中心低约 1px（中文字体的基线偏下），环跟着下移 1px 才看起来对齐 */}
          <svg width="12" height="12" viewBox="0 0 12 12" className="block shrink-0 -rotate-90" style={{ marginTop: 1 }}>
            <circle cx="6" cy="6" r={R} fill="none" strokeWidth="1.5" stroke="color-mix(in srgb, var(--text-3) 40%, transparent)" />
            <circle
              cx="6"
              cy="6"
              r={R}
              fill="none"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeDasharray={CIRC}
              strokeDashoffset={CIRC * (1 - frac)}
              style={{ stroke: hot ? "var(--warn)" : "var(--accent)", transition: "stroke-dashoffset 250ms var(--ease), stroke 200ms var(--ease)" }}
            />
          </svg>
          <span className="leading-[18px]">{label}</span>
        </button>
      )}
    </Pop>
  );
}
