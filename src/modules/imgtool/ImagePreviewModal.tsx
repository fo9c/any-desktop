// 媒体工具图片快速预览（类似 macOS 快速查看）：按空格键随时放大预览，支持滚轮/双击缩放、拖拽看细节、原图/结果一键对比。
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Maximize2, Minus, Plus, RotateCcw, X } from "lucide-react";
import { usePageActive } from "../../lib/pageActive";
import { LiveTextOverlay, LiveTextPill, hasActiveTextSelection, useLiveText } from "../../ui/LiveTextOverlay";
import { EASE, fileSrc } from "./shared";

export interface PreviewSource {
  /** 主显示图本地路径 */
  src: string;
  /** 可选对比原图本地路径（抠图 / 转换模式支持切换对比） */
  compareSrc?: string;
  /** 主图标签 */
  label?: string;
  /** 对比图标签 */
  compareLabel?: string;
  /** 底部胶囊里的尺寸/体积信息 */
  meta?: string;
  /** 是否在透明区域垫棋盘格 */
  checker?: boolean;
  /** 图片原始宽高（像素），用于计算窗口适配尺寸 */
  width?: number;
  height?: number;
}

const CHECKER_BG: React.CSSProperties = {
  backgroundColor: "var(--checker-a)",
  backgroundImage: "conic-gradient(var(--checker-b) 25%, transparent 0 50%, var(--checker-b) 0 75%, transparent 0)",
  backgroundSize: "16px 16px",
};

/**
 * 在媒体工具图片工作台里监听空格键开关放大预览（捕获阶段拦截，避免刚点过的按钮吞掉空格）。
 * 仅当当前页面激活且已有图片时生效，切走页面或清空图片会自动关闭。
 */
export function useSpacePreview(hasImage: boolean) {
  const active = usePageActive();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!active || !hasImage) setOpen(false);
  }, [active, hasImage]);

  useEffect(() => {
    if (!active || !hasImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable) return;

      if (e.code === "Space" || e.key === " ") {
        if (!open && document.querySelector('[role="dialog"]')) return;
        e.preventDefault();
        e.stopPropagation();
        if (el && tag === "BUTTON") el.blur();
        setOpen((v) => !v);
      } else if (e.key === "Escape" && open) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, hasImage, open]);

  return { open, setOpen };
}

/** 画布右下角克制的毛玻璃预览入口按钮（与抠图拖拽分界线完全隔离） */
export function PreviewTriggerButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      title="放大预览（空格）"
      aria-label="放大预览"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="absolute bottom-[12px] right-[12px] z-[4] inline-flex h-[26px] cursor-pointer items-center gap-[5px] rounded-full bg-[rgba(0,0,0,0.48)] px-[10px] text-[11.5px] font-medium text-white backdrop-blur-md transition-[background-color,transform] duration-150 hover:bg-[rgba(0,0,0,0.68)] active:scale-95"
      style={{ boxShadow: "inset 0 0 0 0.5px rgba(255,255,255,0.16)" }}
    >
      <Maximize2 size={12} strokeWidth={2.1} />
      <span>空格预览</span>
    </button>
  );
}

