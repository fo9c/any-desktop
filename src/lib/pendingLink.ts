// 菜单栏小窗口「粘贴作品链接」交给主窗口的采集工具：主窗口收到后先放在这里，
// 采集工具页面挂载或已在前台时取走并解析（页面可能还没挂载，事件不能直接发给它）。
let pending: string | null = null;
const subs = new Set<() => void>();

export function setPendingLink(text: string) {
  pending = text;
  subs.forEach((f) => f());
}

export function takePendingLink(): string | null {
  const t = pending;
  pending = null;
  return t;
}

export function onPendingLink(f: () => void) {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
}
