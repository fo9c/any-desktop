/** 应用内轻量页间跳转总线（支持带目标子标签跳转到设置页，如 settings:sync）。 */
const EVENT_NAME = "any:navigate";
const SETTINGS_TAB_EVENT = "any:settings-tab";

export type SettingsTabId = "general" | "services" | "sync" | "storage";

let pendingSettingsTab: SettingsTabId | null = null;

export function navigateTo(pageId: string): void {
  window.dispatchEvent(new CustomEvent<string>(EVENT_NAME, { detail: pageId }));
}

export function navigateToSettings(tab: SettingsTabId): void {
  pendingSettingsTab = tab;
  window.dispatchEvent(new CustomEvent<SettingsTabId>(SETTINGS_TAB_EVENT, { detail: tab }));
  navigateTo("settings");
}

export function takePendingSettingsTab(): SettingsTabId | null {
  const t = pendingSettingsTab;
  pendingSettingsTab = null;
  return t;
}

export function onSettingsTabRequest(handler: (tab: SettingsTabId) => void): () => void {
  const fn = (e: Event) => {
    const t = (e as CustomEvent<SettingsTabId>).detail;
    if (t) handler(t);
  };
  window.addEventListener(SETTINGS_TAB_EVENT, fn);
  return () => window.removeEventListener(SETTINGS_TAB_EVENT, fn);
}

export function onNavigateRequest(handler: (pageId: string) => void): () => void {
  const fn = (e: Event) => {
    const id = (e as CustomEvent<string>).detail;
    if (typeof id === "string" && id) handler(id);
  };
  window.addEventListener(EVENT_NAME, fn);
  return () => window.removeEventListener(EVENT_NAME, fn);
}
