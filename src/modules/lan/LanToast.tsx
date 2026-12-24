import { useEffect } from "react";
import { AnimatePresence, motion } from "motion/react";
import { AlertCircle, CheckCircle2, Loader2, X } from "lucide-react";

export interface ToastMsg {
  kind: "info" | "ok" | "err";
  text: string;
}

/** 底部悬浮磨砂状态胶囊：不挤动页面布局，ok 状态 3.2 秒自动淡出。 */
export default function LanToast({
  notice,
  onClose,
}: {
  notice: ToastMsg | null;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!notice || notice.kind !== "ok") return;
    const t = window.setTimeout(onClose, 3200);
    return () => window.clearTimeout(t);
  }, [notice, onClose]);

  return (
    <div className="lan-toast-anchor" aria-live="polite">
      <AnimatePresence>
        {notice && (
          <motion.div
            key={`${notice.kind}:${notice.text}`}
            initial={{ opacity: 0, y: 10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.97 }}
            transition={{ duration: 0.16, ease: [0.2, 0, 0, 1] }}
            className={`lan-toast ${notice.kind}`}
          >
            <span className="lan-toast-icon">
              {notice.kind === "ok" ? (
                <CheckCircle2 size={14} />
              ) : notice.kind === "err" ? (
                <AlertCircle size={14} />
              ) : (
                <Loader2 size={14} className="lan-spin" />
              )}
            </span>
            <span className="lan-toast-text">{notice.text}</span>
            <button type="button" onClick={onClose} className="lan-toast-close" aria-label="关闭提示">
              <X size={12} />
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
