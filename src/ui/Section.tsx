import type { ReactNode } from "react";

interface SectionLink {
  label: string;
  onClick?: () => void;
}

interface SectionProps {
  title: string;
  link?: SectionLink;
  /** 右侧自定义控件（例如 Select），与 link 二选一 */
  action?: ReactNode;
  children?: ReactNode;
}

/** 区块标题 20/26/600，可选右侧链接（与标题同一行、基线对齐，13px，accent，无下划线，按压 0.5 透明度，80ms）。标题到内容 12px。 */
export default function Section({ title, link, action, children }: SectionProps) {
  return (
    <div>
      <div className={`flex justify-between ${action ? "items-center" : "items-baseline"}`}>
        <div className="text-title text-text">{title}</div>
        {link && (
          <button
            type="button"
            onClick={link.onClick}
            className="text-[13px] leading-[18px] text-accent no-underline transition-opacity duration-[80ms] active:opacity-50"
          >
            {link.label}
          </button>
        )}
        {action}
      </div>
      <div className="mt-[12px]">{children}</div>
    </div>
  );
}
