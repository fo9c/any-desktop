// 居中毛玻璃弹窗：统一弹簧入场/退场动效与顶部栈式 Esc 关闭（多层弹窗叠加时只关闭最上层）。
import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";

const escStack: (() => void)[] = [];
let escBound = false;

function ensureEscListener() {
  if (escBound) return;
  escBound = true;
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const top = escStack[escStack.length - 1];
    if (top) {
      e.preventDefault();
      top();
    }
  });
}

interface Props {
  open: boolean;
  onClose: () => void;
  className: string;
  /** 叠在另一个面板上方时用更高的层 */
  layer?: number;
  children: ReactNode;
}

export default function Sheet({ open, onClose, className, layer = 50, children }: Props) {
  const reduced = !!useReducedMotion();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    ensureEscListener();
    const handler = () => closeRef.current();
    escStack.push(handler);
    return () => {
      const idx = escStack.lastIndexOf(handler);
      if (idx >= 0) escStack.splice(idx, 1);
    };
  }, [open]);

  return createPortal(
    <AnimatePresence>
      {open && (
        <div
          className="sb-modal-root"
          style={{ zIndex: layer }}
          role="dialog"
          aria-modal="true"
        >
          <motion.div
            className="sb-scrim"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.2, ease: [0.2, 0, 0, 1] }}
            onClick={onClose}
          />
          <motion.div
            className={`sb-sheet ${className}`}
            initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: 6 }}
            transition={
              reduced
                ? { duration: 0.08 }
                : { type: "spring", stiffness: 460, damping: 34, mass: 0.85 }
            }
            onClick={(e) => e.stopPropagation()}
          >
            {children}
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
