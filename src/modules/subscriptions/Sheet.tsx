// 居中面板：挂载后下一帧再加 show，关闭时先去掉 show、过渡结束再卸载，首尾帧都和静止状态一致（DESIGN.md §8）。
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Props {
  open: boolean;
  onClose: () => void;
  className: string;
  /** 叠在另一个面板上方时用更高的层 */
  layer?: number;
  children: ReactNode;
}

export default function Sheet({ open, onClose, className, layer = 50, children }: Props) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      const r = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
      return () => cancelAnimationFrame(r);
    }
    setShown(false);
    const t = window.setTimeout(() => setMounted(false), 450);
    return () => window.clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!mounted) return null;
  return createPortal(
    <>
      <div className={`sb-scrim ${shown ? "show" : ""}`} style={{ zIndex: layer, pointerEvents: open ? "auto" : "none" }} onClick={onClose} />
      <div className={`sb-sheet ${className} ${shown ? "show" : ""}`} style={{ zIndex: layer + 1, pointerEvents: open ? "auto" : "none" }}>
        {children}
      </div>
    </>,
    document.body,
  );
}