export function ImagePreviewModal({
  open,
  source,
  onClose,
}: {
  open: boolean;
  source: PreviewSource | null;
  onClose: () => void;
}) {
  const reduced = !!useReducedMotion();
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [showCompare, setShowCompare] = useState(false);
  const [revealText, setRevealText] = useState(false);
  const [vp, setVp] = useState({ w: window.innerWidth, h: window.innerHeight });
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  const activePath = source ? (showCompare && source.compareSrc ? source.compareSrc : source.src) : null;
  const liveText = useLiveText(activePath, open && Boolean(activePath));

  useEffect(() => {
    if (!open) return;
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setShowCompare(false);
    setRevealText(false);
  }, [open, source?.src]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  const clampZoom = useCallback((next: number) => {
    const z = Math.max(1, Math.min(5, +next.toFixed(2)));
    setZoom(z);
    if (z <= 1) setPan({ x: 0, y: 0 });
  }, []);

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (!open || !source) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.key === "c" || e.key === "C") && source.compareSrc) {
        e.preventDefault();
        setShowCompare((v) => !v);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        setZoom((z) => Math.min(5, +(z + 0.35).toFixed(2)));
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        setZoom((z) => {
          const next = Math.max(1, +(z - 0.35).toFixed(2));
          if (next <= 1) setPan({ x: 0, y: 0 });
          return next;
        });
      } else if (e.key === "0") {
        e.preventDefault();
        resetView();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, source, resetView]);

  const imgSrc = source ? fileSrc(showCompare && source.compareSrc ? source.compareSrc : source.src) : "";
  const activeLabel = source ? (showCompare && source.compareSrc ? (source.compareLabel ?? "原图") : (source.label ?? "预览")) : "";
  const useChecker = Boolean(source?.checker && !showCompare);

  // 计算适应窗口的最佳尺寸（留足四周呼吸感与顶/底控件区）
  const maxW = Math.max(vp.w - 96, 200);
  const maxH = Math.max(vp.h - 132, 200);
  const natW = source?.width || 1200;
  const natH = source?.height || 900;
  const ratio = natW / Math.max(natH, 1);
  let fitW = Math.min(maxW, Math.max(natW, Math.min(maxW, 560)));
  let fitH = fitW / ratio;
  if (fitH > maxH) {
    fitH = maxH;
    fitW = fitH * ratio;
  }

  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
    clampZoom(zoom * factor);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    if (zoom <= 1) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDragging(true);
    dragRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    setPan({ x: d.px + (e.clientX - d.x), y: d.py + (e.clientY - d.y) });
  };

  const onPointerUp = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (zoom > 1.05) resetView();
    else setZoom(2);
  };

  const iconBtn =
    "flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-full bg-[rgba(255,255,255,0.14)] text-white backdrop-blur-md transition-[background-color,transform] duration-150 hover:bg-[rgba(255,255,255,0.24)] active:scale-90 disabled:opacity-35";

  return createPortal(
    <AnimatePresence>
      {open && source && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="图片放大预览"
          className="fixed inset-0 z-[1000] flex select-none items-center justify-center"
          style={{ cursor: zoom > 1 ? "default" : "zoom-out" }}
          onClick={() => {
            if (hasActiveTextSelection()) {
              window.getSelection()?.removeAllRanges();
              return;
            }
            onClose();
          }}
          onWheel={onWheel}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduced ? 0 : 0.2, ease: EASE }}
        >
          {/* 毛玻璃暗色背景（与采集工具 Lightbox 同系） */}
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              background: "rgba(0,0,0,0.56)",
              backdropFilter: "blur(24px) saturate(1.1)",
              WebkitBackdropFilter: "blur(24px) saturate(1.1)",
            }}
          />

          {/* 顶部居中：原图 / 结果 快速对比胶囊（有 compareSrc 时显示） */}
          {source.compareSrc && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute top-[12px] left-1/2 z-[2] flex -translate-x-1/2 items-center gap-[2px] rounded-full bg-[rgba(255,255,255,0.14)] p-[3px] backdrop-blur-md"
              style={{ boxShadow: "inset 0 0 0 0.5px rgba(255,255,255,0.18)" }}
            >
              <button
                type="button"
                onClick={() => setShowCompare(false)}
                className={`h-[26px] cursor-pointer rounded-full px-[12px] text-[12px] font-medium transition-colors ${
                  !showCompare ? "bg-white text-[#1d1d1f]" : "text-white/80 hover:text-white"
                }`}
              >
                {source.label ?? "结果"}
              </button>
              <button
                type="button"
                onClick={() => setShowCompare(true)}
                className={`h-[26px] cursor-pointer rounded-full px-[12px] text-[12px] font-medium transition-colors ${
                  showCompare ? "bg-white text-[#1d1d1f]" : "text-white/80 hover:text-white"
                }`}
              >
                {source.compareLabel ?? "原图"}
              </button>
            </div>
          )}

          {/* 右上角控制栏：实况文本 + 缩放 + 关闭 */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute top-[10px] right-[20px] z-[2] flex items-center gap-[6px]"
          >
            {liveText.hasText && (
              <LiveTextPill count={liveText.lines.length} fullText={liveText.fullText} onHoverChange={setRevealText} />
            )}
            <button type="button" title="缩小 (-)" aria-label="缩小" disabled={zoom <= 1} onClick={() => clampZoom(zoom - 0.35)} className={iconBtn}>
              <Minus size={15} />
            </button>
            <button
              type="button"
              title="重置缩放 (0)"
              onClick={resetView}
              className="flex h-[34px] min-w-[54px] cursor-pointer items-center justify-center rounded-full bg-[rgba(255,255,255,0.14)] px-[10px] text-[12px] font-medium tabular-nums text-white backdrop-blur-md transition-colors hover:bg-[rgba(255,255,255,0.24)]"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button type="button" title="放大 (+)" aria-label="放大" disabled={zoom >= 5} onClick={() => clampZoom(zoom + 0.35)} className={iconBtn}>
              <Plus size={15} />
            </button>
            {zoom > 1 && (
              <button type="button" title="适应窗口" aria-label="适应窗口" onClick={resetView} className={iconBtn}>
                <RotateCcw size={14} />
              </button>
            )}
            <button type="button" title="关闭（空格 / Esc）" aria-label="关闭预览" onClick={onClose} className={iconBtn}>
              <X size={16} />
            </button>
          </div>

          {/* 居中预览图容器 */}
          <motion.div
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={onDoubleClick}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            initial={reduced ? { opacity: 1 } : { scale: 0.94, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { scale: 0.96, opacity: 0 }}
            transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 36 }}
            className="relative overflow-hidden rounded-[12px]"
            style={{
              width: fitW,
              height: fitH,
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transition: dragging ? "none" : "transform 160ms cubic-bezier(0.2, 0, 0, 1)",
              cursor: zoom > 1 ? (dragging ? "grabbing" : "grab") : "zoom-in",
              boxShadow: "0 24px 80px rgba(0,0,0,0.42), 0 0 0 0.5px rgba(255,255,255,0.14)",
              ...(useChecker ? CHECKER_BG : { background: "rgba(18,18,22,0.85)" }),
            }}
          >
            <img src={imgSrc} alt="" draggable={false} className="h-full w-full object-contain" />
            <LiveTextOverlay
              lines={liveText.lines}
              imgWidth={liveText.width || natW}
              imgHeight={liveText.height || natH}
              fit="contain"
              revealAll={revealText}
            />
          </motion.div>

          {/* 底部信息与快捷键提示 */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-none absolute bottom-[16px] left-1/2 z-[2] flex -translate-x-1/2 items-center gap-[10px] rounded-full bg-[rgba(0,0,0,0.56)] px-[14px] py-[5px] text-[12px] text-white/90 backdrop-blur-md"
            style={{ boxShadow: "inset 0 0 0 0.5px rgba(255,255,255,0.14)" }}
          >
            <span className="font-medium text-white">{activeLabel}</span>
            {source.meta && <span className="tabular-nums text-white/75">{source.meta}</span>}
            <span className="text-white/45">·</span>
            <span className="text-white/65">
              {source.compareSrc ? "空格关闭 · 滚轮/双击缩放 · C 对比原图" : "空格关闭 · 滚轮/双击缩放"}
            </span>
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
