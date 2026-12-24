// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-11-15 指定
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { animate, AnimatePresence, motion, useAnimationControls, useMotionValueEvent, useReducedMotion, useSpring } from "motion/react";
import { Apple, ClipboardPaste, Monitor, XCircle } from "lucide-react";
import { getSvgPath } from "figma-squircle";
import Squircle from "../../ui/Squircle";
import { motionTokens } from "../../lib/motion";
import type { LicenseKind } from "./lib";

export type Glow = "software" | "credit" | "debit";
export interface TicketStamp {
  /** 已过兑换截止：琥珀单色、不流动 */
  expired?: boolean;
}

export interface TicketProps {
  kind: LicenseKind;
  /** 软件：天数；积分：带符号数值 */
  value: number;
  /** 积分小数位数（保留输入的小数） */
  decimals?: number;
  device?: string;
  exp: number | null;
  code: string | null;
  stamp?: TicketStamp | null;
  dim?: boolean;
  /** 授权码出现时是否做解码动画（签发时 true，验签只读时 false） */
  decode?: boolean;
  /** 每次签发 +1，触发盖章反馈 */
  stampKey?: number;
  /** 切换模式/方向时由外部 +1，触发扫光 */
  sweepKey?: number;
  /** 验签结果：从模糊淡入并上移，数字从 0 滚到目标，存根按位滑入 */
  reveal?: boolean;
}

const GLOWS: Record<Glow, { main: [string, number]; sub: [string, number] }> = {
  software: { main: ["94,92,230", 0.55], sub: ["100,210,255", 0.22] },
  credit: { main: ["0,199,190", 0.6], sub: ["100,230,200", 0.24] },
  debit: { main: ["255,69,58", 0.5], sub: ["255,55,95", 0.2] },
};
const blobBg = (rgb: string, a: number) =>
  `radial-gradient(closest-side, rgba(${rgb},${a}) 0%, rgba(${rgb},${(a * 0.55).toFixed(3)}) 35%, rgba(${rgb},${(a * 0.15).toFixed(3)}) 70%, rgba(${rgb},0) 100%)`;

/** 一种类型的整层打光：主光右上、副光左下，持续漂移；圆形渐变在各自盒子边界前已淡到透明。 */
function GlowLayer({ glow, reduced }: { glow: Glow; reduced: boolean }) {
  const g = GLOWS[glow];
  const drift = (dur: number, sign: 1 | -1, breathe: boolean) =>
    reduced
      ? undefined
      : {
          x: [-24 * sign, 24 * sign],
          y: [24 * sign, -24 * sign],
          ...(breathe ? { opacity: [1, 0.85] } : {}),
          transition: { duration: dur, ease: "easeInOut" as const, repeat: Infinity, repeatType: "reverse" as const },
        };
  return (
    <motion.div
      className="pointer-events-none absolute inset-0"
      initial={reduced ? { opacity: 0 } : { opacity: 0, x: 40, y: -40 }}
      animate={{ opacity: 1, x: 0, y: 0 }}
      exit={{ opacity: 0, transition: { duration: 0.5 } }}
      transition={{ duration: 0.5, ease: [0.2, 0, 0, 1] }}
    >
      <motion.div
        className="absolute"
        style={{ width: 680, height: 680, right: -340, top: -340, background: blobBg(g.main[0], g.main[1]), willChange: "transform" }}
        animate={drift(9, 1, false)}
      />
      <motion.div
        className="absolute"
        style={{ width: 520, height: 520, left: -260, bottom: -260, background: blobBg(g.sub[0], g.sub[1]), willChange: "transform" }}
        animate={drift(11, -1, true)}
      />
      <div
        className="absolute left-0 right-0 top-0"
        style={{ height: 1, background: `linear-gradient(90deg, transparent, rgba(${g.main[0]},.6) 75%, transparent)` }}
      />
    </motion.div>
  );
}
const MAIN = 0.72;
const MAIN_PCT = MAIN * 100;
/** 打孔缺口：在 72% 处顶/底各挖半径 10px 的半圆，作用在承载全部内容的一层，缺口随倾斜一起动。 */
const PUNCH_MASK: CSSProperties = {
  WebkitMaskImage: `radial-gradient(circle at ${MAIN_PCT}% 0, transparent 10px, #000 10.5px), radial-gradient(circle at ${MAIN_PCT}% 100%, transparent 10px, #000 10.5px)`,
  WebkitMaskComposite: "source-in",
  maskImage: `radial-gradient(circle at ${MAIN_PCT}% 0, transparent 10px, #000 10.5px), radial-gradient(circle at ${MAIN_PCT}% 100%, transparent 10px, #000 10.5px)`,
  maskComposite: "intersect",
};
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function fmtNum(n: number, decimals: number, signed: boolean) {
  const s = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return signed ? `${n < 0 ? "−" : "+"}${s}` : s;
}

