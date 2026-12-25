import { useEffect, useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export type UpdaterState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; update: Update }
  | { kind: "downloading"; percent: number | null; version: string }
  | { kind: "restarting"; version: string }
  | { kind: "error"; message: string };

interface Snapshot {
  version: string;
  state: UpdaterState;
}

let snap: Snapshot = { version: "—", state: { kind: "idle" } };
let versionLoaded = false;
let silentScheduled = false;
const listeners = new Set<() => void>();

function emit(patch: Partial<Snapshot>) {
  snap = { ...snap, ...patch };
  listeners.forEach((f) => f());
}

function ensureVersion() {
  if (versionLoaded || typeof window === "undefined") return;
  versionLoaded = true;
  getVersion()
    .then((v) => emit({ version: v }))
    .catch(() => {});
}

export async function checkForUpdate(silent = false): Promise<void> {
  if (!silent) emit({ state: { kind: "checking" } });
  try {
    const update = await check();
    if (update) {
      emit({ state: { kind: "available", update } });
    } else if (!silent || snap.state.kind !== "available") {
      emit({ state: { kind: "latest" } });
    }
  } catch (err) {
    if (!silent) {
      emit({ state: { kind: "error", message: `检查更新失败：${err}` } });
    }
  }
}

export async function installUpdate(): Promise<void> {
  if (snap.state.kind !== "available") return;
  const { update } = snap.state;
  let total = 0;
  let downloaded = 0;
  emit({ state: { kind: "downloading", percent: null, version: update.version } });
  try {
    await update.downloadAndInstall((event) => {
      if (event.event === "Started") {
        total = event.data.contentLength ?? 0;
        downloaded = 0;
        emit({ state: { kind: "downloading", percent: total > 0 ? 0 : null, version: update.version } });
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
        const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
        emit({ state: { kind: "downloading", percent, version: update.version } });
      } else if (event.event === "Finished") {
        emit({ state: { kind: "restarting", version: update.version } });
      }
    });
    emit({ state: { kind: "restarting", version: update.version } });
    await relaunch();
  } catch (err) {
    emit({ state: { kind: "error", message: `更新失败：${err}` } });
  }
}

/** 启动后延迟 3 秒在后台静默检查一次更新（仅生产包），有新版时点亮左下角「设置」蓝点。 */
export function startSilentUpdateCheck(): void {
  ensureVersion();
  if (silentScheduled || typeof window === "undefined") return;
  silentScheduled = true;
  const isProd = Boolean((import.meta as unknown as { env?: { PROD?: boolean } }).env?.PROD);
  if (!isProd) return;
  window.setTimeout(() => {
    void checkForUpdate(true);
  }, 3000);
}

export function useUpdater(): Snapshot {
  useEffect(() => {
    ensureVersion();
  }, []);
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => snap,
  );
}
