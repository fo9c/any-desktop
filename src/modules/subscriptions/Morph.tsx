// 变形按钮：两种状态之间宽度、底色、文字一起过渡（文字叠放交叉淡化），不跳变（DESIGN.md §8）。
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

interface Props {
  active: boolean;
  idle: ReactNode;
  confirm: ReactNode;
  /** 两种状态各自的左右内边距 */
  padIdle?: number;
  padActive?: number;
  className?: string;
  title?: string;
  onClick: (e: React.MouseEvent) => void;
}

export default function Morph({ active, idle, confirm, padIdle = 6, padActive = 10, className = "", title, onClick }: Props) {
  const a = useRef<HTMLSpanElement>(null);
  const b = useRef<HTMLSpanElement>(null);
  const [w, setW] = useState<[number, number] | null>(null);
  useLayoutEffect(() => {
    if (a.current && b.current) setW([a.current.offsetWidth, b.current.offsetWidth]);
  }, [idle, confirm]);
  const width = w ? (active ? w[1] + padActive * 2 : w[0] + padIdle * 2) : undefined;
  return (
    <button type="button" title={title} className={`sb-morph ${active ? "on" : ""} ${className}`} style={{ width }} onClick={onClick}>
      <span ref={a} className="l" style={{ opacity: active ? 0 : 1 }}>
        {idle}
      </span>
      <span ref={b} className="l" style={{ opacity: active ? 1 : 0 }}>
        {confirm}
      </span>
    </button>
  );
}
