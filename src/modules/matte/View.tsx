// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-12-11 指定
// 抠图：左边是画布（结果就是画面主体，原图 / 抠图左右对比，拖动分界线），右边是操作栏。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, animate, motion, useMotionValue, useTransform } from "motion/react";
import { ArrowDownToLine, Check, ClipboardPaste, Copy, Film, FolderOpen, Image as ImageIcon, ImagePlus, Loader2, Scissors } from "lucide-react";
import { FileRow, FileSection } from "../collector/FileRow";
import type { ModuleDef } from "../../core/types";
import { PageLayout } from "../../ui";
import { formatBytes } from "../../services";
import { usePageActive } from "../../lib/pageActive";
import Segmented from "../license/Segmented";
import { RailButton, useNarrow } from "../x-collector/View";
import { source, useSharedSource } from "../imgtool/shared";
import { ImagePreviewModal, PreviewTriggerButton, useSpacePreview } from "../imgtool/ImagePreviewModal";

interface MatteOut {
  name: string;
  src: string;
  out: string;
  bytes: number;
  gif: string | null;
  gif_bytes: number | null;
  preview: string | null;
  width: number;
  height: number;
  frames: number;
  method: "solid" | "smart";
  auto: boolean;
  bg: [number, number, number] | null;
  empty: number;
  ms: number;
}

