import { AnimatePresence, motion } from "motion/react";
import { Check } from "lucide-react";
import { useRecentSync } from "../modules/lan/syncStatus";

/** 账号/订阅页标题旁的瞬态同步徽章：平时完全不可见，同步完成时轻柔浮现 2.8 秒。 */
export default function SyncBadge() {
  const recent = useRecentSync();
  return (
    <AnimatePresence>
      {recent && (
        <motion.span
          key="sync-badge"
          initial={{ opacity: 0, x: -6, scale: 0.94 }}
          animate={{ opacity: 1, x: 0, scale: 1 }}
          exit={{ opacity: 0, x: -4, scale: 0.96 }}
          transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          className="inline-flex shrink-0 select-none items-center rounded-full"
          style={{
            height: "24px",
            padding: "0 10px 0 6px",
            gap: "6px",
            fontSize: "11.5px",
            lineHeight: 1,
            letterSpacing: "-0.005em",
            background: "color-mix(in srgb, var(--bg-sub) 90%, var(--bg))",
            boxShadow: "inset 0 0 0 0.5px var(--line), 0 1px 2px rgba(0, 0, 0, 0.04)",
          }}
        >
          <span
            className="inline-flex shrink-0 items-center justify-center rounded-full"
            style={{
              width: "14px",
              height: "14px",
              background: "var(--ok)",
              color: "#ffffff",
            }}
          >
            <Check size={9} strokeWidth={3} />
          </span>
          <span style={{ color: "var(--text)", fontWeight: 550 }}>已同步</span>
          {recent.peerName && (
            <>
              <span style={{ color: "var(--text-3)" }} aria-hidden>
                ·
              </span>
              <span
                className="truncate"
                style={{
                  color: "var(--text-2)",
                  fontWeight: 450,
                  maxWidth: "140px",
                }}
              >
                {recent.peerName}
              </span>
            </>
          )}
        </motion.span>
      )}
    </AnimatePresence>
  );
}
