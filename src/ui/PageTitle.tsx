import { useEffect, useRef } from "react";
import { useRegisterPageTitle } from "../lib/headerCollapse";
import { usePageId } from "../lib/pageActive";

/** 页面大标题：28/34/700，字距 -0.01em。节点与文字登记给顶栏；卸载时登记 null。 */
export default function PageTitle({ children }: { children: string }) {
  const register = useRegisterPageTitle();
  const pageId = usePageId();
  const ref = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    register(pageId, ref.current, children);
  }, [children, register, pageId]);

  // 卸载时登记 null（只清节点，不改 collapsed）
  useEffect(() => {
    return () => register(pageId, null, "");
  }, [register, pageId]);

  return (
    <h1 ref={ref} className="m-0 text-large-title text-text">
      {children}
    </h1>
  );
}
