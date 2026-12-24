// 内容区滚动容器的共享引用：App 里的滚动 div 通过 callback ref 登记，其他组件用 useScrollContainer 读取。
import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

type SetFn = (el: HTMLElement | null) => void;

const ScrollContainerContext = createContext<HTMLElement | null>(null);
const ScrollContainerSetContext = createContext<SetFn>(() => {});

export function ScrollContainerProvider({ children }: { children: ReactNode }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const set = useCallback<SetFn>((node) => setEl(node), []);
  return (
    <ScrollContainerSetContext.Provider value={set}>
      <ScrollContainerContext.Provider value={el}>{children}</ScrollContainerContext.Provider>
    </ScrollContainerSetContext.Provider>
  );
}

/** 当前滚动容器（挂载前为 null）。 */
export function useScrollContainer(): HTMLElement | null {
  return useContext(ScrollContainerContext);
}

/** 给滚动 div 用的 callback ref。 */
export function useScrollContainerRef(): SetFn {
  return useContext(ScrollContainerSetContext);
}
