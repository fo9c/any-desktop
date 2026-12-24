import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

interface ListRowProps {
  icon: LucideIcon;
  title: string;
  value: ReactNode;
  /** 数值前的附加内容，例如 StatusDot */
  accessory?: ReactNode;
  onClick?: () => void;
}

/** 高 44；行间 0.5px 分隔线由父容器的 divide 或本组件底边提供（最后一行无线）。 */
export default function ListRow({ icon: Icon, title, value, accessory, onClick }: ListRowProps) {
  return (
    <div
      onClick={onClick}
      className="flex h-[44px] items-center gap-3 border-b-hair border-line last:border-b-0"
    >
      <Icon size={16} className="shrink-0 text-text-2" />
      <div className="min-w-0 flex-1 truncate text-body text-text">{title}</div>
      {accessory}
      <div className="shrink-0 text-body tabular-nums text-text-2">{value}</div>
    </div>
  );
}
