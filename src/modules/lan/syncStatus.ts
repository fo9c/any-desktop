import { useEffect, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { lanApi, type SyncSummary } from "./api";

interface SyncToast {
  peerName: string;
  ts: number;
}

interface Indicators {
  pendingPairs: number;
  onlineTrusted: number;
}

let recentSync: SyncToast | null = null;
let indicators: Indicators = { pendingPairs: 0, onlineTrusted: 0 };
let hideTimer: number | null = null;
let started = false;

const syncListeners = new Set<() => void>();
const indListeners = new Set<() => void>();

function notifySync() {
  syncListeners.forEach((f) => f());
}
function notifyInd() {
  indListeners.forEach((f) => f());
}

function refreshIndicators() {
  lanApi
    .state()
    .then((s) => {
      const next: Indicators = {
        pendingPairs: s.pending_pairs?.length ?? 0,
        onlineTrusted: (s.peers ?? []).filter((p) => p.trusted && p.online).length,
      };
      if (next.pendingPairs !== indicators.pendingPairs || next.onlineTrusted !== indicators.onlineTrusted) {
        indicators = next;
        notifyInd();
      }
    })
    .catch(() => {});
}

function ensureStarted() {
  if (started || typeof window === "undefined") return;
  started = true;
  refreshIndicators();
  listen<SyncSummary>("lan-sync-completed", (e) => {
    const p = e.payload;
    recentSync = { peerName: p?.peer_name || "已配对设备", ts: p?.ts || Date.now() };
    notifySync();
    if (hideTimer != null) window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      recentSync = null;
      notifySync();
    }, 2800);
    refreshIndicators();
  }).catch(() => {});
  listen("lan-peers-changed", refreshIndicators).catch(() => {});
  listen("lan-pair-request", refreshIndicators).catch(() => {});
}

/** 最近一次局域网同步完成后的 2.8 秒瞬态提示（用于账号 / 订阅页标题旁）。 */
export function useRecentSync(): SyncToast | null {
  useEffect(() => {
    ensureStarted();
  }, []);
  return useSyncExternalStore(
    (fn) => {
      syncListeners.add(fn);
      return () => syncListeners.delete(fn);
    },
    () => recentSync,
  );
}

/** 侧边栏「设备互联」轻量状态：待确认配对数 + 当前在线已信任设备数。 */
export function useLanIndicators(): Indicators {
  useEffect(() => {
    ensureStarted();
  }, []);
  return useSyncExternalStore(
    (fn) => {
      indListeners.add(fn);
      return () => indListeners.delete(fn);
    },
    () => indicators,
  );
}