const EXTS = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp", "avif"];
const isImage = (p: string) => EXTS.includes(p.split(".").pop()?.toLowerCase() ?? "");
const stem = (p: string) => (p.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
const src = (p: string) => convertFileSrc(p, "xcache");
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const EASE = [0.2, 0, 0, 1] as const;

/** 页面重新挂载时先显示上次的结果（DESIGN.md §8.1） */
let last: MatteOut | null = null;
/** last 是哪张图（图片工具里各模式共用一张图） */
let origin: string | null = null;

/** 透明棋盘格 */
export const CHECKER: React.CSSProperties = {
  backgroundColor: "var(--checker-a)",
  backgroundImage: "conic-gradient(var(--checker-b) 25%, transparent 0 50%, var(--checker-b) 0 75%, transparent 0)",
  backgroundSize: "16px 16px",
};

export default function MatteView({
  module,
  bar,
  headerAction,
}: {
  module: ModuleDef;
  bar?: React.ReactNode;
  headerAction?: React.ReactNode;
}) {
  const [res, setRes] = useState<MatteOut | null>(last);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [drag, setDrag] = useState(false);
  const [fmt, setFmt] = useState<"webp" | "gif">("gif");
  const [saved, setSaved] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [working, setWorking] = useState<"save" | "copy" | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(rootRef);
  const seq = useRef(0);
  const { open: previewOpen, setOpen: setPreviewOpen } = useSpacePreview(!!res);

  const active = usePageActive();
  const activeRef = useRef(active);
  activeRef.current = active;

  const run = useCallback(async (path: string, method?: "solid" | "smart", name?: string) => {
    const my = ++seq.current;
    setBusy(true);
    setErr("");
    try {
      const r = await invoke<MatteOut>("matte_run", { path, method: method ?? null, name: name ?? null });
      if (my !== seq.current) return;
      last = r;
      setRes(r);
      setSaved(null);
      setCopied(false);
    } catch (e) {
      if (my === seq.current) setErr(String(e));
    } finally {
      if (my === seq.current) setBusy(false);
    }
  }, []);

  /** 新放进来的图：记成三个模式共用的当前图 */
  function take(path: string, name?: string) {
    origin = path;
    source.cur = { path, name: name ?? stem(path) };
    void run(path, undefined, name);
  }
  useSharedSource(
    origin,
    (path, name) => {
      origin = path;
      void run(path, undefined, name);
    },
    () => clear(),
  );

  async function pick() {
    const p = await open({ multiple: false, directory: false, filters: [{ name: "图片", extensions: EXTS }] }).catch(() => null);
    if (typeof p === "string") take(p);
  }

  async function paste() {
    setErr("");
    try {
      const p = await invoke<string>("matte_paste");
      take(p, p.includes("/cache/matte/clipboard-") ? "剪贴板图片" : stem(p));
    } catch (e) {
      setErr(String(e));
    }
  }

  function clear() {
    seq.current++;
    last = null;
    origin = null;
    source.cur = null;
    setRes(null);
    setBusy(false);
    setErr("");
    setSaved(null);
    void invoke("matte_clear").catch(() => {});
  }

  const takeRef = useRef(take);
  takeRef.current = take;
  // 把文件拖到窗口上
  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        if (!activeRef.current) return;
        const t = e.payload.type;
        if (t === "enter") setDrag(e.payload.paths.some(isImage));
        else if (t === "leave") setDrag(false);
        else if (t === "drop") {
          setDrag(false);
          const p = e.payload.paths.find(isImage);
          if (p) takeRef.current(p);
        }
      })
      .then((f) => (dead ? f() : (off = f)))
      .catch(() => {});
    return () => {
      dead = true;
      off?.();
    };
  }, [run]);

  const animated = !!res && res.frames > 1;
  const file = res ? (animated && fmt === "gif" && res.gif ? res.gif : res.out) : null;
  const fileBytes = res ? (animated && fmt === "gif" ? res.gif_bytes ?? 0 : res.bytes) : 0;

  async function save() {
    if (!res || !file) return;
    if (saved) return void invoke("collector_reveal", { path: saved });
    setWorking("save");
    setErr("");
    try {
      setSaved(await invoke<string>("matte_save", { file, name: res.name }));
    } catch (e) {
      setErr(String(e));
    } finally {
      setWorking(null);
    }
  }

  async function copy() {
    if (!file) return;
    setWorking("copy");
    setErr("");
    try {
      await invoke("matte_copy", { file });
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      setErr(String(e));
    } finally {
      setWorking(null);
    }
  }

  const actions = (
    // 还没有图时操作按钮不露面（位置照留，结果出来淡入，不挤动布局）
    <div
      className={`${narrow ? "grid grid-cols-2 gap-[8px]" : "flex flex-col gap-[8px]"} transition-opacity duration-200 ${res || busy ? "" : "pointer-events-none opacity-0"}`}
      aria-hidden={!res && !busy}
    >
      <RailButton
        onClick={save}
        disabled={!res || busy || working === "save"}
        tone={saved ? "ok" : undefined}
        working={working === "save"}
        icon={working === "save" ? <Loader2 size={15} className="animate-spin" /> : saved ? <FolderOpen size={15} /> : <ArrowDownToLine size={15} />}
      >
        {saved ? "在访达中显示" : "保存到下载"}
      </RailButton>
      <RailButton
        onClick={copy}
        disabled={!res || busy || working === "copy"}
        tone={copied ? "ok" : undefined}
        working={working === "copy"}
        icon={working === "copy" ? <Loader2 size={15} className="animate-spin" /> : copied ? <Check size={15} /> : <Copy size={15} />}
      >
        {copied ? "已复制" : "复制到剪贴板"}
      </RailButton>
      {err && (
        <div className="col-span-2 text-body" style={{ color: "var(--fail)" }}>
          {err}
        </div>
      )}
    </div>
  );


  // 标签同宽（都是两个字），两个分段控件左右边缘对齐、各段等宽
  const details = res && (
    <div className="flex flex-col gap-[16px]">
      <div className="grid grid-cols-[auto_1fr] items-center gap-x-[16px] gap-y-[12px]">
        <span className="text-body text-text-2">方式</span>
        <Segmented
          size="sm"
          stretch
          items={[
            { value: "solid", label: "纯色背景" },
            { value: "smart", label: "识别主体" },
          ]}
          value={res.method}
          onChange={(v) => v !== res.method && void run(res.src, v, res.name)}
        />
        {animated && (
          <>
            <span className="text-body text-text-2">格式</span>
            <Segmented
              size="sm"
              stretch
              items={[
                { value: "gif", label: "GIF" },
                { value: "webp", label: "WebP" },
              ]}
              value={fmt}
              onChange={(v) => {
                setFmt(v);
                setSaved(null);
              }}
            />
          </>
        )}
      </div>
      {/* 文件参数：和采集页同一套行（图标 | 格式 | 参数 | 大小） */}
      <div className="-mt-[4px]">
        <FileSection>
          <FileRow icon={animated ? <Film size={15} /> : <ImageIcon size={15} />} k={(file?.split(".").pop() ?? "").toUpperCase()} size={formatBytes(fileBytes)}>
            <span className="flex items-center gap-[12px]">
              <span>
                {res.width}×{res.height}
              </span>
              {animated && <span>{res.frames} 帧</span>}
            </span>
          </FileRow>
        </FileSection>
        {res.empty > 0 && (
          <div className="mt-[4px] text-body" style={{ color: "var(--warn)" }}>
            {res.empty} 帧没认出主体
          </div>
        )}
      </div>
    </div>
  );

  return (
    <PageLayout title={module.title} actions={headerAction}>
      <div ref={rootRef} className="flex items-start gap-[28px]">
        <div className="min-w-0 flex-1">
          {narrow && bar && <div className="mb-[12px]">{bar}</div>}
          {narrow && <div className="mb-[16px]">{actions}</div>}
          <Canvas res={res} busy={busy} drag={drag} onPick={pick} onPaste={paste} onPreview={() => setPreviewOpen(true)} />
          {narrow && details && <div className="mt-[32px]">{details}</div>}
        </div>
        {!narrow && (
          <aside className="sticky top-[96px] flex w-[clamp(264px,23%,296px)] shrink-0 flex-col gap-[24px]">
            {bar}
            {actions}
            {details}
          </aside>
        )}
      </div>
      <ImagePreviewModal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        source={
          res && file
            ? {
                src: file,
                compareSrc: res.src,
                label: "抠图结果",
                compareLabel: "原图",
                meta: `${res.width}×${res.height} · ${formatBytes(fileBytes)}`,
                checker: true,
                width: res.width,
                height: res.height,
              }
            : null
        }
      />
    </PageLayout>
  );
}