/** 数值滚动：从旧值到新值，400ms，--ease 曲线；减少动态效果时直接跳。 */
function RollingNumber({ value, decimals, signed, reduced, from: start }: { value: number; decimals: number; signed: boolean; reduced: boolean; from?: number }) {
  const [shown, setShown] = useState(start ?? value);
  const prev = useRef(start ?? value);
  useEffect(() => {
    const from = prev.current;
    prev.current = value;
    if (reduced || from === value) {
      setShown(value);
      return;
    }
    const ctl = animate(from, value, { duration: 0.4, ease: motionTokens.mid.ease, onUpdate: setShown });
    return () => ctl.stop();
  }, [value, reduced]);
  // 符号以目标值为准，避免滚动经过 0 时正负闪烁
  const text = fmtNum(shown, decimals, false);
  const sign = signed ? (value < 0 ? "−" : "+") : "";
  return <>{sign}{text}</>;
}

/** 按位纵向滑动替换：字符变化时旧字符上滑出、新字符从下滑入，400ms，曲线同主数字。 */
function SlideText({ text, lineHeight, reduced, enter = false }: { text: string; lineHeight: number; reduced: boolean; enter?: boolean }) {
  if (reduced) return <>{text}</>;
  return (
    <span className="inline-flex items-center" style={{ height: lineHeight, fontFamily: "var(--font-num)", fontVariantNumeric: "tabular-nums" }}>
      {text.split("").map((ch, i) => (
        <span key={i} className="relative inline-flex items-center justify-center overflow-hidden" style={{ height: lineHeight, lineHeight: `${lineHeight}px` }}>
          <AnimatePresence mode="popLayout" initial={enter}>
            <motion.span
              key={ch}
              className="inline-block"
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "-100%" }}
              transition={{ duration: 0.4, ease: motionTokens.mid.ease, delay: enter ? 0.1 + i * 0.03 : 0 }}
            >
              {ch}
            </motion.span>
          </AnimatePresence>
        </span>
      ))}
    </span>
  );
}

