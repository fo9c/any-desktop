// 大图查看：像「预览」/ 快速查看那样从卡片里的位置展开，周围变暗模糊；再点一下缩回原位。
// 左右按钮和 ←/→ 键切换（用户 2026-11-16 指定）；图片先显示缩略图，原图就绪后无缝换上。
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { convertFileSrc } from "@tauri-apps/api/core";
import { motion, useReducedMotion } from "motion/react";
import { ArrowDownToLine, Check, ChevronLeft, ChevronRight, Copy, Layers, Loader2, Scissors, X } from "lucide-react";
import { navigateTo } from "../../lib/navigate";
import { setPendingImage, setPendingVideo } from "../../lib/pendingVideo";
import { LiveTextOverlay, LiveTextPill, hasActiveTextSelection, useLiveText } from "../../ui/LiveTextOverlay";
import type { Local, MediaItem, Post } from "./types";

const src = (p?: string | null) => (p ? (/^https?:/.test(p) ? p : convertFileSrc(p, "xcache")) : undefined);

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const PAD_X = 88; // 两侧留给切换按钮
const PAD_TOP = 56; // 避开窗口红绿灯
const PAD_BOTTOM = 40;

/** 按原比例放进窗口；小图最多放大到 480 宽，不糊成一片 */
function fit(m: MediaItem, vw: number, vh: number): Box {
  const r = m.orig_w / Math.max(m.orig_h, 1) || 1;
  const maxW = Math.max(vw - PAD_X * 2, 120);
  const maxH = Math.max(vh - PAD_TOP - PAD_BOTTOM, 120);
  let width = Math.min(maxW, Math.max(m.orig_w, 480));
  let height = width / r;
  if (height > maxH) {
    height = maxH;
    width = height * r;
  }
  return { left: (vw - width) / 2, top: PAD_TOP + (maxH - height) / 2, width, height };
}

/** 卡片里第 i 项当前在屏幕上的样子：位置 + 四个角各自的圆角（网格里只有外侧的角是圆的）。
 *  展开从这里出发、缩回落到这里，起止两帧必须和卡片里一模一样，否则交接时会跳一下。 */
interface Frame extends Box {
  tl: number;
  tr: number;
  br: number;
  bl: number;
}

