import { useEffect, useMemo, useState } from "react";
import { confirm, open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  Archive,
  Database,
  FolderOpen,
  Laptop,
  Lock,
  Monitor,
  Radio,
  RefreshCw,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { Button, PageTitle } from "../../ui";
import { dataApi, formatAgo, formatBytes } from "../../services";
import { navigateTo } from "../../lib/navigate";
import type { ModuleDef } from "../../core/types";
import { lanApi, useLanState, useSelectedPeerId, type PeerView } from "../lan/api";
import "../lan/lan.css";

const osLabel = (os: string) => (os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux");

/** 数据同步：基于底层「设备互联」的独立端到端加密同步与本地备份迁移工作台。 */
export default function LanSyncView({ module }: { module: ModuleDef }) {
  const { state, setState, refresh } = useLanState();
  const [selectedId, setSelectedId] = useSelectedPeerId();
  const [syncBusy, setSyncBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "info" | "ok" | "err"; text: string } | null>(null);

  const trustedPeers = useMemo(() => (state?.peers ?? []).filter((p) => p.trusted), [state?.peers]);

  useEffect(() => {
    if (trustedPeers.length === 0) return;
    const existing = selectedId ? trustedPeers.find((p) => p.device_id === selectedId) : null;
    if (existing && (existing.online || !trustedPeers.some((p) => p.online))) return;
    const preferred = trustedPeers.find((p) => p.online) ?? trustedPeers[0];
    setSelectedId(preferred?.device_id ?? null);
  }, [trustedPeers, selectedId, setSelectedId]);

  const selectedPeer: PeerView | null = useMemo(
    () => trustedPeers.find((p) => p.device_id === selectedId) ?? trustedPeers[0] ?? null,
    [trustedPeers, selectedId],
  );

  function flash(kind: "info" | "ok" | "err", text: string) {
    setNotice({ kind, text });
  }

  async function saveConfig(patch: Partial<NonNullable<typeof state>["config"]>) {
    if (!state) return;
    const next = { ...state.config, ...patch };
    const updated = await lanApi.updateConfig(next).catch((err) => {
      flash("err", `保存失败：${err}`);
      return null;
    });
    if (updated) setState(updated);
  }

  async function runSyncNow() {
    if (!selectedPeer) {
      flash("err", "请先在「设备互联」中配对一台设备");
      return;
    }
    setSyncBusy(true);
    flash("info", `正在与「${selectedPeer.name}」端到端加密同步…`);
    try {
      const sum = await lanApi.syncNow(selectedPeer.device_id);
      const total = sum.accounts_merged + sum.idents_merged + sum.subs_merged + sum.files_merged + sum.configs_merged;
      flash(
        "ok",
        total > 0
          ? `同步完成：合入 ${sum.accounts_merged} 个账号、${sum.idents_merged} 条绑定项、${sum.subs_merged} 条订阅、${sum.files_merged} 个附件`
          : `已与「${selectedPeer.name}」对齐，两边数据已是最新`,
      );
      refresh();
    } catch (err) {
      flash("err", `同步失败：${err}`);
    } finally {
      setSyncBusy(false);
    }
  }

  async function exportBackupHere() {
    const name = await dataApi.backupFileName();
    const dest = await saveDialog({ defaultPath: name, title: "导出备份", filters: [{ name: "Zip", extensions: ["zip"] }] });
    if (!dest) return;
    setSyncBusy(true);
    try {
      const size = await dataApi.exportBackup(dest);
      flash("ok", `已导出备份（${formatBytes(size)}）：${dest}`);
    } catch (err) {
      flash("err", `导出失败：${err}`);
    } finally {
      setSyncBusy(false);
    }
  }

  async function importBackupHere() {
    const src = await openDialog({ title: "选择备份文件", multiple: false, filters: [{ name: "Zip", extensions: ["zip"] }] });
    if (typeof src !== "string") return;
    const ok = await confirm(`将从以下备份恢复数据库、配置和附件：\n${src}\n\n本机互联身份与配对信任会保留，恢复后自动重启 Any。`, {
      title: "从备份导入恢复",
      kind: "warning",
      okLabel: "导入并重启",
      cancelLabel: "取消",
    });
    if (!ok) return;
    setSyncBusy(true);
    try {
      await dataApi.importBackup(src);
    } catch (err) {
      flash("err", `导入失败：${err}`);
      setSyncBusy(false);
    }
  }

  return (
    <div className="lan-page">
      <div className="lan-shell">
        {/* 顶栏 */}
        <div className="lan-head">
          <PageTitle>{module.title}</PageTitle>

          <div className="lan-self">
            <span className={`lan-dot ${selectedPeer?.online ? "ok" : ""}`} />
            <span>
              {selectedPeer
                ? `${selectedPeer.name} · ${selectedPeer.online ? "在线可同步" : "离线"}`
                : "未配对同步设备"}
            </span>
          </div>

          <div className="lan-head-actions">
            <button type="button" onClick={() => navigateTo("lan")} className="lan-pill-btn">
              <Radio size={13} />
              <span>管理设备</span>
            </button>
          </div>
        </div>

        {/* 状态提示 */}
        {notice && (
          <div className={`lan-notice ${notice.kind}`}>
            <span>{notice.text}</span>
            <button type="button" onClick={() => setNotice(null)} style={{ color: "inherit", opacity: 0.7 }}>
              <X size={13} />
            </button>
          </div>
        )}

        {/* 已配对同步目标条 */}
        {trustedPeers.length > 0 && (
          <div className="lan-peers">
            {trustedPeers.map((peer) => {
              const active = peer.device_id === selectedPeer?.device_id;
              return (
                <div
                  key={peer.device_id}
                  onClick={() => setSelectedId(peer.device_id)}
                  className={`lan-peer ${active ? "selected" : ""}`}
                >
                  <div className="lan-avatar">
                    {peer.os === "windows" ? <Monitor size={17} strokeWidth={1.8} /> : <Laptop size={17} strokeWidth={1.8} />}
                    <span className={`lan-avatar-dot ${peer.online ? "ok" : ""}`} />
                  </div>
                  <div className="lan-peer-meta">
                    <div className="lan-peer-name">
                      <span>{peer.name}</span>
                      <ShieldCheck size={13} style={{ color: "var(--ok)", flex: "none" }} />
                    </div>
                    <div className="lan-peer-sub">
                      {peer.online ? `${peer.ip} · ${osLabel(peer.os)}` : `离线 · ${osLabel(peer.os)}`}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* 主同步工作区 */}
        <div className="lan-sync-wrap">
          <div className="lan-sync-card">
            <div className="lan-sync-hero">
              <div className="lan-sync-hero-left">
                <div className="lan-sync-icon">
                  <Lock size={19} strokeWidth={1.9} />
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 15, fontWeight: 600, color: "var(--text)" }}>局域网端到端加密同步</span>
                    <span className="lan-sync-badge">X25519 · ChaCha20</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 4 }}>
                    {state?.last_sync
                      ? `上次与「${state.last_sync.peer_name}」同步于 ${formatAgo(state.last_sync.ts)}`
                      : selectedPeer
                        ? `将通过「设备互联」安全通道与「${selectedPeer.name}」双向合并最新数据`
                        : "请先在「设备互联」中配对一台设备，即可开启端到端双向同步"}
                  </div>
                </div>
              </div>
              {selectedPeer ? (
                <Button variant="primary" disabled={syncBusy || !selectedPeer.online} onClick={() => void runSyncNow()}>
                  <RefreshCw size={14} className={syncBusy ? "lan-spin" : ""} />
                  {syncBusy ? "同步中…" : "立即双向同步"}
                </Button>
              ) : (
                <Button variant="primary" onClick={() => navigateTo("lan")}>
                  前往设备互联
                </Button>
              )}
            </div>

            {state && (
              <div className="lan-sync-rows">
                <button
                  type="button"
                  className="lan-sync-row clickable"
                  onClick={() => void saveConfig({ auto_sync_trusted: !state.config.auto_sync_trusted })}
                >
                  <div className="lan-sync-row-left">
                    <div>
                      <div className="lan-sync-row-title">回到同一 Wi-Fi 时自动同步</div>
                      <div className="lan-sync-row-sub">已记住设备自动重连上线后静默完成双向合并</div>
                    </div>
                  </div>
                  <span className={`lan-switch ${state.config.auto_sync_trusted ? "on" : ""}`} />
                </button>
                <button
                  type="button"
                  className="lan-sync-row clickable"
                  onClick={() => void saveConfig({ sync_ledger: !state.config.sync_ledger })}
                >
                  <div className="lan-sync-row-left">
                    <div>
                      <div className="lan-sync-row-title">账号台账与附件</div>
                      <div className="lan-sync-row-sub">同步账号密码、邮箱/手机/社交绑定与恢复码附件</div>
                    </div>
                  </div>
                  <span className={`lan-switch ${state.config.sync_ledger ? "on" : ""}`} />
                </button>
                <button
                  type="button"
                  className="lan-sync-row clickable"
                  onClick={() => void saveConfig({ sync_subs: !state.config.sync_subs })}
                >
                  <div className="lan-sync-row-left">
                    <div>
                      <div className="lan-sync-row-title">订阅管理</div>
                      <div className="lan-sync-row-sub">同步订阅分组、项目金额、到期日与续费记录</div>
                    </div>
                  </div>
                  <span className={`lan-switch ${state.config.sync_subs ? "on" : ""}`} />
                </button>
                <button
                  type="button"
                  className="lan-sync-row clickable"
                  onClick={() => void saveConfig({ sync_config: !state.config.sync_config })}
                >
                  <div className="lan-sync-row-left">
                    <div>
                      <div className="lan-sync-row-title">基础配置</div>
                      <div className="lan-sync-row-sub">同步汇率偏好与网络监控配置（不同步缓存和日志）</div>
                    </div>
                  </div>
                  <span className={`lan-switch ${state.config.sync_config ? "on" : ""}`} />
                </button>
              </div>
            )}
          </div>

          <div className="lan-sync-card">
            <div className="lan-sync-hero" style={{ borderBottom: 0 }}>
              <div className="lan-sync-hero-left">
                <div className="lan-sync-icon" style={{ background: "var(--fill-search)", color: "var(--text-2)" }}>
                  <Database size={18} strokeWidth={1.8} />
                </div>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text)" }}>本地备份与离线迁移</div>
                  <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 3 }}>
                    导出或导入完整 .zip 备份包（导入时保留本机设备配对信息）
                  </div>
                </div>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <Button variant="secondary" disabled={syncBusy} onClick={() => void exportBackupHere()}>
                  <Archive size={14} />
                  导出备份
                </Button>
                <Button variant="secondary" disabled={syncBusy} onClick={() => void importBackupHere()}>
                  <Upload size={14} />
                  导入恢复
                </Button>
                <Button variant="secondary" onClick={() => void dataApi.reveal()}>
                  <FolderOpen size={14} />
                  数据目录
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
