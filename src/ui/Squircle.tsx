import { useEffect, useRef, useState, type ReactNode, type HTMLAttributes } from "react";
import { getSvgPath } from "figma-squircle";

interface SquircleProps extends Omit<HTMLAttributes<HTMLDivElement>, "className" | "children"> {
  radius: number;
  className?: string;
  children?: ReactNode;
  /** 是否画 0.5px 描边 */
  border?: boolean;
  /** 描边颜色和线宽（路径被裁掉外侧一半，看得见的宽度是一半）；不给就是 0.5px 的 --line */
  borderColor?: string;
  borderWidth?: number;
  /** 玻璃边缘：1px 渐变亮边 + 0.5px 外轮廓 */
  rim?: boolean;
}

/** 苹果式连续曲率圆角容器：用 figma-squircle 生成路径做 clip-path 裁剪，随尺寸变化重新计算。 */
export default function Squircle({ radius, className = "", children, border = false, borderColor, borderWidth, rim = false, style, ...rest }: SquircleProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 首次渲染立即取一次尺寸，不等 ResizeObserver 回调
    setSize({ width: el.offsetWidth, height: el.offsetHeight });
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const box = entry.borderBoxSize[0];
      setSize({ width: box.inlineSize, height: box.blockSize });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const path =
    size && size.width > 0 && size.height > 0
      ? getSvgPath({ width: size.width, height: size.height, cornerRadius: radius, cornerSmoothing: 0.6 })
      : null;

  return (
    <div
      ref={ref}
      className={`${/\b(absolute|fixed|sticky)\b/.test(className) ? "" : "relative "}${className}`}
      style={{ ...style, clipPath: path ? `path('${path}')` : undefined }}
      {...rest}
    >
      {children}
      {rim && size && path && (
        <svg
          className="pointer-events-none absolute inset-0"
          width={size.width}
          height={size.height}
          style={{ pointerEvents: "none" }}
        >
          <defs>
            <linearGradient id="squircle-rim" gradientUnits="objectBoundingBox" x1="0" y1="0" x2="0.85" y2="1">
              <stop offset="0%" style={{ stopColor: "var(--glass-rim-top)" }} />
              <stop offset="38%" style={{ stopColor: "var(--glass-rim-mid)" }} />
              <stop offset="100%" style={{ stopColor: "var(--glass-rim-bottom)" }} />
            </linearGradient>
          </defs>
          {/* 形状被 clip-path 裁切，描边只有内侧一半可见：rim 3.5px 露出清晰玻璃内倒角亮边，外轮廓 1px 露出 0.5px 锐利玻璃边界 */}
          <path d={path} fill="none" stroke="url(#squircle-rim)" strokeWidth={3.5} />
          <path d={path} fill="none" strokeWidth={1.2} style={{ stroke: "var(--glass-edge)" }} />
        </svg>
      )}
      {border && size && path && (
        <svg
          className="pointer-events-none absolute inset-0"
          width={size.width}
          height={size.height}
          style={{ pointerEvents: "none" }}
        >
          <path d={path} fill="none" strokeWidth={borderWidth ?? 0.5} style={{ stroke: borderColor ?? "var(--line)", transition: "stroke 0.6s, stroke-width 0.6s" }} />
        </svg>
      )}
    </div>
  );
}
