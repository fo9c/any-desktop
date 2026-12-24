// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-11-16 指定（按 X 帖子样式组合采集结果）
import { useEffect, useRef, useState, type ReactNode } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowDownToLine, Check, ChevronLeft, ChevronRight, Copy, Heart, Loader2, Maximize2, MessageCircle, Play } from "lucide-react";
import Lightbox from "./Lightbox";
import { AuthorRow, Block, CardStack, StatRow, T } from "../collector/CardStack";
import { KIND_LABEL, fraction, postTime, specOf, type Local, type MediaItem, type Post, type Progress, type TileResult } from "./types";

/** 本地缓存文件走自建的 xcache 协议（见 src-tauri/src/services/cache_protocol.rs）；http 地址原样用（抖音大视频没下载时在线预览） */
export const src = (p?: string | null) => (p ? (/^https?:/.test(p) ? p : convertFileSrc(p, "xcache")) : undefined);

/** X 风格认证徽记：8 瓣平滑波浪圆章（r = R·(1 + 0.09·cos 8θ) 采样后转贝塞尔）+ 白色对勾，颜色用 X 的蓝。 */
function VerifiedBadge() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-label="已认证" className="shrink-0">
      <path fill="#1d9bf0" d="M12 0.77C12.47 0.77 12.98 1.04 13.4 1.33C13.83 1.62 14.18 2.16 14.55 2.5C14.91 2.83 15.19 3.18 15.59 3.34C15.98 3.5 16.42 3.46 16.92 3.48C17.41 3.5 18.05 3.36 18.55 3.46C19.06 3.56 19.61 3.73 19.94 4.06C20.27 4.39 20.44 4.94 20.54 5.45C20.64 5.95 20.5 6.59 20.52 7.08C20.54 7.58 20.5 8.02 20.66 8.41C20.82 8.81 21.17 9.09 21.5 9.45C21.84 9.82 22.38 10.17 22.67 10.6C22.96 11.02 23.23 11.53 23.23 12C23.23 12.47 22.96 12.98 22.67 13.4C22.38 13.83 21.84 14.18 21.5 14.55C21.17 14.91 20.82 15.19 20.66 15.59C20.5 15.98 20.54 16.42 20.52 16.92C20.5 17.41 20.64 18.05 20.54 18.55C20.44 19.06 20.27 19.61 19.94 19.94C19.61 20.27 19.06 20.44 18.55 20.54C18.05 20.64 17.41 20.5 16.92 20.52C16.42 20.54 15.98 20.5 15.59 20.66C15.19 20.82 14.91 21.17 14.55 21.5C14.18 21.84 13.83 22.38 13.4 22.67C12.98 22.96 12.47 23.23 12 23.23C11.53 23.23 11.02 22.96 10.6 22.67C10.17 22.38 9.82 21.84 9.45 21.5C9.09 21.17 8.81 20.82 8.41 20.66C8.02 20.5 7.58 20.54 7.08 20.52C6.59 20.5 5.95 20.64 5.45 20.54C4.94 20.44 4.39 20.27 4.06 19.94C3.73 19.61 3.56 19.06 3.46 18.55C3.36 18.05 3.5 17.41 3.48 16.92C3.46 16.42 3.5 15.98 3.34 15.59C3.18 15.19 2.83 14.91 2.5 14.55C2.16 14.18 1.62 13.83 1.33 13.4C1.04 12.98 0.77 12.47 0.77 12C0.77 11.53 1.04 11.02 1.33 10.6C1.62 10.17 2.16 9.82 2.5 9.45C2.83 9.09 3.18 8.81 3.34 8.41C3.5 8.02 3.46 7.58 3.48 7.08C3.5 6.59 3.36 5.95 3.46 5.45C3.56 4.94 3.73 4.39 4.06 4.06C4.39 3.73 4.94 3.56 5.45 3.46C5.95 3.36 6.59 3.5 7.08 3.48C7.58 3.46 8.02 3.5 8.41 3.34C8.81 3.18 9.09 2.83 9.45 2.5C9.82 2.16 10.17 1.62 10.6 1.33C11.02 1.04 11.53 0.77 12 0.77Z" />
      <path d="M7.7 12.3l2.8 2.8 5.8-6.1" fill="none" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const glass = "bg-[rgba(0,0,0,0.62)] text-white backdrop-blur-md";

function TileButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`flex h-[30px] w-[30px] items-center justify-center rounded-full ${glass} transition-[transform,background-color] duration-fast ease-standard hover:bg-[rgba(0,0,0,0.75)] active:scale-90`}
    >
      {children}
    </button>
  );
}

export interface TileProps {
  m: MediaItem;
  index: number;
  thumb?: string;
  /** 可播放的本地 mp4（GIF 的 mp4 预览 / 下好的视频） */
  playable?: string;
  /** 页面在前台、窗口可见才播放；否则卸载播放器，释放解码内存，也不再请求本地文件 */
  active: boolean;
  progress?: Progress;
  /** 用户点了复制 / 保存，正在等这一项：显示进度 */
  watching: boolean;
  result?: TileResult;
  busy: boolean;
  onSave: () => void;
  onCopy: () => void;
  /** 打开大图；视频带上当前播放到的秒数，大图接着播 */
  onOpen: (startAt: number) => void;
}

export function Tile({ m, index, thumb, playable, active, progress, watching, result, busy, onSave, onCopy, onOpen }: TileProps) {
  const reduced = !!useReducedMotion();
  const done = progress?.stage === "done";
  const working = watching && !done;
  // 太大或没下成、等用户点了才下：不转圈，只留封面（文件行里写着「点击时下载」）
  const waiting = !playable && progress?.stage === "skipped";
  const pct = fraction(progress);
  const converting = working && progress?.stage === "convert";
  const spec = specOf(m);
  const info = `${KIND_LABEL[m.kind]}${spec ? ` · ${spec}` : ""}`;

  // 保存结果只亮 2.4 秒，之后画面回到干净
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!result) return;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 2400);
    return () => clearTimeout(t);
  }, [result]);

  // 很窄的一项（长图切条）放不下「规格 + 两个按钮」：按钮竖排，规格放到悬停提示里
  const rootRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  // 比按钮还窄（< 40px 的细条）：不放按钮和角标，悬停提示规格，点开大图
  const [tiny, setTiny] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      setCompact(e.contentRect.width < 160);
      setTiny(e.contentRect.width < 40);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const gifLive = m.kind === "gif" && active && !!playable && !working;
  // 视频：在卡片里点一下就循环播放，再点暂停；不显示系统控件。放大查看走右上角按钮
  const videoReady = m.kind === "video" && active && !!playable && !working;
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  // 第一帧真正画出来之前一直盖着封面，之后交叉淡化到视频：不出现黑帧、不卡一下
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (!videoReady && !gifLive) {
      setPlaying(false);
      setStarted(false);
    }
  }, [videoReady, gifLive]);
  const click = () => {
    if (m.kind !== "video") return onOpen(0);
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  };
  const status = working ? (converting ? (m.kind === "gif" ? "正在转成 GIF" : "正在合成音视频") : `${Math.round(pct * 100)}%`) : flash && result ? (result.file.existed ? "下载里已有" : "已保存") : null;

  return (
    <div ref={rootRef} data-xc-tile={index} title={compact ? info : undefined} onClick={click} className={`group relative h-full w-full overflow-hidden bg-fill-search ${m.kind === "video" ? (videoReady ? "cursor-pointer" : "cursor-default") : "cursor-zoom-in"}`}>
      {!thumb && <div className="xc-shimmer absolute inset-0" />}
      {/* 封面常驻在下面；视频（卡片里静音自动循环播放）叠在上面，首帧就绪后淡入 */}
      {thumb && <img src={src(thumb)} alt={m.alt ?? ""} draggable={false} className="absolute inset-0 h-full w-full object-cover" />}
      {(gifLive || videoReady) && (
        <video
          ref={videoRef}
          src={src(playable)}
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
          onPlaying={() => {
            setPlaying(true);
            setStarted(true);
          }}
          onPause={() => setPlaying(false)}
          className="absolute inset-0 h-full w-full object-cover transition-opacity duration-mid ease-standard"
          style={{ opacity: started ? 1 : 0 }}
        />
      )}

      {/* 等待中：画面先褪色，进度从左往右「显影」，从后台当时的进度接着走 */}
      {working && (
        <div
          className="pointer-events-none absolute inset-0 bg-[rgba(255,255,255,0.28)] backdrop-blur-[2px] backdrop-grayscale transition-[clip-path] duration-mid ease-standard dark:bg-[rgba(0,0,0,0.32)]"
          style={{ clipPath: `inset(0 0 0 ${pct * 100}%)` }}
        />
      )}
      {converting && !reduced && <div className="xc-sweep pointer-events-none absolute inset-0" />}

      {/* 视频在卡片里只放封面，点开到大图里播放 */}
      {m.kind === "video" && !working && thumb && (
        // 视频还没下完：转圈；用户点了暂停：播放标记；正在播或正在起播：不显示
        <div
          className="pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-fast ease-standard"
          style={{ opacity: (!playable && !waiting) || (started && !playing) ? 1 : 0 }}
        >
          <span className={`relative flex h-[48px] w-[48px] items-center justify-center rounded-full ${glass} transition-transform duration-fast ease-standard group-hover:scale-105`}>
            <span className="absolute inset-0 flex items-center justify-center transition-opacity duration-fast" style={{ opacity: playable ? 1 : 0 }}>
              <Play size={19} fill="currentColor" className="ml-[2px]" />
            </span>
            <span className="absolute inset-0 flex items-center justify-center transition-opacity duration-fast" style={{ opacity: playable ? 0 : 1 }}>
              <Loader2 size={18} className="animate-spin" />
            </span>
          </span>
        </div>
      )}

      {/* 悬停层：顶部一道渐变，左边规格、右边单项操作；平时画面保持干净 */}
      {!busy && !tiny && (
        <div
          className={`pointer-events-none absolute inset-x-0 top-0 flex items-start gap-[8px] pt-[10px] opacity-0 transition-opacity duration-fast ease-standard group-hover:opacity-100 ${
            compact ? "h-[96px] justify-center" : "h-[64px] justify-between px-[12px]"
          }`}
          style={{ background: "linear-gradient(to bottom, rgba(0,0,0,0.5), rgba(0,0,0,0))" }}
        >
          {!compact && (
            <span className={`min-w-0 truncate pt-[6px] text-[12px] font-semibold leading-[18px] tabular-nums tracking-[0.01em] text-white ${status ? "invisible" : ""}`}>
              {info}
            </span>
          )}
          <div className={`pointer-events-auto flex shrink-0 gap-[6px] ${compact ? "flex-col" : ""} ${compact && status ? "mt-[30px]" : ""}`}>
            {m.kind === "video" && (
              <TileButton label="放大查看" onClick={() => onOpen(videoRef.current?.currentTime ?? 0)}>
                <Maximize2 size={14} />
              </TileButton>
            )}
            <TileButton label="复制这一项" onClick={onCopy}>
              <Copy size={14} />
            </TileButton>
            <TileButton label="保存这一项到下载" onClick={onSave}>
              <ArrowDownToLine size={14} />
            </TileButton>
          </div>
        </div>
      )}

      {/* 状态角标：只在下载中 / 刚保存时出现 */}
      <AnimatePresence>
        {status && !tiny && (
          <motion.div
            key={working ? "w" : "r"}
            initial={reduced ? false : { opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className={`pointer-events-none absolute top-[10px] flex h-[24px] items-center gap-[4px] overflow-hidden whitespace-nowrap rounded-full text-[11px] font-semibold tabular-nums tracking-[0.01em] ${
              compact ? "left-1/2 max-w-[calc(100%-8px)] -translate-x-1/2 px-[6px]" : "left-[10px] max-w-[calc(100%-96px)] px-[9px]"
            } ${
              result && !working ? "bg-[rgba(48,209,88,0.92)] text-white" : glass
            }`}
          >
            {result && !working && <Check size={12} strokeWidth={3} className="shrink-0" />}
            <span className="truncate">{status}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** X 的多图排布：1 张按原比例；2 张左右；3 张左一大右两小；4 张田字（整体 16:9）；5 张以上横向滑动。 */
function MediaGrid(props: { post: Post; tile: (i: number) => ReactNode }) {
  const { post, tile } = props;
  const n = post.media.length;
  if (n > 4) return <Carousel post={post} tile={tile} />;
  const frame = "overflow-hidden rounded-[16px] shadow-[0_0_0_0.5px_var(--line)]";
  if (n === 1) {
    // 单张图片 / GIF / 视频展示全貌：按原比例等比缩放，不裁切、不拉伸。
    // 最高 min(560px, 68% 窗口高)，超高的竖图会变窄（左对齐，和 X 一样），宽图跟着窗口变宽
    const m = post.media[0];
    const ratio = m.orig_w / Math.max(m.orig_h, 1) || 16 / 9;
    return (
      <div className={frame} style={{ aspectRatio: String(ratio), width: `min(100%, calc(min(560px, 68vh) * ${ratio}))` }}>
        {tile(0)}
      </div>
    );
  }
  const areas = n === 2 ? '"a b"' : n === 3 ? '"a b" "a c"' : '"a b" "c d"';
  return (
    <div
      className={`grid w-full gap-[2px] ${frame}`}
      style={{ aspectRatio: "16 / 9", gridTemplateAreas: areas, gridTemplateColumns: "1fr 1fr", gridTemplateRows: n === 2 ? "1fr" : "1fr 1fr" }}
    >
      {post.media.map((_, i) => (
        <div key={i} className="min-h-0 min-w-0" style={{ gridArea: "abcd"[i] }}>
          {tile(i)}
        </div>
      ))}
    </div>
  );
}

/** 5 项以上（X 现在的多图帖）：同一高度、各自原比例、独立圆角，横向滑动，悬停出现左右翻页。 */
function Carousel({ post, tile }: { post: Post; tile: (i: number) => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ l: false, r: false });
  const [width, setWidth] = useState(0);
  const update = () => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    setEdge({ l: el.scrollLeft > 4, r: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 });
  };
  // 每项都按真实比例（切条长图并排要能拼回原图）。整组都很窄时加高到正好铺满一行（最高 480），和 X 一样
  const ratios = post.media.map((m) => m.orig_w / Math.max(m.orig_h, 1) || 1);
  const sum = ratios.reduce((a, b) => a + b, 0);
  const fill = width > 0 ? (width - (ratios.length - 1) * 8) / sum : 0;
  const height = Math.round(Math.min(Math.max(fill, 320), 480));
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollLeft = 0;
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [post.id]);
  // 翻页直接滚到某一项的左边缘（和吸附点一致）。按固定距离滚会停在两项之间，
  // 浏览器随后强制吸附到最近一项，鼠标中途移出时会提前吸附，看起来就是跳了一下。
  const page = (dir: 1 | -1) => {
    const el = ref.current;
    if (!el) return;
    const starts = [...el.children].map((c) => (c as HTMLElement).offsetLeft - el.offsetLeft);
    const max = el.scrollWidth - el.clientWidth;
    const cur = el.scrollLeft;
    const reach = cur + dir * el.clientWidth * 0.8;
    let target: number;
    if (dir > 0) {
      const ahead = starts.filter((x) => x > cur + 1 && x <= reach);
      target = ahead.length ? ahead[ahead.length - 1] : (starts.find((x) => x > cur + 1) ?? max);
    } else {
      const behind = starts.filter((x) => x < cur - 1 && x >= reach);
      target = behind.length ? behind[0] : ([...starts].reverse().find((x) => x < cur - 1) ?? 0);
    }
    el.scrollTo({ left: Math.min(Math.max(target, 0), max), behavior: "smooth" });
  };
  const arrow = `absolute top-1/2 z-[1] flex h-[36px] w-[36px] -translate-y-1/2 items-center justify-center rounded-full ${glass} opacity-0 transition-[opacity,background-color] duration-fast ease-standard hover:bg-[rgba(0,0,0,0.75)]`;
  return (
    <div className="group/car relative">
      <div ref={ref} onScroll={update} style={{ height }} className="xc-noscroll flex snap-x snap-mandatory gap-[8px] overflow-x-auto overscroll-x-contain">
        {post.media.map((_, i) => {
          const r = ratios[i];
          return (
            <div
              key={i}
              data-xc-slot={i}
              className="h-full shrink-0 snap-start overflow-hidden rounded-[16px] shadow-[0_0_0_0.5px_var(--line)]"
              // 单项最宽留出 72px，让下一项露出一截，一眼看出可以横滑
              style={{ aspectRatio: String(r), maxWidth: "calc(100% - 72px)" }}
            >
              {tile(i)}
            </div>
          );
        })}
      </div>
      {/* 到头时淡出，不直接消失（DESIGN.md §8） */}
      <button type="button" aria-label="上一页" tabIndex={edge.l ? 0 : -1} onClick={() => page(-1)} className={`${arrow} left-[10px] ${edge.l ? "group-hover/car:opacity-100" : "pointer-events-none"}`}>
        <ChevronLeft size={18} />
      </button>
      <button type="button" aria-label="下一页" tabIndex={edge.r ? 0 : -1} onClick={() => page(1)} className={`${arrow} right-[10px] ${edge.r ? "group-hover/car:opacity-100" : "pointer-events-none"}`}>
        <ChevronRight size={18} />
      </button>
    </div>
  );
}


/** 采集页面上按空格：打开第一项的大图（和「快速查看」一样）。正在输入、按着修饰键、大图已打开时不响应。 */
export function useSpaceToOpen(enabled: boolean, open: () => void) {
  useEffect(() => {
    if (!enabled) return;
    const on = (e: KeyboardEvent) => {
      if (e.key !== " " || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "BUTTON" || t.isContentEditable)) return;
      e.preventDefault();
      open();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });
}

// ---------- 氛围光：取色不取明暗 ----------

function useDark() {
  const q = "(prefers-color-scheme: dark)";
  const [dark, setDark] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const on = () => setDark(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return dark;
}

/** 只保留色相和饱和度，亮度固定：亮色模式很浅、深色模式很深，保证上面的文字对比度 ≥ 4.5:1。 */
function tone([r, g, b]: [number, number, number], dark: boolean) {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (d !== 0) {
    if (max === R) h = ((G - B) / d) % 6;
    else if (max === G) h = (B - R) / d + 2;
    else h = (R - G) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const sat = Math.min(Math.max(s * 1.25, 0.18), dark ? 0.55 : 0.75);
  return `hsl(${h.toFixed(0)} ${(sat * 100).toFixed(0)}% ${dark ? 22 : 91}%)`;
}

export function Ambient({ palette }: { palette: [number, number, number][] }) {
  const dark = useDark();
  if (palette.length !== 9) return null;
  return (
    <motion.div
      aria-hidden
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.6 }}
      className="xc-ambient pointer-events-none absolute left-[-64px] top-[24px] grid h-[calc(100%+8px)] w-[calc(100%+128px)] grid-cols-3 grid-rows-3"
    >
      {palette.map((c, i) => (
        <div key={i} style={{ background: tone(c, dark) }} />
      ))}
    </motion.div>
  );
}

export interface PostCardProps {
  post: Post;
  local: Local | null;
  active: boolean;
  progress: Record<number, Progress>;
  watching: Set<number>;
  results: Record<number, TileResult>;
  busy: boolean;
  onSave: (indices: number[]) => Promise<boolean> | void;
  onCopy: (indices: number[]) => Promise<boolean> | void;
}

export default function PostCard({ post, local, active, progress, watching, results, busy, onSave, onCopy }: PostCardProps) {
  const [viewing, setViewing] = useState<number | null>(null);
  const startAt = useRef(0);
  useSpaceToOpen(active && viewing === null && post.media.length > 0, () => {
    startAt.current = 0;
    setViewing(0);
  });
  useEffect(() => setViewing(null), [post.id]);
  return (
    <article className="relative w-full">
      {local && <Ambient palette={local.palette} />}
      <div className="relative">
        {/* 共用排版（collector/CardStack）：作者 → 回复对象 → 正文 → 媒体 → 时间和数据，间距由组件统一给 */}
        <CardStack>
          <Block kind="author">
            <AuthorRow avatar={src(local?.avatar)} name={post.name || post.author} badge={post.verified && <VerifiedBadge />} sub={`@${post.author}`} />
          </Block>
          {post.reply_to && (
            <Block kind="meta">
              <div className={T.meta}>
                回复 <span className="text-accent">@{post.reply_to}</span>
              </div>
            </Block>
          )}
          {post.text && (
            <Block kind="text">
              <p className={T.body}>{post.text}</p>
            </Block>
          )}
          <Block kind="media" className="relative">
          <MediaGrid
            post={post}
            tile={(i) => (
              <Tile
                m={post.media[i]}
                index={i}
                thumb={local?.thumbs[i] ?? undefined}
                playable={local?.previews[i] ?? undefined}
                active={active && viewing === null}
                progress={progress[i]}
                watching={watching.has(i)}
                result={results[i]}
                busy={busy}
                onSave={() => onSave([i])}
                onCopy={() => onCopy([i])}
                onOpen={(t) => {
                  startAt.current = t;
                  setViewing(i);
                }}
              />
            )}
          />
          </Block>
          <Block kind="stats">
            <StatRow
              lead={postTime(post.created_at)}
              items={[
                { icon: Heart, n: post.likes, label: "点赞" },
                { icon: MessageCircle, n: post.replies, label: "回复" },
              ]}
            />
          </Block>
        </CardStack>

        <AnimatePresence>
          {viewing !== null && active && (
            <Lightbox
              post={post}
              local={local}
              index={viewing}
              onIndex={setViewing}
              onClose={() => setViewing(null)}
              startAt={startAt.current}
              onAction={async (kind, i) => !!(await (kind === "copy" ? onCopy([i]) : onSave([i])))}
            />
          )}
        </AnimatePresence>

      </div>
    </article>
  );
}

/** 空状态 / 解析中的骨架：和真实帖子同一形状，用户一眼看出会得到什么。 */
/** 骨架屏；children 放在媒体灰框里，水平垂直居中（采集页空白时的说明） */
export function PostSkeleton({ shimmer, children }: { shimmer: boolean; children?: ReactNode }) {
  const bar = `rounded-full bg-fill-search ${shimmer ? "xc-shimmer" : ""}`;
  return (
    <div className="w-full" aria-hidden>
      <div className="flex items-center gap-[12px]">
        <div className={`h-[44px] w-[44px] rounded-full bg-fill-search ${shimmer ? "xc-shimmer" : ""}`} />
        <div className="flex flex-col gap-[8px]">
          <div className={`${bar} h-[12px] w-[120px]`} />
          <div className={`${bar} h-[12px] w-[84px]`} />
        </div>
      </div>
      <div className={`${bar} mt-[20px] h-[12px] w-[78%]`} />
      <div className={`${bar} mt-[10px] h-[12px] w-[52%]`} />
      <div className={`mt-[16px] flex aspect-[16/9] w-full items-center justify-center rounded-[16px] bg-fill-search ${shimmer ? "xc-shimmer" : ""}`}>
        {children}
      </div>
    </div>
  );
}
