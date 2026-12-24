import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import Squircle from "./Squircle";

export interface GroupedListRow {
  icon?: LucideIcon;
  title: string;
  value?: ReactNode;
  /** 右侧附加图标，例如 chevron-right */
  rightIcon?: LucideIcon;
  onClick?: () => void;
  /** default 默认文字色；danger 时图标和文字都用 var(--fail) */
  tone?: "default" | "danger";
  /** 数值左边的附加内容（例如 StatusDot），与数值间距 8 */
  accessory?: ReactNode;
  /** 替代左侧图标的槽位（例如 StatusDot），占 16px 宽、垂直居中 */
  leading?: ReactNode;
}

interface GroupedListProps {
  /** 分组标题，放在容器外面上方 */
  title?: string;
  rows: GroupedListRow[];
}

/** 仿 macOS 设置的分组列表：容器 Squircle(14)，行高 40，分隔线从文字起点开始到容器右边缘。 */
export default function GroupedList({ title, rows }: GroupedListProps) {
  return (
    <div>
      {title && (
        <div className="mb-[8px] ml-inset text-[13px] leading-[16px] font-semibold text-text-2">{title}</div>
      )}
      <Squircle radius={14} className="bg-bg-sub py-1">
        {rows.map((row, i) => {
          const Icon = row.icon;
          const RightIcon = row.rightIcon;
          const isLast = i === rows.length - 1;
          const clickable = !!row.onClick;
          const danger = row.tone === "danger";
          const Tag = clickable ? "button" : "div";
          return (
            <Tag
              key={i}
              type={clickable ? "button" : undefined}
              onClick={row.onClick}
              className={`group relative flex h-[40px] w-full items-center text-left ${clickable ? "cursor-default" : ""}`}
            >
              {clickable && (
                <span className="pointer-events-none absolute inset-y-0 left-1 right-1 rounded-press opacity-0 transition-opacity duration-fast ease-standard group-active:opacity-100 group-active:bg-fill-selected" />
              )}
              <span className="relative flex h-full min-w-0 flex-1 items-center px-inset">
                {row.leading ? (
                  <span className="mr-[10px] flex h-[16px] w-[16px] shrink-0 items-center justify-center">{row.leading}</span>
                ) : (
                  Icon && (
                    <Icon
                      size={16}
                      className="mr-[10px] shrink-0"
                      style={{ color: danger ? "var(--fail)" : "var(--text-2)" }}
                    />
                  )
                )}
                <span
                  className="min-w-0 flex-1 truncate text-body"
                  style={{ color: danger ? "var(--fail)" : "var(--text)" }}
                >
                  {row.title}
                </span>
                {row.accessory && <span className="ml-2 flex shrink-0 items-center">{row.accessory}</span>}
                {row.value != null && (
                  <span className="ml-2 shrink-0 text-body tabular-nums text-text-2">{row.value}</span>
                )}
                {RightIcon && <RightIcon size={16} className="ml-2 shrink-0 text-text-2" />}
              </span>
              {!isLast && (
                <span
                  className="pointer-events-none absolute bottom-0 right-0 h-[0.5px] bg-line"
                  style={{ left: Icon || row.leading ? "var(--list-text)" : "var(--inset)" }}
                />
              )}
            </Tag>
          );
        })}
      </Squircle>
    </div>
  );
}
