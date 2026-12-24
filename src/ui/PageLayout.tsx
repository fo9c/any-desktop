import type { ReactNode } from "react";
import PageTitle from "./PageTitle";

interface PageLayoutProps {
  title: string;
  /** 标题右侧的操作按钮，和大标题同一行、垂直居中 */
  actions?: ReactNode;
  children?: ReactNode;
}

/**
 * 统一页面框架：顶部留出 --page-header（52px），左右 --page-gutter，
 * 内容最大宽度 --page-max 左对齐，标题到第一块内容 --page-title-gap（24px），
 * 区块之间 --section-gap（40px），底部 --page-bottom。页面自身不再设置外边距或宽度。
 */
export default function PageLayout({ title, actions, children }: PageLayoutProps) {
  return (
    <div className="px-gutter pb-page-bottom pt-page-header">
      <div className="flex max-w-page flex-col gap-page-title">
        {actions ? (
          <div className="flex items-center justify-between gap-4">
            <PageTitle>{title}</PageTitle>
            <div className="flex items-center gap-4">{actions}</div>
          </div>
        ) : (
          <PageTitle>{title}</PageTitle>
        )}
        <div className="flex flex-col gap-section">{children}</div>
      </div>
    </div>
  );
}
