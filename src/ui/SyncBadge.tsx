import { AnimatePresence, motion } from "motion/react";
import { CheckCircle2 } from "lucide-react";
import { useRecentSync } from "../modules/lan/syncStatus";

/** 账号/订阅页标题旁的瞬态同步徽章：平时完全不可见，同步完成时淡入 2.8 秒提示。 */
export default function SyncBadge() {
  const recent = useRecentSync();
  return (
    <AnimatePresence>
      {recent && (
        <motion.span
          key={recent.ts}
          initial={{ opacity: 0, x: -4, scale: 0.96 }}
          animate={{ opacity: 1, x: 0, scale: 1 }}
          exit={{ opacity: 0, scale: 0.96 }}
          transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
          className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium"
          style={{
            color: "var(--ok)",
            background: "color-mix(in srgb, var(--ok) 14%, transparent)",
          }}
        >
          <CheckCircle2 size={12} />
          <span>已同步 · {recent.peerName}</span>
        </motion.span>
      )}
    </AnimatePresence>
  );
}
