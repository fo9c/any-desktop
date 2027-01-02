import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useOnPageActivate } from "../../lib/pageActive";

export interface SelfInfo {
  device_id: string;
  name: string;
  os: string;
  fingerprint: string;
  port: number;
  local_ips?: string[];
  discovery_ok: boolean;
  save_dir: string;
}

export interface LanConfig {
  enabled: boolean;
  device_name: string;
  auto_accept_trusted: boolean;
  save_dir: string | null;
  auto_sync_trusted: boolean;
  sync_ledger: boolean;
  sync_subs: boolean;
  sync_config: boolean;
  sync_clipboard?: boolean;
}

export interface ClipSyncInfo {
  direction: "send" | "receive";
  kind: "text" | "image";
  preview: string;
  peer_name: string;
  ts: number;
}

export interface SyncSummary {
  peer_id: string;
  peer_name: string;
  accounts_merged: number;
  idents_merged: number;
  files_merged: number;
  subs_merged: number;
  configs_merged: number;
  ts: number;
}

export interface PeerView {
  device_id: string;
  name: string;
  os: string;
  ip: string;
  port: number;
  known_ips?: string[];
  fingerprint: string;
  trusted: boolean;
  online: boolean;
  last_seen_ts: number;
  paired_ts: number | null;
}

export interface PairRequestView {
  request_id: string;
  device_id: string;
  name: string;
  os: string;
  ip: string;
  fingerprint: string;
  code: string;
  created_ts: number;
}

export interface TransferView {
  id: string;
  direction: "send" | "receive";
  kind: "file" | "text";
  peer_id: string;
  peer_name: string;
  name: string;
  text: string | null;
  path: string | null;
  preview_path?: string | null;
  is_image?: boolean;
  size: number;
  transferred: number;
  speed_bps?: number | null;
  status: "pending" | "queued" | "transferring" | "done" | "rejected" | "failed";
  error: string | null;
  ts: number;
}

export const MOBILE_PEER_ID = "__mobile_web__";

export interface MobileSessionView {
  active: boolean;
  token: string;
  ip: string;
  ips: string[];
  port: number;
  url: string;
  qr_svg: string;
  connected: boolean;
  client_label: string | null;
  last_seen_ts: number;
}

export interface LanStateView {
  self_info: SelfInfo;
  config: LanConfig;
  peers: PeerView[];
  pending_pairs: PairRequestView[];
  transfers: TransferView[];
  last_sync?: SyncSummary | null;
  last_clip?: ClipSyncInfo | null;
  mobile?: MobileSessionView;
}

export const lanApi = {
  state: () => invoke<LanStateView>("lan_state"),
  updateConfig: (config: LanConfig) =>
    invoke<LanStateView>("lan_update_config", {
      enabled: config.enabled,
      deviceName: config.device_name,
      autoAcceptTrusted: config.auto_accept_trusted,
      saveDir: config.save_dir,
      autoSyncTrusted: config.auto_sync_trusted,
      syncLedger: config.sync_ledger,
      syncSubs: config.sync_subs,
      syncConfig: config.sync_config,
      syncClipboard: config.sync_clipboard,
    }),
  probeAddr: (addr: string) => invoke<PeerView>("lan_probe_addr", { addr }),
  reconnectAll: () => invoke<number>("lan_reconnect_all"),
  reconnectPeer: (deviceId: string) => invoke<boolean>("lan_reconnect_peer", { deviceId }),
  pairRequest: (peerId: string) => invoke<string>("lan_pair_request", { peerId }),
  pairRespond: (requestId: string, accept: boolean) => invoke<void>("lan_pair_respond", { requestId, accept }),
  unpair: (deviceId: string) => invoke<void>("lan_unpair", { deviceId }),
  sendText: (peerId: string, text: string) => invoke<TransferView>("lan_send_text", { peerId, text }),
  sendFiles: (peerId: string, paths: string[]) => invoke<TransferView[]>("lan_send_files", { peerId, paths }),
  sendBytes: (peerId: string, fileName: string, dataB64: string) =>
    invoke<TransferView>("lan_send_bytes", { peerId, fileName, dataB64 }),
  sendClipboard: (peerId: string) => invoke<TransferView[]>("lan_send_clipboard", { peerId }),
  syncNow: (peerId: string) => invoke<SyncSummary>("lan_sync_now", { peerId }),
  respondTransfer: (transferId: string, accept: boolean) => invoke<void>("lan_respond_transfer", { transferId, accept }),
  copyFile: (transferId: string) => invoke<void>("lan_copy_transfer_file", { transferId }),
  openFile: (transferId: string) => invoke<void>("lan_open_transfer_file", { transferId }),
  revealFile: (transferId: string) => invoke<void>("lan_reveal_transfer_file", { transferId }),
  clearTransfers: () => invoke<void>("lan_clear_transfers"),
  retryTransfer: (transferId: string) => invoke<boolean>("lan_retry_transfer", { transferId }),
  cancelQueuedTransfer: (transferId: string) => invoke<void>("lan_cancel_queued_transfer", { transferId }),
  mobileStatus: () => invoke<MobileSessionView>("lan_mobile_status"),
  mobileStart: (ip?: string) => invoke<MobileSessionView>("lan_mobile_start", { ip: ip ?? null }),
  mobileRefresh: () => invoke<MobileSessionView>("lan_mobile_refresh"),
  mobileStop: () => invoke<MobileSessionView>("lan_mobile_stop"),
};

export function useLanState() {
  const [state, setState] = useState<LanStateView | null>(null);

  const refresh = useCallback(() => {
    lanApi
      .state()
      .then(setState)
      .catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    let alive = true;
    const offs: (() => void)[] = [];
    const bind = (event: string, fn: () => void) => {
      listen(event, fn)
        .then((off) => {
          if (alive) offs.push(off);
          else off();
        })
        .catch(() => {});
    };
    bind("lan-peers-changed", refresh);
    bind("lan-pair-request", refresh);
    bind("lan-transfers-cleared", refresh);
    bind("lan-sync-completed", refresh);
    listen<TransferView>("lan-transfer-updated", (e) => {
      if (!alive) return;
      const item = e.payload;
      setState((prev) => {
        if (!prev) return prev;
        const idx = prev.transfers.findIndex((t) => t.id === item.id);
        const next = idx >= 0 ? prev.transfers.map((t, i) => (i === idx ? item : t)) : [item, ...prev.transfers];
        return { ...prev, transfers: next };
      });
    })
      .then((off) => {
        if (alive) offs.push(off);
        else off();
      })
      .catch(() => {});

    return () => {
      alive = false;
      offs.forEach((f) => f());
    };
  }, [refresh]);

  useOnPageActivate(refresh);

  return { state, setState, refresh };
}

/** 跨模块共享的当前选中目标设备 ID：在「设备互联」里点去互传/去同步时自动聚焦该设备。 */
let sharedPeerId: string | null = null;
const peerListeners = new Set<() => void>();

export function setSelectedPeerId(id: string | null) {
  if (sharedPeerId === id) return;
  sharedPeerId = id;
  peerListeners.forEach((f) => f());
}

export function useSelectedPeerId(): [string | null, (id: string | null) => void] {
  const id = useSyncExternalStore(
    (fn) => {
      peerListeners.add(fn);
      return () => peerListeners.delete(fn);
    },
    () => sharedPeerId,
  );
  return [id, setSelectedPeerId];
}
