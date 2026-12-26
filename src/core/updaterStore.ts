import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export type UpdaterState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; update: Update }
  | { kind: "downloading"; percent: number | null; version: string; update: Update; silent: boolean }
  | { kind: "ready"; update: Update; downloadedAt: number }
  | { kind: "restarting"; version: string }
  | { kind: "error"; message: string; update?: Update };

export interface UpdaterSnapshot {
  version: string;
  state: UpdaterState;
  autoDownload: boolean;
  dismissedVersion: string | null;
}

const AUTO_DOWNLOAD_KEY = "any:auto-download-update";
const PERIODIC_CHECK_MS = 30 * 60 * 1000;
const FOCUS_CHECK_COOLDOWN_MS = 15 * 60 * 1000;
const TAB_CHECK_COOLDOWN_MS = 15 * 1000;

function readAutoDownloadPref(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(AUTO_DOWNLOAD_KEY) !== "0";
  } catch {
    return true;
  }
}

function isPreviewMockUpdater(): boolean {
  if (typeof window === "undefined") return false;
  return window.location.search.includes("preview=1") && window.location.search.includes("update=");
}

function canRunAutoCheck(): boolean {
  if (typeof window === "undefined") return false;
  const isProd = Boolean((import.meta as unknown as { env?: { PROD?: boolean } }).env?.PROD);
  return isProd || isPreviewMockUpdater();
}

let snap: UpdaterSnapshot = {
  version: "—",
  state: { kind: "idle" },
  autoDownload: readAutoDownloadPref(),
  dismissedVersion: null,
};

let versionLoaded = false;
let silentScheduled = false;
let checkInFlight = false;
let downloadInFlight = false;
let lastCheckTs = 0;

const listeners = new Set<() => void>();

