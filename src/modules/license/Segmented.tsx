// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-11-15 指定
import { useLayoutEffect, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { motion } from "motion/react";

export interface SegItem<T extends string> {
  value: T;
  label: string;
  icon?: LucideIcon;
}

/**
 * 分段控件：轨道上只有一个滑块，用 left/width 在选中项之间移动。
 * 不用 layoutId/transform：滑块作为合成层出现在文字下方时，WebKit 会把文字换到另一层、
 * 子像素对齐改变，点击时字形会轻微跳动。文字统一常驻自己的层，选中前后渲染方式一致。
 * size=md 为模式切换（高 36），sm 为小号（高 30）。stretch 时铺满父容器、各段等宽。
 */
export default function Segmented<T extends string>({
  items,
  value,
  onChange,
  size = "md",
  stretch = false,
}: {
  items: SegItem<T>[];
  value: T;
  onChange: (v: T) => void;
  size?: "md" | "sm";
  stretch?: boolean;
  id?: string;
}) {
  const md = size === "md";
  const btnRefs = useRef(new Map<T, HTMLButtonElement>());
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);
  const firstRef = useRef(true);

  useLayoutEffect(() => {
    const measure = () => {
      const el = btnRefs.current.get(value);
      if (el) setThumb({ left: el.offsetLeft, width: el.offsetWidth });
    };
    measure();
    // 字体加载完成后宽度可能变化
    document.fonts?.ready.then(measure);
    // 铺满时宽度跟着父容器变
    const root = stretch ? btnRefs.current.get(value)?.parentElement : null;
    if (!root) return;
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    return () => ro.disconnect();
  }, [value, items, stretch]);

  const animate = !firstRef.current;
  if (thumb) firstRef.current = false;

  return (
    <div
      className={stretch ? "relative flex w-full" : "relative inline-flex"}
      style={{ background: "var(--fill-search)", borderRadius: md ? 10 : 9, padding: 3, height: md ? 36 : 30 }}
    >
      {thumb && (
        <motion.span
          aria-hidden
          initial={false}
          animate={{ left: thumb.left, width: thumb.width }}
          transition={animate ? { type: "spring", stiffness: 500, damping: 38 } : { duration: 0 }}
          className="absolute bg-[#fff] dark:bg-[#3a3a3c]"
          style={{
            top: 3,
            bottom: 3,
            borderRadius: md ? 8 : 7,
            boxShadow: "0 1px 2px rgba(0,0,0,.08), 0 2px 8px rgba(0,0,0,.06)",
          }}
        />
      )}
      {items.map((it) => {
        const on = it.value === value;
        const Icon = it.icon;
        return (
          <button
            key={it.value}
            ref={(el) => {
              if (el) btnRefs.current.set(it.value, el);
              else btnRefs.current.delete(it.value);
            }}
            type="button"
            onClick={() => onChange(it.value)}
            className={`relative flex items-center font-medium ${stretch ? "min-w-0 flex-1 justify-center" : ""}`}
            style={{
              padding: stretch ? "0 4px" : md ? "0 14px" : "0 12px",
              gap: 6,
              fontSize: md ? 13 : 12,
              color: on ? "var(--text)" : "var(--text-2)",
              borderRadius: md ? 8 : 7,
              transition: "color 150ms var(--ease)",
            }}
          >
            <span className="relative flex items-center" style={{ gap: 6, transform: "translateZ(0)" }}>
              {Icon && <Icon size={md ? 14 : 12} strokeWidth={2} />}
              {it.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}