/** 授权码单行中间省略；出现时从左到右逐字符解码（600ms）。 */
function CodeLine({ code, decode, reduced }: { code: string; decode: boolean; reduced: boolean }) {
  const [text, setText] = useState(code);
  useEffect(() => {
    if (!decode || reduced) {
      setText(code);
      return;
    }
    const n = code.length;
    const start = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min((now - start) / 600, 1);
      const fixed = Math.floor(t * n);
      let s = code.slice(0, fixed);
      for (let i = fixed; i < n; i++) s += code[i] === "." ? "." : B64[Math.floor(Math.random() * 64)];
      setText(s);
      if (t < 1) raf = requestAnimationFrame(tick);
      else setText(code);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [code, decode, reduced]);
  const tail = 12;
  return (
    <span className="flex min-w-0 flex-1 font-mono" style={{ fontSize: 12, color: "rgba(255,255,255,.85)" }}>
      <span className="min-w-0 overflow-hidden whitespace-nowrap" style={{ textOverflow: "ellipsis", flex: "0 1 auto" }}>{text.slice(0, -tail)}</span>
      <span className="shrink-0 whitespace-nowrap">{text.slice(-tail)}</span>
    </span>
  );
}

function ellipsisDevice(d: string) {
  return d.length > 20 ? `${d.slice(0, 13)}…${d.slice(-4)}` : d;
}

function stubInfo(exp: number | null) {
  if (exp == null) return { date: "--/--", time: "--:--" };
  const d = new Date(exp);
  const p = (n: number) => String(n).padStart(2, "0");
  return { date: `${p(d.getMonth() + 1)}/${p(d.getDate())}`, time: `${p(d.getHours())}:${p(d.getMinutes())}` };
}

/** 玫瑰花饰：24 个椭圆各转 15°，加外圆；作为 CSS mask 用的 data URI（WebKit 对 mask-image: url(#id) 不可靠）。 */
const ROSETTE_URI = (() => {
  const els = Array.from({ length: 24 }, (_, i) => `<ellipse cx='20' cy='20' rx='17' ry='7' transform='rotate(${i * 15} 20 20)'/>`).join("");
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40' fill='none' stroke='#000' stroke-width='0.6'>${els}<circle cx='20' cy='20' r='19'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
})();
/** 同色系全息：只在票据自身色相内流动（用户 2026-11-15 选定方案 B）。 */
const HOLO_GRADIENTS: Record<Glow, string> = {
  software: "#7d7aff, #a5a3ff, #7fd4ff, #a5a3ff, #7d7aff",
  credit: "#2fd4c0, #8ff0dc, #d6fff5, #8ff0dc, #2fd4c0",
  debit: "#ff6961, #ff9d96, #ffc9c4, #ff9d96, #ff6961",
};
const AMBER_GRADIENT = "#ff9f0a, #ffcc66, #ff9f0a";
const HOLO_EASE = "cubic-bezier(.2,0,0,1)";

/** 全息验证徽记：矢量玫瑰花饰做 mask 罩在 conic 渐变上；中心圆与对勾是独立 SVG；文字不做任何缩放/旋转。 */
function HoloBadge({ expired, reduced, glow }: { expired: boolean; reduced: boolean; glow: Glow }) {
  const rosette: CSSProperties = {
    position: "absolute",
    inset: 0,
    background: expired
      ? `conic-gradient(from 0deg, ${AMBER_GRADIENT})`
      : `conic-gradient(from calc(var(--holo-angle) + var(--holo-off, 0deg)), ${HOLO_GRADIENTS[glow]})`,
    WebkitMaskImage: ROSETTE_URI,
    maskImage: ROSETTE_URI,
    WebkitMaskSize: "40px 40px",
    maskSize: "40px 40px",
    WebkitMaskRepeat: "no-repeat",
    maskRepeat: "no-repeat",
    animation: expired || reduced ? undefined : "holo-flow 8s linear infinite",
  };
  const reveal: CSSProperties = reduced
    ? { position: "absolute", inset: 0 }
    : {
        position: "absolute",
        inset: 0,
        WebkitMaskImage: "conic-gradient(from 0deg, #000 calc(var(--holo-reveal) - 25deg), transparent var(--holo-reveal))",
        maskImage: "conic-gradient(from 0deg, #000 calc(var(--holo-reveal) - 25deg), transparent var(--holo-reveal))",
        animation: `holo-draw 900ms ${HOLO_EASE} forwards`,
      };
  const fadeIn = reduced ? { initial: false as const } : { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: 0.2, delay: 0.4 } };
  return (
    <div className="pointer-events-none flex flex-col items-center" style={{ width: "100%" }}>
      <div className="relative" style={{ width: 40, height: 40 }}>
        <div style={reveal}>
          <div style={rosette} />
        </div>
        <motion.svg className="absolute inset-0" width={40} height={40} viewBox="0 0 40 40" {...fadeIn}>
          <circle cx="20" cy="20" r="8" fill="rgba(255,255,255,.92)" />
          <motion.path
            d="M15.8 20.2 L18.8 23 L24.2 17.2"
            fill="none"
            stroke="#1d1d1f"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={reduced ? false : { pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={{ duration: 0.25, delay: 0.4, ease: "easeOut" }}
          />
        </motion.svg>
      </div>
      <motion.div
        style={{
          marginTop: 6,
          fontSize: 10,
          fontWeight: 600,
          letterSpacing: expired ? ".02em" : ".08em",
          lineHeight: "14px",
          whiteSpace: "nowrap",
          color: expired ? "#ffb340" : "rgba(255,255,255,.55)",
        }}
        initial={reduced ? false : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, delay: reduced ? 0 : 0.8, ease: [0.2, 0, 0, 1] }}
      >
        {expired ? "已过兑换截止" : "ED25519 已验证"}
      </motion.div>
    </div>
  );
}

export default function Ticket(props: TicketProps) {
  const { kind, value, decimals = 0, device = "", exp, code, stamp, dim, decode = false, stampKey = 0, sweepKey = 0, reveal = false } = props;
  const reduced = !!useReducedMotion();
  const glow: Glow = kind === "software" ? "software" : value < 0 ? "debit" : "credit";

  // 倾斜
  const rx = useSpring(0, { stiffness: 220, damping: 22 });
  const ry = useSpring(0, { stiffness: 220, damping: 22 });
  function onMove(e: React.MouseEvent<HTMLDivElement>) {
    if (reduced) return;
    const r = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width - 0.5;
    const py = (e.clientY - r.top) / r.height - 0.5;
    ry.set(px * 6);
    rx.set(-py * 6);
  }
  function onLeave() {
    rx.set(0);
    ry.set(0);
  }
  // 全息角度随倾斜联动：ry ∈ ±3 → ±60deg；直接写 CSS 变量，不触发 React 渲染
  const rootRef = useRef<HTMLDivElement>(null);
  useMotionValueEvent(ry, "change", (v) => rootRef.current?.style.setProperty("--holo-off", `${(v * 20).toFixed(2)}deg`));

  // 签发时轻微下压；扫光每次触发用新 key 重新挂载
  const pulse = useAnimationControls();
  const boxRef = useRef<HTMLDivElement>(null);
  const [sweep, setSweep] = useState<{ n: number; w: number }>({ n: 0, w: 0 });
  const firstSweep = useRef(true);
  useEffect(() => {
    if (firstSweep.current) {
      firstSweep.current = false;
      return;
    }
    if (reduced) return;
    setSweep((s) => ({ n: s.n + 1, w: boxRef.current?.offsetWidth ?? 600 }));
  }, [sweepKey, stampKey, glow, reduced]);
  useEffect(() => {
    if (!stampKey || reduced) return;
    // 不再对含文字的票据做缩放：WebKit 会按缩放后的尺寸栅格化，文字短暂发糊。
  }, [stampKey, reduced, pulse]);
  // 外圈描边（深色模式 1px 内描边）：自行生成 squircle 路径
  const [path, setPath] = useState("");
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (el.offsetWidth > 0) setPath(getSvgPath({ width: el.offsetWidth, height: el.offsetHeight, cornerRadius: 22, cornerSmoothing: 0.6 }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const stub = stubInfo(exp);
  const mac = /^WO-MAC-/i.test(device);
  const win = /^WO-WIN-/i.test(device);
  const PlatformIcon = mac ? Apple : win ? Monitor : null;

  return (
    <motion.div
      ref={rootRef}
      onMouseMove={onMove}
      onMouseLeave={onLeave}
      style={{ perspective: 900 }}
      initial={reveal && !reduced ? { opacity: 0, y: 8, filter: "blur(6px)" } : false}
      animate={reveal && !reduced ? { opacity: 1, y: 0, filter: "blur(0px)" } : undefined}
      transition={{ duration: 0.32, ease: [0.2, 0, 0, 1] }}
      // 动画结束后彻底移除 filter，避免整层被栅格化导致 2x 屏发糊
      onAnimationComplete={() => { if (rootRef.current) rootRef.current.style.filter = "none"; }}
    >
      <motion.div animate={pulse} style={{ rotateX: rx, rotateY: ry, transformPerspective: 900 }}>
        <Squircle
          radius={22}
          style={{ height: 216, color: "#fff" }}
        >
          {/* 深色背景必须画在带 mask 的这一层上：此前画在外层 Squircle 上，缺口处被它填满，露出深色鼓包 */}
          <div
            ref={boxRef}
            className="absolute inset-0 overflow-hidden"
            style={{ ...PUNCH_MASK, background: "linear-gradient(135deg, #1d1d1f 0%, #2a2a31 100%)" }}
          >
            <AnimatePresence initial={false}>
              <GlowLayer key={glow} glow={glow} reduced={reduced} />
            </AnimatePresence>
            {/* 深色模式内描边 */}
            {path && (
              <svg className="pointer-events-none absolute inset-0 hidden dark:block" width="100%" height="100%">
                <path d={path} fill="none" stroke="rgba(255,255,255,.08)" strokeWidth={2} />
              </svg>
            )}

            {/* 主区 */}
            <div className="absolute left-0 top-0 flex h-full flex-col" style={{ width: `${MAIN * 100}%`, padding: 28 }}>
              <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: ".08em", color: "rgba(255,255,255,.5)", lineHeight: "14px" }}>
                {kind === "software" ? "WHALE-A1 · 软件激活" : "WHALE-L1 · 积分兑换"}
              </div>
              <div
                className="flex items-baseline"
                style={{ marginTop: 8, opacity: dim ? 0.5 : 1, transition: "opacity 250ms var(--ease)" }}
              >
                <span style={{ fontFamily: "var(--font-num)", fontSize: 64, fontWeight: 700, lineHeight: "68px", letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums" }}>
                  <RollingNumber value={value} decimals={kind === "software" ? 0 : decimals} signed={kind === "credits"} reduced={reduced} from={reveal && !reduced ? 0 : undefined} />
                </span>
                <span style={{ fontSize: 22, fontWeight: 500, color: "rgba(255,255,255,.6)", marginLeft: 6 }}>
                  {kind === "software" ? "天" : "积分"}
                </span>
              </div>
              <div className="flex items-center" style={{ fontSize: 13, lineHeight: "18px", color: "rgba(255,255,255,.6)", gap: 6, marginTop: 2 }}>
                {kind === "software" ? (
                  <>
                    {PlatformIcon && <PlatformIcon size={13} strokeWidth={2} />}
                    <span className="font-mono" style={{ fontSize: 13 }}>{device ? ellipsisDevice(device) : "等待绑定设备"}</span>
                  </>
                ) : (
                  <span>{value < 0 ? "从账户余额扣减" : "充值到账户余额"}</span>
                )}
              </div>
              <div className="mt-auto flex items-center" style={{ gap: 10, minHeight: 18 }}>
                {code ? (
                  <>
                    <CodeLine code={code} decode={decode} reduced={reduced} />
                  </>
                ) : (
                  <motion.span
                    className="font-mono"
                    style={{
                      fontSize: 12,
                      color: "rgba(255,255,255,.35)",
                      ...(reduced
                        ? {}
                        : {
                            backgroundImage: "linear-gradient(90deg, rgba(255,255,255,.35) 0%, rgba(255,255,255,.35) 40%, rgba(255,255,255,.75) 50%, rgba(255,255,255,.35) 60%, rgba(255,255,255,.35) 100%)",
                            backgroundSize: "250% 100%",
                            WebkitBackgroundClip: "text",
                            backgroundClip: "text",
                            WebkitTextFillColor: "transparent",
                          }),
                    }}
                    animate={reduced ? undefined : { backgroundPositionX: ["125%", "-125%"] }}
                    transition={{ duration: 2.4, repeat: Infinity, ease: "linear" }}
                  >
                    签发后在此生成授权码
                  </motion.span>
                )}
              </div>
            </div>

            {/* 打孔分隔 */}
            <div
              className="absolute"
              style={{
                left: `${MAIN * 100}%`,
                top: 10,
                bottom: 10,
                width: 1,
                backgroundImage: "repeating-linear-gradient(to bottom, rgba(255,255,255,.18) 0 4px, transparent 4px 8px)",
              }}
            />
            {/* 存根：徽记组（40+6+14=60）与信息块（64）间距 12，整体在 216 高内垂直居中：徽记 top 40、信息 top 112；无徽记时信息块居中 top 76 */}
            <div className="absolute right-0 top-0 h-full" style={{ width: `${(1 - MAIN) * 100}%` }}>
              {stamp && (
                <div className="absolute left-0 right-0" style={{ top: 40 }}>
                  <HoloBadge key={code ?? "badge"} expired={!!stamp.expired} reduced={reduced} glow={glow} />
                </div>
              )}
              <div
                className="absolute left-0 right-0 flex flex-col items-center"
                style={{ top: stamp ? 112 : 76, gap: 2, transition: reduced ? "none" : "top 250ms var(--ease)" }}
              >
                <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: ".02em", color: "rgba(255,255,255,.5)", lineHeight: "14px" }}>兑换截止</span>
                <span style={{ fontSize: 22, fontWeight: 600, lineHeight: "28px", fontVariantNumeric: "tabular-nums" }}><SlideText text={stub.date} lineHeight={28} reduced={reduced} enter={reveal} /></span>
                <span style={{ fontSize: 13, color: "rgba(255,255,255,.6)", lineHeight: "18px", fontVariantNumeric: "tabular-nums" }}><SlideText text={stub.time} lineHeight={18} reduced={reduced} enter={reveal} /></span>
              </div>
            </div>

            {/* 扫光 */}
            {sweep.n > 0 && !reduced && (
              <motion.div
                key={sweep.n}
                className="pointer-events-none absolute inset-y-0 left-0"
                style={{
                  width: "60%",
                  filter: "blur(8px)",
                  background:
                    "linear-gradient(105deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0) 30%, rgba(255,255,255,0.16) 50%, rgba(255,255,255,0) 70%, rgba(255,255,255,0) 100%)",
                }}
                initial={{ x: -sweep.w * 0.6 - 24, opacity: 0 }}
                animate={{ x: sweep.w + 24, opacity: [0, 1, 1, 0] }}
                transition={{
                  x: { duration: 0.9, ease: [0.4, 0, 0.2, 1] },
                  opacity: { duration: 0.9, ease: [0.4, 0, 0.2, 1], times: [0, 0.15, 0.85, 1] },
                }}
              />
            )}
          </div>
        </Squircle>
      </motion.div>
    </motion.div>
  );
}

export type SlotPhase = "idle" | "invalid";

/** 验签的粘贴入口：与票据同尺寸、同圆角、同缺口；整块可点。 */
export function PasteSlot({
  phase,
  error,
  hint,
  shakeKey,
  onClick,
}: {
  phase: SlotPhase;
  error?: string;
  /** 临时替换副标题（失败色） */
  hint?: string | null;
  shakeKey: number;
  onClick: () => void;
}) {
  const reduced = !!useReducedMotion();
  const [hover, setHover] = useState(false);
  const shake = useAnimationControls();
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.offsetWidth, h: el.offsetHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (shakeKey > 0 && !reduced) void shake.start({ x: [0, -6, 6, -4, 4, 0], transition: { duration: 0.32 } });
  }, [shakeKey, reduced, shake]);

  const sw = 1.5;
  const dash =
    size.w > 0
      ? getSvgPath({ width: size.w - sw, height: size.h - sw, cornerRadius: 22 - sw / 2, cornerSmoothing: 0.6 })
      : "";
  const active = hover;
  const stroke =
    phase === "invalid"
      ? "color-mix(in srgb, var(--fail) 60%, transparent)"
      : active
        ? "color-mix(in srgb, var(--accent) 50%, transparent)"
        : "var(--line)";
  const fade = { duration: reduced ? 0 : 0.15 };

  return (
    <motion.div animate={shake}>
      <motion.button
        type="button"
        onClick={onClick}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
        whileTap={reduced ? undefined : { scale: 0.99 }}
        className="block w-full"
      >
        <Squircle radius={22} style={{ height: 216 }}>
          <div
            ref={boxRef}
            className="absolute inset-0 overflow-hidden"
            style={{ ...PUNCH_MASK, background: "var(--fill-search)" }}
          >
            <div
              className="absolute inset-0"
              style={{ background: "var(--fill-selected)", opacity: active ? 1 : 0, transition: "opacity 150ms var(--ease)" }}
            />
            {dash && (
              <svg className="pointer-events-none absolute inset-0" width={size.w} height={size.h}>
                <path
                  d={dash}
                  transform={`translate(${sw / 2} ${sw / 2})`}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={sw}
                  strokeDasharray="6 6"
                  style={{ transition: "stroke 150ms var(--ease)" }}
                />
              </svg>
            )}

            <AnimatePresence initial={false}>
              {phase === "idle" && (
                <motion.div
                  key="idle"
                  className="absolute inset-0 flex flex-col items-center justify-center"
                  style={{ gap: 8 }}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={fade}
                >
                  <ClipboardPaste
                    size={28}
                    color="var(--text-2)"
                    style={{ transform: `translateY(${active ? -2 : 0}px)`, transition: "transform 150ms var(--ease)" }}
                  />
                  <span style={{ fontSize: 17, fontWeight: 600, color: "var(--text)", lineHeight: "22px" }}>粘贴授权码</span>
                  <span style={{ fontSize: 13, color: hint ? "var(--fail)" : "var(--text-3)", lineHeight: "18px" }}>
                    {hint ?? "从剪贴板读取并自动验证"}
                  </span>
                </motion.div>
              )}
              {phase === "invalid" && (
                <motion.div
                  key="invalid"
                  className="absolute inset-0 flex flex-col items-center justify-center px-8 text-center"
                  style={{ gap: 8 }}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={fade}
                >
                  <XCircle size={28} color="var(--fail)" />
                  <span className="max-w-full break-words" style={{ fontSize: 15, fontWeight: 600, color: "var(--text)", lineHeight: "20px" }}>
                    {error}
                  </span>
                  <span style={{ fontSize: 13, color: hint ? "var(--fail)" : "var(--text-3)", lineHeight: "18px" }}>
                    {hint ?? "换一个授权码"}
                  </span>
                </motion.div>
              )}
            </AnimatePresence>

          </div>
        </Squircle>
      </motion.button>
    </motion.div>
  );
}