/** 画布：空 → 拖入 / 选择 / 粘贴；处理中 → 扫光；完成 → 原图 / 抠图对比，拖动分界线。各状态叠放交叉淡化，高度固定不跳。 */
function Canvas({
  res,
  busy,
  drag,
  onPick,
  onPaste,
  onPreview,
}: {
  res: MatteOut | null;
  busy: boolean;
  drag: boolean;
  onPick: () => void;
  onPaste: () => void;
  onPreview: () => void;
}) {
  const state = res ? "result" : busy ? "busy" : "empty";
  return (
    <div className="relative h-[clamp(420px,calc(100vh-164px),840px)] overflow-hidden rounded-[14px] bg-fill-search">
      <AnimatePresence initial={false}>
        <motion.div
          key={state === "result" ? `r:${res!.out}` : state}
          className="absolute inset-0"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduced() ? 0 : 0.24, ease: EASE }}
        >
          {state === "empty" && <Empty onPick={onPick} onPaste={onPaste} />}
          {state === "busy" && <Working />}
          {state === "result" && <Compare res={res!} onPreview={onPreview} />}
        </motion.div>
      </AnimatePresence>
      {/* 换方法重跑：结果上盖一层扫光 */}
      <AnimatePresence>
        {busy && res && (
          <motion.div
            className="pointer-events-none absolute inset-0 overflow-hidden"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
          >
            <div className="absolute inset-0 bg-[rgba(255,255,255,0.35)] dark:bg-[rgba(0,0,0,0.3)]" />
            <div className="xc-sweep absolute inset-0" />
          </motion.div>
        )}
      </AnimatePresence>
      {/* 拖入提示 */}
      <AnimatePresence>
        {drag && (
          <motion.div
            className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[14px] bg-[rgba(10,132,255,0.08)]"
            style={{ boxShadow: "inset 0 0 0 2px var(--accent)" }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
          >
            <span className="rounded-full bg-accent px-[14px] py-[6px] text-body font-medium text-white">松开开始抠图</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Empty({ onPick, onPaste }: { onPick: () => void; onPaste: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center px-[24px] text-center">
      {/* 一张半透明的「抠好的图」：棋盘格上浮着剪刀 */}
      <div className="relative mb-[20px] h-[72px] w-[72px] overflow-hidden rounded-[18px]" style={{ ...CHECKER, backgroundSize: "12px 12px", boxShadow: "0 0 0 1px var(--line)" }}>
        <Scissors size={28} strokeWidth={1.75} className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-text" />
      </div>
      <div className="text-headline text-text">把图片或 GIF 拖到这里</div>
      <div className="mt-[4px] text-body text-text-2">插画、表情包按背景色精确去底；照片由系统识别主体</div>
      <div className="mt-[20px] flex gap-[8px]">
        <PillButton icon={<ImagePlus size={15} />} onClick={onPick}>
          选择文件
        </PillButton>
        <PillButton icon={<ClipboardPaste size={15} />} onClick={onPaste}>
          从剪贴板粘贴
        </PillButton>
      </div>
    </div>
  );
}

function PillButton({ icon, onClick, children }: { icon: React.ReactNode; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="license-btn xc-rail flex h-[34px] items-center gap-[8px] rounded-full px-[14px] text-body font-medium"
    >
      {icon}
      {children}
    </button>
  );
}

function Working() {
  return (
    <div className="relative flex h-full items-center justify-center">
      <div className="xc-sweep absolute inset-0" />
      <div className="flex items-center gap-[8px] text-body text-text-2">
        <Loader2 size={15} className="animate-spin" />
        正在抠图
      </div>
    </div>
  );
}

/**
 * 原图在左、抠图在右，分界线跟着鼠标走（不用按住）。结果出来时分界线从右滑到中间，像显影；鼠标一动就交给鼠标，
 * 鼠标移出画布，分界线顺滑地回到中间。
 * 动图两边用同一个拼好的预览文件（上半原图、下半抠图）各显示一半：同一张动图只有一个播放时钟，两边永远同一帧。
 */
function Compare({ res, onPreview }: { res: MatteOut; onPreview: () => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const split = useMotionValue(reduced() ? 0.5 : 1);
  const clip = useTransform(split, (v) => `inset(0 ${(1 - v) * 100}% 0 0)`);
  const left = useTransform(split, (v) => `${v * 100}%`);
  // 分界线靠近哪边，那边的角标就淡出，不压在线上
  const srcTag = useTransform(split, [0.06, 0.16], [0, 1]);
  const outTag = useTransform(split, [0.84, 0.94], [1, 0]);
  const intro = useRef<ReturnType<typeof animate> | null>(null);
  const [fit, setFit] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  useEffect(() => {
    if (reduced()) return;
    intro.current = animate(split, 0.5, { duration: 0.9, ease: EASE, delay: 0.1 });
    return () => intro.current?.stop();
  }, [res.out, split]);

  // 图在画布里按比例放到最大（四周留 16），算出实际矩形，两层共用
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => {
      const W = el.clientWidth - 32;
      const H = el.clientHeight - 32;
      const k = Math.min(W / res.width, H / res.height);
      const w = Math.round(res.width * k);
      const h = Math.round(res.height * k);
      setFit({ x: Math.round((el.clientWidth - w) / 2), y: Math.round((el.clientHeight - h) / 2), w, h });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [res.width, res.height]);

  const follow = (clientX: number) => {
    const r = boxRef.current?.getBoundingClientRect();
    if (!r) return;
    intro.current?.stop();
    split.set(Math.min(1, Math.max(0, (clientX - r.left) / r.width)));
  };

  const layer = (half: "src" | "out") => {
    if (!fit) return null;
    const box = { left: fit.x, top: fit.y, width: fit.w, height: fit.h };
    if (res.preview) {
      return (
        <div className="absolute overflow-hidden" style={box}>
          <img
            src={src(res.preview)}
            alt=""
            draggable={false}
            className="absolute left-0 w-full max-w-none select-none"
            style={{ height: fit.h * 2, top: half === "src" ? 0 : -fit.h }}
          />
        </div>
      );
    }
    return <img src={src(half === "src" ? res.src : res.out)} alt="" draggable={false} className="absolute select-none" style={box} />;
  };

  const tag = "pointer-events-none absolute top-[12px] rounded-full bg-[rgba(0,0,0,0.45)] px-[8px] py-[2px] text-caption text-white backdrop-blur-md";
  return (
    <div
      ref={boxRef}
      className="absolute inset-0 cursor-col-resize touch-none"
      onPointerMove={(e) => follow(e.clientX)}
      onPointerDown={(e) => follow(e.clientX)}
      onPointerLeave={() => {
        intro.current?.stop();
        intro.current = animate(split, 0.5, reduced() ? { duration: 0 } : { type: "spring", stiffness: 170, damping: 26, mass: 1 });
      }}
    >
      {/* 抠图（铺满棋盘格） */}
      <div className="absolute inset-0" style={CHECKER}>
        {layer("out")}
      </div>
      {/* 原图（按分界线裁到左边） */}
      <motion.div className="absolute inset-0" style={{ clipPath: clip }}>
        <div className="absolute inset-0 bg-[var(--bg)]" />
        <div className="absolute inset-0 bg-fill-search" />
        {layer("src")}
      </motion.div>
      {/* 分界线和把手 */}
      <motion.div className="pointer-events-none absolute bottom-0 top-0 w-0" style={{ left }}>
        <div className="absolute bottom-0 top-0 -translate-x-1/2 border-l border-white/90 shadow-[0_0_0_0.5px_rgba(0,0,0,0.25)]" />
        <div className="absolute left-0 top-1/2 flex h-[32px] w-[32px] -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-white shadow-[0_1px_4px_rgba(0,0,0,0.25),0_0_0_0.5px_rgba(0,0,0,0.12)]">
          <svg width="14" height="10" viewBox="0 0 14 10" fill="none" stroke="#1d1d1f" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4.5 1.5 1 5l3.5 3.5M9.5 1.5 13 5 9.5 8.5" />
          </svg>
        </div>
      </motion.div>
      {/* 角标：左原图、右抠图，对称 */}
      <motion.span className={`${tag} left-[12px]`} style={{ opacity: srcTag }}>
        原图
      </motion.span>
      <motion.span className={`${tag} right-[12px]`} style={{ opacity: outTag }}>
        抠图
      </motion.span>
      <PreviewTriggerButton onClick={onPreview} />
    </div>
  );
}
