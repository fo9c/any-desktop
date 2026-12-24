// 菜单栏小窗口输入框里回车的问题交给主窗口的智能体：主窗口收到后先放在这里，
// 智能体页面挂载后（配置读完、没有正在回答）取走发送；正在回答时排队到回答结束。
let pending: string | null = null;
const subs = new Set<() => void>();

export function setPendingAsk(text: string) {
  pending = text;
  subs.forEach((f) => f());
}

export function takePendingAsk(): string | null {
  const t = pending;
  pending = null;
  return t;
}

export function hasPendingAsk() {
  return pending != null;
}

export function onPendingAsk(f: () => void) {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
}
