/** 平台检测：Windows 下启用无边框自定义窗口控制与实体化侧栏底色；macOS 保持原生毛玻璃与红绿灯不变。 */
export function isWindows(): boolean {
  if (typeof window === "undefined") return false;
  const isDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
  if (isDev && new URLSearchParams(window.location.search).get("os") === "win") {
    return true;
  }
  return /Windows/i.test(navigator.userAgent);
}

export function initPlatformClass(): void {
  if (typeof document === "undefined") return;
  if (isWindows()) {
    document.documentElement.classList.add("is-win");
  }
}
