import type { ReactNode } from "react";

/** 模块页操作按钮行（运行 / 停止 / 编辑 / 删除）。标题由 PageLayout 负责，这里不渲染标题。 */
export default function ModuleHeader({ children }: { children?: ReactNode }) {
  return <div className="flex items-center justify-end gap-2">{children}</div>;
}