function emit(patch: Partial<UpdaterSnapshot>) {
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

function heldUpdate(state: UpdaterState): Update | null {
  switch (state.kind) {
    case "available":
    case "downloading":
    case "ready":
      return state.update;
    case "error":
      return state.update ?? null;
    default:
      return null;
  }
}

async function downloadUpdateObject(update: Update, silent: boolean): Promise<boolean> {
  if (downloadInFlight) return false;
  downloadInFlight = true;
  let total = 0;
  let downloaded = 0;
  emit({
    state: {
      kind: "downloading",
      percent: null,
      version: update.version,
      update,
      silent,
    },
  });
  try {
    await update.download((event) => {
      if (event.event === "Started") {
        total = event.data.contentLength ?? 0;
        downloaded = 0;
        emit({
          state: {
            kind: "downloading",
            percent: total > 0 ? 0 : null,
            version: update.version,
            update,
            silent,
          },
        });
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
        const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
        emit({
          state: {
            kind: "downloading",
            percent,
            version: update.version,
            update,
            silent,
          },
        });
      } else if (event.event === "Finished") {
        emit({
          state: {
            kind: "downloading",
            percent: 100,
            version: update.version,
            update,
            silent,
          },
        });
      }
    });
    // 下载并验签完成：进入就绪态，保留已下载资源等待用户一键重启
    emit({
      state: { kind: "ready", update, downloadedAt: Date.now() },
      dismissedVersion: snap.dismissedVersion === update.version ? snap.dismissedVersion : null,
    });
    return true;
  } catch (err) {
    if (silent) {
      // 静默下载失败时不弹刺眼错误，回退到 available 状态，允许进入设置页重试或下次自动重拉
      emit({ state: { kind: "available", update } });
    } else {
      emit({ state: { kind: "error", message: `下载更新失败：${err}`, update } });
    }
    return false;
  } finally {
    downloadInFlight = false;
  }
}

export async function checkForUpdate(silent = false): Promise<void> {
  if (checkInFlight || downloadInFlight || snap.state.kind === "restarting") return;
  checkInFlight = true;
  const prevState = snap.state;
  if (!silent && prevState.kind !== "ready") {
    emit({ state: { kind: "checking" } });
  }
  try {
    lastCheckTs = Date.now();
    const update = await check();
    if (update) {
      // 如果这个版本已经在后台下载就绪，直接沿用，释放这次检查返回的冗余句柄
      if (prevState.kind === "ready" && prevState.update.version === update.version) {
        update.close().catch(() => {});
        emit({ state: prevState });
        return;
      }
      // 如果之前持有一个旧版本资源，释放它
      const old = heldUpdate(prevState);
      if (old && old !== update) {
        old.close().catch(() => {});
      }
      if (snap.autoDownload) {
        // 先释放 check 锁再进入下载，避免状态阻塞
        checkInFlight = false;
        await downloadUpdateObject(update, silent);
        return;
      }
      emit({ state: { kind: "available", update } });
    } else {
      // 如果之前已下载就绪，避免被临时网络/缓存抖动误清；否则标为已是最新
      if (prevState.kind === "ready") {
        emit({ state: prevState });
      } else {
        const old = heldUpdate(prevState);
        if (old) old.close().catch(() => {});
        emit({ state: { kind: "latest" } });
      }
    }
  } catch (err) {
    if (!silent) {
      if (prevState.kind === "ready") {
        emit({ state: prevState });
      } else {
        emit({ state: { kind: "error", message: `检查更新失败：${err}`, update: heldUpdate(prevState) ?? undefined } });
      }
    } else if (prevState.kind === "checking") {
      emit({ state: { kind: "idle" } });
    }
  } finally {
    checkInFlight = false;
  }
}

/** 手动触发下载当前待下载版本（例如关闭了自动下载，或下载出错后点重试）。 */
export async function downloadUpdate(silent = false): Promise<void> {
  const target = heldUpdate(snap.state);
  if (!target) {
    await checkForUpdate(silent);
    return;
  }
  await downloadUpdateObject(target, silent);
}

/** 安装已经下好的更新包并重启应用；若尚未下载则先下载再安装重启。 */
export async function restartToUpdate(): Promise<void> {
  if (snap.state.kind === "restarting" || downloadInFlight) return;
  if (snap.state.kind === "ready") {
    const { update } = snap.state;
    emit({ state: { kind: "restarting", version: update.version } });
    try {
      // 安装前先注销托盘图标并释放单实例锁，避免 Windows 更新后托盘出现双图标
      await invoke("prepare_for_update").catch(() => {});
      await update.install();
      await relaunch();
    } catch (err) {
      emit({ state: { kind: "error", message: `安装更新失败：${err}` } });
    }
    return;
  }
  if (snap.state.kind === "available" || (snap.state.kind === "error" && snap.state.update)) {
    const target = snap.state.update;
    if (!target) return;
    const ok = await downloadUpdateObject(target, false);
    if (ok) {
      await restartToUpdate();
    }
  }
}

export function setAutoDownload(enabled: boolean): void {
  try {
    window.localStorage.setItem(AUTO_DOWNLOAD_KEY, enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
  emit({ autoDownload: enabled });
  if (enabled && snap.state.kind === "available" && !downloadInFlight) {
    void downloadUpdateObject(snap.state.update, true);
  }
}

export function dismissUpdateBanner(version: string): void {
  emit({ dismissedVersion: version });
}

/** 进入「设置 → 常规与更新」时静默确保已检查/自动下载，免去每次手动点击。 */
export function ensureCheckedOnGeneralTab(): void {
  ensureVersion();
  if (!canRunAutoCheck()) return;
  if (snap.state.kind === "ready" || snap.state.kind === "downloading" || snap.state.kind === "restarting" || snap.state.kind === "checking") {
    return;
  }
  if (snap.state.kind === "available" && snap.autoDownload) {
    void downloadUpdateObject(snap.state.update, true);
    return;
  }
  if (Date.now() - lastCheckTs >= TAB_CHECK_COOLDOWN_MS) {
    void checkForUpdate(true);
  }
}

/** 启动后延迟静默检查更新 + 每 30 分钟后台巡检 + 窗口回前台按需静默检查，发现新版自动下载。 */
export function startSilentUpdateCheck(): void {
  ensureVersion();
  if (silentScheduled || typeof window === "undefined") return;
  silentScheduled = true;
  if (!canRunAutoCheck()) return;

  const initialDelay = isPreviewMockUpdater() ? 220 : 3000;
  window.setTimeout(() => {
    void checkForUpdate(true);
  }, initialDelay);

  if (isPreviewMockUpdater()) return;

  window.setInterval(() => {
    if (snap.state.kind === "idle" || snap.state.kind === "latest" || snap.state.kind === "available" || snap.state.kind === "error") {
      void checkForUpdate(true);
    }
  }, PERIODIC_CHECK_MS);

  window.addEventListener("focus", () => {
    if (
      Date.now() - lastCheckTs >= FOCUS_CHECK_COOLDOWN_MS &&
      (snap.state.kind === "idle" || snap.state.kind === "latest" || snap.state.kind === "error")
    ) {
      void checkForUpdate(true);
    }
  });
}

export function useUpdater(): UpdaterSnapshot {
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
