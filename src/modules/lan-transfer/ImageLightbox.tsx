import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "motion/react";
import { Check, Copy, ExternalLink, FolderOpen, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { formatBytes } from "../../services";
import { LiveTextOverlay, LiveTextPill, hasActiveTextSelection, useLiveText } from "../../ui/LiveTextOverlay";
import type { TransferView } from "../lan/api";

/** 数据传输应用内大图预览灯箱：滚轮/按钮缩放、双击还原、拖曳平移、Esc 关闭、一键复制与定位。 */
export default function ImageLightbox({
  item,
  copied,
  onClose,
  onCopyImage,
  onOpenExternal,
  onReveal,
}: {
  item: TransferView | null;
  copied: boolean;
  onClose: () => void;
  onCopyImage: () => void;
  onOpenExternal: () => void;
  onReveal: () => void;
}) {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [revealText, setRevealText] = useState(false);
  const [natSize, setNatSize] = useState({ w: 0, h: 0 });
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);

  const ocrPath = item?.path || item?.preview_path || null;
  const liveText = useLiveText(ocrPath, Boolean(item));

  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setRevealText(false);
    setNatSize({ w: 0, h: 0 });
  }, [item?.id]);

  useEffect(() => {
    if (!item) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "+" || e.key === "=") setScale((s) => Math.min(4, +(s + 0.25).toFixed(2)));
      else if (e.key === "-") setScale((s) => Math.max(0.5, +(s - 0.25).toFixed(2)));
      else if (e.key === "0") {
        setScale(1);
        setOffset({ x: 0, y: 0 });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [item, onClose]);

  const src = item?.preview_path ? convertFileSrc(item.preview_path, "xcache") : "";

  function clampScale(next: number) {
    const v = Math.min(4, Math.max(0.5, +next.toFixed(2)));
    setScale(v);
    if (v <= 1) setOffset({ x: 0, y: 0 });
  }

  return (
    <AnimatePresence>
      {item && src && (
        <motion.div
          key="lan-lightbox"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16, ease: [0.2, 0, 0, 1] }}
          className="lan-lb-backdrop"
          onClick={() => {
            if (hasActiveTextSelection()) {
              window.getSelection()?.removeAllRanges();
              return;
            }
            onClose();
          }}
          onWheel={(e) => {
            e.preventDefault();
            clampScale(scale + (e.deltaY < 0 ? 0.2 : -0.2));
          }}
        >
          {/* 右上角关闭 */}
          <button
            type="button"
            className="lan-lb-close"
            title="关闭预览 (Esc)"
            aria-label="关闭预览"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
          >
            <X size={16} />
          </button>

          {/* 居中大图画布 */}
          <motion.div
            initial={{ scale: 0.94, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.96, opacity: 0 }}
            transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
            className="lan-lb-stage"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={() => {
              if (scale > 1.05) {
                setScale(1);
                setOffset({ x: 0, y: 0 });
              } else {
                setScale(2);
              }
            }}
            onPointerDown={(e) => {
              if (scale <= 1.02) return;
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              dragRef.current = { sx: e.clientX, sy: e.clientY, ox: offset.x, oy: offset.y };
            }}
            onPointerMove={(e) => {
              const d = dragRef.current;
              if (!d) return;
              setOffset({ x: d.ox + (e.clientX - d.sx), y: d.oy + (e.clientY - d.sy) });
            }}
            onPointerUp={() => {
              dragRef.current = null;
            }}
            onPointerCancel={() => {
              dragRef.current = null;
            }}
          >
            <div
              className="relative inline-block leading-none"
              style={{
                transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
                cursor: scale > 1.02 ? "grab" : "zoom-in",
              }}
            >
              <img
                src={src}
                alt={item.name}
                draggable={false}
                className="lan-lb-img block"
                onLoad={(e) => {
                  const el = e.currentTarget;
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    setNatSize({ w: el.naturalWidth, h: el.naturalHeight });
                  }
                }}
              />
              <LiveTextOverlay
                lines={liveText.lines}
                imgWidth={liveText.width || natSize.w}
                imgHeight={liveText.height || natSize.h}
                fit="contain"
                revealAll={revealText}
              />
            </div>
          </motion.div>

          {/* 底部悬浮操作胶囊 */}
          <div className="lan-lb-bar" onClick={(e) => e.stopPropagation()}>
            <div className="lan-lb-meta">
              <span className="lan-lb-name" title={item.name}>
                {item.name}
              </span>
              <span className="lan-lb-size">{formatBytes(item.size)}</span>
            </div>

            <div className="lan-lb-divider" />

            <div className="lan-lb-group">
              <button type="button" className="lan-lb-btn icon" title="缩小" onClick={() => clampScale(scale - 0.25)}>
                <ZoomOut size={14} />
              </button>
              <button
                type="button"
                className="lan-lb-pct"
                title="还原 100%"
                onClick={() => {
                  setScale(1);
                  setOffset({ x: 0, y: 0 });
                }}
              >
                {Math.round(scale * 100)}%
              </button>
              <button type="button" className="lan-lb-btn icon" title="放大" onClick={() => clampScale(scale + 0.25)}>
                <ZoomIn size={14} />
              </button>
              {scale !== 1 && (
                <button
                  type="button"
                  className="lan-lb-btn icon"
                  title="重置视图"
                  onClick={() => {
                    setScale(1);
                    setOffset({ x: 0, y: 0 });
                  }}
                >
                  <RotateCcw size={13} />
                </button>
              )}
            </div>

            <div className="lan-lb-divider" />

            <div className="lan-lb-group">
              {liveText.hasText && (
                <LiveTextPill count={liveText.lines.length} fullText={liveText.fullText} onHoverChange={setRevealText} />
              )}
              <button type="button" className={`lan-lb-btn ${copied ? "ok" : "primary"}`} onClick={onCopyImage}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied ? "已复制" : "复制图片"}</span>
              </button>
              {item.path && (
                <>
                  <button type="button" className="lan-lb-btn icon" title="在文件夹中定位" onClick={onReveal}>
                    <FolderOpen size={14} />
                  </button>
                  <button type="button" className="lan-lb-btn icon" title="用系统默认应用打开" onClick={onOpenExternal}>
                    <ExternalLink size={14} />
                  </button>
                </>
              )}
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
