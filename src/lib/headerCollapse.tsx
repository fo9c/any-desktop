// 顶栏渐进模糊的状态中枢：
// PageTitle 按 pageId 把自己的 DOM 节点 + 文本登记进来，CollapsingHeader 读取后自己订阅滚动容器计算透明度。
// 注册函数与状态拆成两个 context：注册函数引用永远稳定，避免 ref 回调反复变化。
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

type RegisterFn = (pageId: string, el: HTMLElement | null, text: string) => void;

const HeaderRegisterContext = createContext<RegisterFn | null>(null);

interface HeaderState {
  titleEl: HTMLElement | null;
  title: string;
}

const HeaderStateContext = createContext<HeaderState>({ titleEl: null, title: "" });

/** 供 ui/PageTitle.tsx 调用：获取稳定的登记函数。 */
export function useRegisterPageTitle(): RegisterFn {
  return useContext(HeaderRegisterContext) ?? (() => {});
}

/** 供顶栏组件读取：大标题节点与小标题文字。 */
export function useHeaderCollapseState(): HeaderState {
  return useContext(HeaderStateContext);
}

export function HeaderCollapseProvider({ pageId, children }: { pageId: string; children: ReactNode }) {
  const [titles, setTitles] = useState<Record<string, HeaderState>>({});

  // 依赖为空：函数引用在整个生命周期内不变
  const registerTitle = useCallback<RegisterFn>((id, el, text) => {
    setTitles((prev) => {
      const old = prev[id];
      if (old && old.titleEl === el && old.title === text) return prev;
      return { ...prev, [id]: { titleEl: el, title: text } };
    });
  }, []);

  // 只取当前页的标题
  const current = titles[pageId];
  const state = useMemo<HeaderState>(
    () => ({ titleEl: current?.titleEl ?? null, title: current?.title ?? "" }),
    [current],
  );

  return (
    <HeaderRegisterContext.Provider value={registerTitle}>
      <HeaderStateContext.Provider value={state}>{children}</HeaderStateContext.Provider>
    </HeaderRegisterContext.Provider>
  );
}
