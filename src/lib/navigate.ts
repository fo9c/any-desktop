/** 应用内轻量页间跳转总线（供「设备互联」↔「数据传输」/「数据同步」等跨模块联动使用）。 */
const EVENT_NAME = "any:navigate";

export function navigateTo(pageId: string): void {
  window.dispatchEvent(new CustomEvent<string>(EVENT_NAME, { detail: pageId }));
}

export function onNavigateRequest(handler: (pageId: string) => void): () => void {
  const fn = (e: Event) => {
    const id = (e as CustomEvent<string>).detail;
    if (typeof id === "string" && id) handler(id);
  };
  window.addEventListener(EVENT_NAME, fn);
  return () => window.removeEventListener(EVENT_NAME, fn);
}
