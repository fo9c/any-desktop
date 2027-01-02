import { useState } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowLeftRight,
  Check,
  Clipboard,
  Laptop,
  Link2,
  Monitor,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Wifi,
} from "lucide-react";
import { Button, PageTitle } from "../../ui";
import { formatAgo } from "../../services";
import { navigateTo, navigateToSettings } from "../../lib/navigate";
import type { ModuleDef } from "../../core/types";
import { lanApi, setSelectedPeerId, useLanState, type PeerView } from "./api";
import LanToast, { type ToastMsg } from "./LanToast";
import "./lan.css";

const osLabel = (os: string) => (os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux");

/** 设备互联：底层连接管理中枢（本机身份、IP 直连、配对信任、记住历史地址与自动重连）。 */
export default function LanHubView({ module }: { module: ModuleDef }) {
  const { state, setState, refresh } = useLanState();
  const [probeAddr, setProbeAddr] = useState("");
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<ToastMsg | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const peers = state?.peers ?? [];
  const trustedPeers = peers.filter((p) => p.trusted);
  const nearbyPeers = peers.filter((p) => !p.trusted && p.online);
  const onlineTrustedCount = trustedPeers.filter((p) => p.online).length;
  const myIp = state?.self_info.local_ips?.[0] ?? "";

  function flash(kind: "info" | "ok" | "err", text: string) {
    setNotice({ kind, text });
  }

  async function copyRaw(key: string, value: string) {
    if (!value) return;
    await writeText(value).catch(() => navigator.clipboard.writeText(value));
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1400);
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

  async function commitName() {
    setEditingName(false);
    const trimmed = nameDraft.trim();
    if (!state || !trimmed || trimmed === state.config.device_name) return;
    await saveConfig({ device_name: trimmed });
  }

  async function scanAndReconnectAll() {
    setScanning(true);
    flash("info", "正在探测同局域网设备并重连已记住设备…");
    try {
      const n = await lanApi.reconnectAll();
      refresh();
      flash("ok", n > 0 ? `已重新连接 ${n} 台受信任设备` : "扫描完成，暂未发现新的在线设备");
    } catch (err) {
      flash("err", `扫描失败：${err}`);
    } finally {
      setScanning(false);
    }
  }

  async function reconnectOne(peer: PeerView) {
    setReconnectingId(peer.device_id);
    flash("info", `正在尝试重连「${peer.name}」…`);
    try {
      const ok = await lanApi.reconnectPeer(peer.device_id);
      refresh();
      flash(
        ok ? "ok" : "info",
        ok
          ? `已重新连上「${peer.name}」`
          : `暂未连上「${peer.name}」，请确认对方已打开 Any 且处于同一 Wi-Fi`,
      );
    } catch (err) {
      flash("err", `重连失败：${err}`);
    } finally {
      setReconnectingId(null);
    }
  }

  async function connectAndPair() {
    const addr = probeAddr.trim();
    if (!addr) return;
    setBusy(true);
    flash("info", `正在连接 ${addr}…`);
    try {
      const peer = await lanApi.probeAddr(addr);
      setSelectedPeerId(peer.device_id);
      setProbeAddr("");
      refresh();
      if (peer.trusted) {
        flash("ok", `已连上已信任设备「${peer.name}」`);
      } else {
        flash("info", `已找到「${peer.name}」，正在发起配对，请在对方窗口确认…`);
        try {
          const code = await lanApi.pairRequest(peer.device_id);
          flash("ok", `已与「${peer.name}」完成配对（配对码 ${code}），后续回到同一局域网将自动重连`);
          refresh();
        } catch (pairErr) {
          flash("err", `已发现「${peer.name}」，但配对未完成：${pairErr}`);
        }
      }
    } catch (err) {
      flash("err", `连接失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function pair(peer: PeerView) {
    setBusy(true);
    flash("info", `等待「${peer.name}」确认配对…`);
    try {
      const code = await lanApi.pairRequest(peer.device_id);
      setSelectedPeerId(peer.device_id);
      flash("ok", `已与「${peer.name}」完成配对（配对码 ${code}），后续回到同一局域网将自动重连`);
      refresh();
    } catch (err) {
      flash("err", `配对未完成：${err}`);
    } finally {
      setBusy(false);
    }
  }

  function jumpToTransfer(peerId: string) {
    setSelectedPeerId(peerId);
    navigateTo("lan-transfer");
  }

  function jumpToSyncSettings(peerId: string) {
    setSelectedPeerId(peerId);
    navigateToSettings("sync");
  }

  return (
    <div className="lan-page">
      <div className="lan-shell">
        {/* 顶栏 */}
        <div className="lan-head">
          <PageTitle>{module.title}</PageTitle>

          <div className="lan-self">
            <span className={`lan-dot ${onlineTrustedCount > 0 ? "ok" : ""}`} />
            <span>
              {onlineTrustedCount > 0 ? `${onlineTrustedCount} 台设备已连接` : state?.config.enabled ? "等待设备上线" : "已暂停"}
            </span>
          </div>

          <div className="lan-head-actions">
            <button
              type="button"
              disabled={scanning || !state?.config.enabled}
              onClick={() => void scanAndReconnectAll()}
              className="lan-pill-btn"
            >
              <RefreshCw size={13} className={scanning ? "lan-spin" : ""} />
              <span>{scanning ? "扫描中…" : "扫描重连"}</span>
            </button>
            {state && (
              <button
                type="button"
                title={state.config.enabled ? "点击暂停局域网互联" : "点击恢复局域网互联"}
                onClick={() => void saveConfig({ enabled: !state.config.enabled })}
                className="lan-pill-btn"
                style={{ gap: 8, paddingRight: 8 }}
              >
                <span>{state.config.enabled ? "已开启" : "已暂停"}</span>
                <span className={`lan-switch ${state.config.enabled ? "on" : ""}`} />
              </button>
            )}
          </div>
        </div>

        {/* 主滚动区 */}
        <div className="lan-hub-scroll">
          {/* 本机连接身份卡 */}
          <div className="lan-hub-card">
            <div className="lan-hub-self">
              <div className="lan-hub-self-left">
                <div className="lan-sync-icon">
                  {state?.self_info.os === "windows" ? <Monitor size={20} strokeWidth={1.8} /> : <Laptop size={20} strokeWidth={1.8} />}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    {editingName ? (
                      <input
                        autoFocus
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                        onBlur={() => void commitName()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void commitName();
                          if (e.key === "Escape") setEditingName(false);
                        }}
                        className="lan-self-input"
                        style={{ width: 160, fontSize: 14, fontWeight: 600 }}
                      />
                    ) : (
                      <button
                        type="button"
                        title="点击修改本机名称"
                        onClick={() => {
                          setNameDraft(state?.config.device_name ?? "");
                          setEditingName(true);
                        }}
                        style={{ fontSize: 14, fontWeight: 600, color: "var(--text)" }}
                      >
                        {state?.config.device_name || "本机"}
                      </button>
                    )}
                    <span className="lan-sync-badge">
                      <Wifi size={11} />
                      自动重连
                    </span>
                    {state && (
                      <button
                        type="button"
                        title="跨端通用剪贴板：Mac 与 Windows 自动同步复制的文字/网址与截图（不同步文件）"
                        onClick={() => void saveConfig({ sync_clipboard: !(state.config.sync_clipboard ?? true) })}
                        className="lan-sync-badge"
                        style={{
                          cursor: "pointer",
                          opacity: (state.config.sync_clipboard ?? true) ? 1 : 0.55,
                        }}
                      >
                        <Clipboard size={11} />
                        {(state.config.sync_clipboard ?? true) ? "通用剪贴板" : "剪贴板已关"}
                      </button>
                    )}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 3, fontFamily: "var(--font-mono)" }}>
                    {osLabel(state?.self_info.os ?? "macos")} · 端口 {state?.self_info.port || 45822} · 指纹{" "}
                    {state?.self_info.fingerprint || "—"}
                  </div>
                </div>
              </div>

              <div className="lan-hub-self-right">
                {myIp ? (
                  <button
                    type="button"
                    title="点击复制本机局域网 IP"
                    onClick={() => void copyRaw("my-ip", myIp)}
                    className={`lan-ip-pill ${copiedKey === "my-ip" ? "ok" : ""}`}
                    style={{ height: 28, padding: "0 12px", fontSize: 12 }}
                  >
                    {copiedKey === "my-ip" ? <Check size={12} /> : null}
                    {copiedKey === "my-ip" ? "已复制 IP" : myIp}
                  </button>
                ) : (
                  <span style={{ fontSize: 12, color: "var(--text-3)" }}>未检测到局域网 IP</span>
                )}
              </div>
            </div>
          </div>

          {/* 直连添加设备条（常驻可见，IP 直连一步配对） */}
          <div className="lan-hub-connect">
            <Link2 size={15} style={{ color: "var(--text-2)", flex: "none" }} />
            <input
              value={probeAddr}
              onChange={(e) => setProbeAddr(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void connectAndPair()}
              placeholder="输入对方局域网 IP（如 192.168.0.101），回车直连并配对"
              spellCheck={false}
              className="lan-hub-connect-input"
            />
            <Button variant="primary" disabled={busy || !probeAddr.trim()} onClick={() => void connectAndPair()}>
              连接并配对
            </Button>
          </div>

          {/* 来电式配对确认横幅 */}
          <AnimatePresence initial={false}>
            {state?.pending_pairs.map((req) => (
              <motion.div
                key={req.request_id}
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                className="lan-pair-banner"
              >
                <div className="lan-pair-info">
                  <div className="lan-avatar" style={{ background: "color-mix(in srgb, var(--accent) 18%, transparent)", color: "var(--accent)" }}>
                    {req.os === "windows" ? <Monitor size={18} /> : <Laptop size={18} />}
                  </div>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>{req.name} 请求与你配对</div>
                    <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 2 }}>
                      {osLabel(req.os)} · {req.ip} · 核对 6 位配对码
                    </div>
                  </div>
                </div>
                <div className="lan-pair-actions">
                  <span className="lan-pair-code">{req.code}</span>
                  <Button variant="primary" onClick={() => void lanApi.pairRespond(req.request_id, true)}>
                    同意配对
                  </Button>
                  <Button variant="secondary" onClick={() => void lanApi.pairRespond(req.request_id, false)}>
                    拒绝
                  </Button>
                </div>
              </motion.div>
            ))}
          </AnimatePresence>

          {/* 已信任设备列表（记住历史 IP，同局域网自动寻址重连） */}
          <div className="lan-hub-section">
            <div className="lan-hub-sec-head">
              <span className="lan-hub-sec-title">已信任设备（{trustedPeers.length}）</span>
              <span className="lan-hub-sec-hint">记住历史地址，回到同一 Wi-Fi 自动重连</span>
            </div>

            <div className="lan-hub-card">
              {trustedPeers.length === 0 ? (
                <div className="lan-hub-empty">
                  <Radio size={20} style={{ color: "var(--text-3)" }} />
                  <div style={{ fontSize: 13, fontWeight: 500, color: "var(--text-2)", marginTop: 2 }}>还没有已配对的设备</div>
                  <div style={{ fontSize: 12, color: "var(--text-3)" }}>
                    在上方输入另一台电脑的局域网 IP 连接配对，之后每次连上同一 Wi-Fi 都会自动重连
                  </div>
                </div>
              ) : (
                trustedPeers.map((peer) => {
                  const knownCount = peer.known_ips?.length ?? (peer.ip ? 1 : 0);
                  const isReconn = reconnectingId === peer.device_id;
                  return (
                    <div key={peer.device_id} className="lan-hub-row">
                      <div className="lan-hub-row-left">
                        <div className={`lan-avatar ${peer.online ? "on" : ""}`}>
                          {peer.os === "windows" ? <Monitor size={17} strokeWidth={1.8} /> : <Laptop size={17} strokeWidth={1.8} />}
                          <span className={`lan-avatar-dot ${peer.online ? "ok" : ""}`} />
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text)" }}>{peer.name}</span>
                            <ShieldCheck size={13} style={{ color: "var(--ok)", flex: "none" }} />
                            <span style={{ fontSize: 11.5, color: "var(--text-3)" }}>{osLabel(peer.os)}</span>
                          </div>
                          <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 2, fontFamily: "var(--font-mono)" }}>
                            {peer.online ? (
                              <>
                                <span style={{ color: "var(--ok)", fontFamily: "var(--font-sans)", fontWeight: 500 }}>已连接</span>
                                {" · "}
                                {peer.ip}
                              </>
                            ) : (
                              <>
                                <span style={{ fontFamily: "var(--font-sans)" }}>离线</span>
                                {peer.last_seen_ts ? ` · 上次在线 ${formatAgo(peer.last_seen_ts)}` : ""}
                                {knownCount > 0 ? ` · 已记住 ${knownCount} 个地址` : ""}
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="lan-hub-row-actions">
                        {peer.online ? (
                          <>
                            <button
                              type="button"
                              onClick={() => jumpToTransfer(peer.device_id)}
                              className="lan-pill-btn"
                              style={{ height: 28, padding: "0 11px" }}
                            >
                              <Send size={12} />
                              <span>数据传输</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => jumpToSyncSettings(peer.device_id)}
                              className="lan-pill-btn"
                              style={{ height: 28, padding: "0 11px" }}
                            >
                              <ArrowLeftRight size={12} />
                              <span>同步设置</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={isReconn}
                            onClick={() => void reconnectOne(peer)}
                            className="lan-pill-btn"
                            style={{ height: 28, padding: "0 11px" }}
                          >
                            <RefreshCw size={12} className={isReconn ? "lan-spin" : ""} />
                            <span>{isReconn ? "重连中…" : "立即重连"}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          title="移除设备信任"
                          onClick={() => void lanApi.unpair(peer.device_id)}
                          className="lan-danger-icon"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 附近发现的未配对设备 */}
          {nearbyPeers.length > 0 && (
            <div className="lan-hub-section">
              <div className="lan-hub-sec-head">
                <span className="lan-hub-sec-title">附近发现的设备（{nearbyPeers.length}）</span>
                <span className="lan-hub-sec-hint">配对后即可传输与同步</span>
              </div>
              <div className="lan-hub-card">
                {nearbyPeers.map((peer) => (
                  <div key={peer.device_id} className="lan-hub-row">
                    <div className="lan-hub-row-left">
                      <div className="lan-avatar">
                        {peer.os === "windows" ? <Monitor size={17} strokeWidth={1.8} /> : <Laptop size={17} strokeWidth={1.8} />}
                        <span className="lan-avatar-dot ok" />
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text)" }}>{peer.name}</div>
                        <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 2, fontFamily: "var(--font-mono)" }}>
                          {osLabel(peer.os)} · {peer.ip} · {peer.fingerprint}
                        </div>
                      </div>
                    </div>
                    <div className="lan-hub-row-actions">
                      <Button variant="primary" disabled={busy} onClick={() => void pair(peer)}>
                        发起配对
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 底层共享说明 */}
          <div className="lan-hub-foot">
            <Radio size={12} style={{ flex: "none" }} />
            <span>本页维护的局域网安全连接作为统一底层，由「数据传输」、「设置 → 跨端同步」及后续跨端功能共同使用。</span>
          </div>
        </div>
      </div>

      <LanToast notice={notice} onClose={() => setNotice(null)} />
    </div>
  );
}