function rectOf(i: number): Frame | null {
  // X 采集和 B 站采集的页面都常驻，只在当前显示的页面里找（后台页面带 aria-hidden）
  const visible = (sel: string) => [...document.querySelectorAll(sel)].find((el) => !el.closest('[aria-hidden="true"]'));
  visible(`[data-xc-slot="${i}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  const tile = visible(`[data-xc-tile="${i}"]`);
  const r = tile?.getBoundingClientRect();
  if (!tile || !r || r.width <= 0) return null;
  // 往上找负责裁圆角的外框
  let el: Element | null = tile;
  let radius = 0;
  for (let k = 0; el && k < 4; k++, el = el.parentElement) {
    radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    if (radius > 0) break;
  }
  const f = el && radius > 0 ? el.getBoundingClientRect() : r;
  const near = (a: number, b: number) => Math.abs(a - b) < 1;
  return {
    left: r.left,
    top: r.top,
    width: r.width,
    height: r.height,
    tl: near(r.left, f.left) && near(r.top, f.top) ? radius : 0,
    tr: near(r.right, f.right) && near(r.top, f.top) ? radius : 0,
    br: near(r.right, f.right) && near(r.bottom, f.bottom) ? radius : 0,
    bl: near(r.left, f.left) && near(r.bottom, f.bottom) ? radius : 0,
  };
}

/** 动画用的样式：卡片里的状态没有阴影，展开后才有；圆角逐角过渡 */
const SHADOW_FLAT = "0px 0px 0px 0px rgba(0,0,0,0)";
const SHADOW_LIFT = "0px 24px 80px 0px rgba(0,0,0,0.35)";
function look(b: Box, corners: { tl: number; tr: number; br: number; bl: number } | null, lifted: boolean) {
  const c = corners ?? { tl: 12, tr: 12, br: 12, bl: 12 };
  return {
    left: b.left,
    top: b.top,
    width: b.width,
    height: b.height,
    borderTopLeftRadius: c.tl,
    borderTopRightRadius: c.tr,
    borderBottomRightRadius: c.br,
    borderBottomLeftRadius: c.bl,
    boxShadow: lifted ? SHADOW_LIFT : SHADOW_FLAT,
  };
}

/** 原图先在后台解码好再显示：大图（4096px 级）同步解码会卡住展开动画 */
function useDecoded(url: string | undefined, enabled: boolean) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!url || !enabled) return;
    let alive = true;
    const im = new Image();
    im.decoding = "async";
    im.src = url;
    im.decode().then(
      () => alive && setReady(true),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [url, enabled]);
  return ready;
}

function Content({
  m,
  thumb,
  file,
  preview,
  settled,
  closing,
  startAt,
}: {
  m: MediaItem;
  thumb?: string;
  file?: string;
  preview?: string;
  /** 展开动画已结束：这时才加载原图 / 视频，动画全程只动一张小缩略图 */
  settled: boolean;
  closing: boolean;
  startAt: number;
}) {
  // 视频 / GIF 第一帧画出来之前一直盖着缩略图，不出现黑帧
  const [started, setStarted] = useState(false);
  const [showControls, setShowControls] = useState(false);
  const moveFrom = useRef<{ x: number; y: number } | null>(null);
  const fullUrl = m.kind === "photo" ? src(file) : undefined;
  const decoded = useDecoded(fullUrl, settled);
  const base = thumb && <img src={src(thumb)} alt={m.alt ?? ""} draggable={false} className="absolute inset-0 h-full w-full object-cover" />;
  // 缩回时盖回卡片里的那张缩略图，落地那一帧和卡片一致
  const cover = thumb && (
    <img
      src={src(thumb)}
      alt=""
      draggable={false}
      className="pointer-events-none absolute inset-0 h-full w-full object-cover transition-opacity duration-fast ease-standard"
      style={{ opacity: closing || !settled || !started ? 1 : 0 }}
    />
  );

  if (m.kind === "video") {
    const v = preview ?? file;
    if (!v)
      return (
        <>
          {base}
          <div className="absolute inset-0 flex items-center justify-center">
            <span className="flex h-[30px] items-center gap-[6px] rounded-full bg-[rgba(0,0,0,0.62)] px-[12px] text-[12px] font-semibold text-white backdrop-blur-md">
              <Loader2 size={13} className="animate-spin" />
              视频还在后台下载
            </span>
          </div>
        </>
      );
    return (
      <>
        {settled && (
          // 大图里是完整的系统播放器：自动播放（有声音）、循环，从卡片里播到的位置接着播
          <video
            src={src(v)}
            // 打开时不显示系统控件（鼠标正停在画面上，系统会立刻把进度条弹出来）；
            // 鼠标在画面上真正移动（超过 6px）后才挂上，之后按系统规则：移动时显示、停 3 秒隐藏。
            // 以前要求「移出再移回」，视频铺满窗口时很难触发，控件就一直不出来
            controls={showControls}
            onPointerMove={(e) => {
              if (showControls) return;
              const p = moveFrom.current;
              if (!p) moveFrom.current = { x: e.clientX, y: e.clientY };
              else if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 6) setShowControls(true);
            }}
            onPointerLeave={() => setShowControls(true)}
            autoPlay
            loop
            playsInline
            preload="auto"
            onLoadedMetadata={(e) => {
              if (startAt > 0 && startAt < e.currentTarget.duration) e.currentTarget.currentTime = startAt;
            }}
            onPlaying={() => setStarted(true)}
            onClick={(e) => {
              e.stopPropagation();
              // 控件还没出现时，点画面暂停 / 继续（和卡片里一样）
              if (!showControls) {
                const el = e.currentTarget;
                if (el.paused) void el.play();
                else el.pause();
              }
            }}
            className="absolute inset-0 h-full w-full bg-black object-cover"
          />
        )}
        {cover}
      </>
    );
  }
  if (m.kind === "gif") {
    return (
      <>
        {settled && preview && (
          <video src={src(preview)} autoPlay loop muted playsInline preload="auto" onPlaying={() => setStarted(true)} className="absolute inset-0 h-full w-full object-cover" />
        )}
        {cover}
      </>
    );
  }
  return (
    <>
      {base}
      {decoded && (
        <img
          src={fullUrl}
          alt={m.alt ?? ""}
          draggable={false}
          className="absolute inset-0 h-full w-full object-cover transition-opacity duration-mid ease-standard"
          style={{ opacity: closing ? 0 : 1 }}
        />
      )}
    </>
  );
}

/** 淡入淡出代替条件渲染：看不见时也不可点 */
const fade = (show: boolean) => ({ opacity: show ? 1 : 0, pointerEvents: show ? ("auto" as const) : ("none" as const) });

/** 图标在 原图标 / 转圈 / 对勾 / 失败 之间交叉淡化切换（不直接替换） */
function ActionButton({
  label,
  kind,
  act,
  onClick,
  children,
}: {
  label: string;
  kind: "copy" | "save" | "media";
  act: { kind: "copy" | "save" | "media"; state: "busy" | "ok" | "err" } | null;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const mine = act?.kind === kind ? act.state : null;
  const layer = (show: boolean) =>
    `absolute inset-0 flex items-center justify-center transition-opacity duration-fast ease-standard ${show ? "opacity-100" : "opacity-0"}`;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="relative h-[36px] w-[36px] cursor-pointer rounded-full bg-[rgba(255,255,255,0.14)] text-white backdrop-blur-md transition-[background-color,transform,opacity] duration-fast ease-standard hover:bg-[rgba(255,255,255,0.24)] active:scale-90"
    >
      <span className={layer(!mine)}>{children}</span>
      <span className={layer(mine === "busy")}>
        <Loader2 size={16} className="animate-spin" />
      </span>
      <span className={layer(mine === "ok")}>
        <Check size={17} strokeWidth={2.6} />
      </span>
      <span className={layer(mine === "err")} style={{ color: "#ff6961" }}>
        <X size={17} strokeWidth={2.6} />
      </span>
    </button>
  );
}

export default function Lightbox({
  post,
  local,
  index,
  onIndex,
  onClose,
  onAction,
  startAt = 0,
}: {
  post: Post;
  local: Local | null;
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  /** 复制 / 保存当前这一张，返回是否成功 */
  onAction: (kind: "copy" | "save", index: number) => Promise<boolean>;
  /** 从卡片点开的视频已经播到的秒数，大图接着播 */
  startAt?: number;
}) {
  const reduced = !!useReducedMotion();
  const [vp, setVp] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [origin] = useState(() => rectOf(index));
  const [first] = useState(index);
  const [closing, setClosing] = useState<Frame | null>(null);
  const [settled, setSettled] = useState(false);
  // 打开后下一帧再显示按钮，让它们和背景一起淡入
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const r = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(r);
  }, []);
  const shown = entered && !closing;
  const localRef = useRef(local);
  localRef.current = local;
  const [act, setAct] = useState<{ kind: "copy" | "save" | "media"; state: "busy" | "ok" | "err"; index: number } | null>(null);
  const runAction = async (kind: "copy" | "save") => {
    if (act?.state === "busy") return;
    const i = index;
    setAct({ kind, state: "busy", index: i });
    const ok = await onAction(kind, i);
    setAct({ kind, state: ok ? "ok" : "err", index: i });
  };
  const sendToMedia = async () => {
    if (act?.state === "busy") return;
    const i = index;
    const item = post.media[i];
    const pickPath = (loc: Local | null) =>
      item.kind === "video"
        ? (loc?.files[i]?.path ?? loc?.previews[i] ?? null)
        : (loc?.files[i]?.path ?? loc?.thumbs[i] ?? null);
    let path = pickPath(localRef.current);
    if (!path) {
      setAct({ kind: "media", state: "busy", index: i });
      const ok = await onAction("save", i);
      if (ok) {
        await new Promise((r) => setTimeout(r, 120));
        path = pickPath(localRef.current);
      }
    }
    if (!path) {
      setAct({ kind: "media", state: "err", index: i });
      return;
    }
    const label = post.author || post.name || post.id;
    if (item.kind === "video") setPendingVideo(path, label);
    else setPendingImage(path, label);
    onClose();
    navigateTo("image");
  };
  // 结果标记亮 1.6 秒后淡回原图标
  useEffect(() => {
    if (!act || act.state === "busy") return;
    const t = setTimeout(() => setAct(null), 1600);
    return () => clearTimeout(t);
  }, [act]);
  const n = post.media.length;
  const m = post.media[index];
  const target = fit(m, vp.w, vp.h);

  // 静默后台实况文本：打开照片后在后台自动识别，无需切换模式即可直接划选复制
  const photoPath = m.kind === "photo" ? (local?.files[index]?.path ?? local?.thumbs[index] ?? null) : null;
  const liveText = useLiveText(photoPath, settled && !closing);
  const [revealText, setRevealText] = useState(false);
  useEffect(() => {
    setRevealText(false);
  }, [index]);

  const close = () => {
    if (closing) return;
    const r = rectOf(index);
    setClosing(
      r ?? { left: target.left + target.width * 0.1, top: target.top + target.height * 0.1, width: target.width * 0.8, height: target.height * 0.8, tl: 12, tr: 12, br: 12, bl: 12 },
    );
  };
  const go = (d: 1 | -1) => {
    const i = index + d;
    if (i >= 0 && i < n && !closing) onIndex(i);
  };

  useEffect(() => {
    const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "ArrowRight") go(1);
      // 空格退出大图（和「快速查看」一样，用户 2026-11-16 指定），不让页面跟着滚
      else if (e.key === " ") close();
      else return;
      e.preventDefault();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKey);
    };
  });

  const spring = reduced ? { duration: 0 } : { type: "spring" as const, stiffness: 380, damping: 38, restDelta: 0.1, restSpeed: 1 };
  const arrow =
    "absolute top-1/2 flex h-[44px] w-[44px] -translate-y-1/2 items-center justify-center rounded-full bg-[rgba(255,255,255,0.14)] text-white backdrop-blur-md transition-[background-color,transform,opacity] duration-fast ease-standard hover:bg-[rgba(255,255,255,0.24)] active:scale-90";

  return createPortal(
    <div
      className="fixed inset-0 z-[1000] cursor-zoom-out"
      onClick={() => {
        if (hasActiveTextSelection()) {
          window.getSelection()?.removeAllRanges();
          return;
        }
        close();
      }}
    >
      <motion.div
        className="absolute inset-0"
        style={{ background: "rgba(0,0,0,0.5)", backdropFilter: "blur(24px) saturate(1.1)", WebkitBackdropFilter: "blur(24px) saturate(1.1)" }}
        initial={{ opacity: 0 }}
        animate={{ opacity: closing ? 0 : 1 }}
        transition={{ duration: reduced ? 0 : 0.28 }}
      />
      <motion.div
        className="absolute overflow-hidden"
        initial={origin ? { ...look(origin, origin, false), opacity: 1 } : { ...look(target, null, true), opacity: 0 }}
        animate={closing ? { ...look(closing, closing, false), opacity: 1 } : { ...look(target, null, true), opacity: 1 }}
        transition={spring}
        // 打断展开动画时 motion 也会报一次「完成」（带的是展开目标），只认缩回动画的完成
        onAnimationComplete={(d) => {
          const t = d as Partial<Box>;
          if (closing) {
            if (t.left === closing.left && t.top === closing.top && t.width === closing.width) onClose();
          } else if (t.width === target.width && t.height === target.height) setSettled(true);
        }}
      >
        <motion.div key={index} className="absolute inset-0" initial={{ opacity: index === first ? 1 : 0.4 }} animate={{ opacity: 1 }} transition={{ duration: 0.2 }}>
          <Content
            m={m}
            thumb={local?.thumbs[index] ?? undefined}
            file={local?.files[index]?.path}
            preview={local?.previews[index] ?? undefined}
            closing={!!closing}
            settled={settled}
            startAt={index === first ? startAt : 0}
          />
          {m.kind === "photo" && (
            <LiveTextOverlay
              lines={liveText.lines}
              imgWidth={liveText.width || m.orig_w}
              imgHeight={liveText.height || m.orig_h}
              fit="cover"
              revealAll={revealText}
              disabled={!!closing || !settled}
            />
          )}
        </motion.div>
      </motion.div>

      {/* 切换按钮：到头或缩回时淡出，不直接消失（DESIGN.md §8） */}
      <button
        type="button"
        aria-label="上一项"
        tabIndex={shown && index > 0 ? 0 : -1}
        onClick={(e) => {
          e.stopPropagation();
          go(-1);
        }}
        className={`${arrow} left-[24px] cursor-pointer`}
        style={fade(shown && index > 0)}
      >
        <ChevronLeft size={22} />
      </button>
      <button
        type="button"
        aria-label="下一项"
        tabIndex={shown && index < n - 1 ? 0 : -1}
        onClick={(e) => {
          e.stopPropagation();
          go(1);
        }}
        className={`${arrow} right-[24px] cursor-pointer`}
        style={fade(shown && index < n - 1)}
      >
        <ChevronRight size={22} />
      </button>

      {/* 当前这一张的 媒体工具 / 复制 / 保存：放在窗口右上角，和红绿灯同一高度，不随图片形状变化 */}
      <div className="absolute right-[20px] top-[10px] flex items-center gap-[8px] transition-opacity duration-fast ease-standard" style={fade(shown)}>
        {liveText.hasText && (
          <LiveTextPill count={liveText.lines.length} fullText={liveText.fullText} onHoverChange={setRevealText} />
        )}
        <ActionButton
          label={m.kind === "video" ? "在媒体工具中剪辑" : "在媒体工具中处理"}
          kind="media"
          act={act?.index === index ? act : null}
          onClick={() => void sendToMedia()}
        >
          {m.kind === "video" ? <Scissors size={16} /> : <Layers size={16} />}
        </ActionButton>
        <ActionButton label="复制这一张" kind="copy" act={act?.index === index ? act : null} onClick={() => void runAction("copy")}>
          <Copy size={16} />
        </ActionButton>
        <ActionButton label="保存这一张到下载" kind="save" act={act?.index === index ? act : null} onClick={() => void runAction("save")}>
          <ArrowDownToLine size={16} />
        </ActionButton>
      </div>
    </div>,
    document.body,
  );
}
