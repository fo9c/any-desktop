// 页面常驻后，每个页面知道自己是不是当前页：不在前台时暂停定时器/轮询，回到前台时静默刷新。
import { createContext, useContext, useEffect, useRef } from "react";

export interface PageContextValue {
  pageId: string;
  active: boolean;
}

export const PageContext = createContext<PageContextValue>({ pageId: "", active: true });

export function usePageId(): string {
  return useContext(PageContext).pageId;
}

/** 当前页面是否在前台。 */
export function usePageActive(): boolean {
  return useContext(PageContext).active;
}

/** 页面从后台回到前台时调用 cb（首次挂载不调用）。 */
export function useOnPageActivate(cb: () => void) {
  const active = usePageActive();
  const prev = useRef(active);
  const cbRef = useRef(cb);
  cbRef.current = cb;
  useEffect(() => {
    if (active && !prev.current) cbRef.current();
    prev.current = active;
  }, [active]);
}
