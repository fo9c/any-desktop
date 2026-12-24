import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { confirm, open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AnimatePresence, motion } from "motion/react";
import {
  Archive,
  ArrowLeftRight,
  ArrowUp,
  Check,
  ClipboardPaste,
  Copy,
  Database,
  File as FileIcon,
  FolderOpen,
  Laptop,
  Link2,
  Lock,
  Monitor,
  Paperclip,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Button, PageTitle } from "../../ui";
import { usePageActive } from "../../lib/pageActive";
import { dataApi, formatAgo, formatBytes } from "../../services";
import type { ModuleDef } from "../../core/types";
import { lanApi, useLanState, type PeerView, type TransferView } from "./api";
import { isWindows } from "../../lib/platform";
import "./lan.css";

const osLabel = (os: string) => (os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux");
const PASTE_KEY = !isWindows() && /Mac/i.test(navigator.platform) ? "⌘V" : "Ctrl+V";

function formatSpeed(bps?: number | null): string {
  if (!bps || bps <= 0) return "";
  return `${formatBytes(bps)}/s`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function imageExt(mime: string): string {
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("gif")) return "gif";
  return "png";
}

function pasteFilename(file: File): string {
  if (file.name && file.name !== "image.png" && file.name !== "blob") return file.name;
  const d = new Date();
  const stamp = `${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
  return `截图-${stamp}.${imageExt(file.type)}`;
}

function shortTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default function LanView({ module }: { module: ModuleDef }) {
  const active = usePageActive();
  const { state, setState, refresh } = useLanState();
  const [tab, setTab] = useState<"transfer" | "sync">("transfer");
  const [selectedId, setSelectedId] = useState<string>("");
  const [syncBusy, setSyncBusy] = useState(false);
  const [text, setText] = useState("");
  const [probeOpen, setProbeOpen] = useState(false);
  const [probeAddr, setProbeAddr] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [notice, setNotice] = useState<{ kind: "info" | "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 输入框随内容自动增高（单行严格 32px，与左右 32px 图标按钮完全居中对齐）
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "32px";
    const next = Math.min(120, Math.max(32, el.scrollHeight));
    el.style.height = `${next}px`;
  }, [text]);

  // 点击浮层外面或按 Esc 关闭 IP 连接 / 偏好浮层
  useEffect(() => {
    if (!probeOpen && !settingsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (headRef.current?.contains(e.target as Node)) return;
      setProbeOpen(false);
      setSettingsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setProbeOpen(false);
        setSettingsOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [probeOpen, settingsOpen]);

  const peers = state?.peers ?? [];
  const selectedPeer = useMemo(() => peers.find((p) => p.device_id === selectedId) ?? null, [peers, selectedId]);
  const myIp = state?.self_info.local_ips?.[0] ?? "";

  // 自动选中最佳目标设备（在线已信任 > 在线 > 已信任 > 第一台），打开即可直接发送
  useEffect(() => {
    if (!state) return;
    if (!selectedId || !state.peers.some((p) => p.device_id === selectedId)) {
      const preferred =
        state.peers.find((p) => p.online && p.trusted) ??
        state.peers.find((p) => p.online) ??
        state.peers.find((p) => p.trusted) ??
        state.peers[0];
      setSelectedId(preferred?.device_id ?? "");
    }
  }, [state, selectedId]);

  // 页面激活时支持全局 ⌘V / Ctrl+V：粘贴截图/文件立即发出；未聚焦输入框时粘贴文字也直接发出
  useEffect(() => {
    if (!active) return;
    const onPaste = (e: ClipboardEvent) => {
      const dt = e.clipboardData;
      if (!dt) return;
      const items = [...dt.items];
      const files = items
        .filter((it) => it.kind === "file")
        .map((it) => it.getAsFile())
        .filter((f): f is File => !!f);

      if (files.length > 0) {
        e.preventDefault();
        if (!selectedId) {
          flash("err", "还没有已连接的设备，请先连接一次");
          return;
        }
        void sendPastedFiles(files);
        return;
      }

      const tag = (document.activeElement?.tagName ?? "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      const pastedText = dt.getData("text/plain").trim();
      e.preventDefault();
      if (!selectedId) {
        flash("err", "还没有已连接的设备，请先连接一次");
        return;
      }
      setNotice(null);
      if (pastedText) {
        void lanApi.sendText(selectedId, pastedText).catch((err) => flash("err", `发送失败：${err}`));
      } else {
        // 兜底：从系统剪贴板直接读复制的图片或文件（解决访达 / 资源管理器复制文件后 WebView paste 为空的问题）
        void lanApi.sendClipboard(selectedId).catch((err) => flash("err", String(err)));
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, selectedId]);

  const streamItems = useMemo(() => {
    const all = state?.transfers ?? [];
    const filtered = selectedId ? all.filter((t) => t.peer_id === selectedId || t.status === "pending") : all;
    return [...filtered].sort((a, b) => a.ts - b.ts);
  }, [state?.transfers, selectedId]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [streamItems.length]);

  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        if (!alive) return;
        const p = e.payload;
        if (p.type === "enter" || p.type === "over") setDragOver(true);
        else if (p.type === "leave") setDragOver(false);
        else if (p.type === "drop") {
          setDragOver(false);
          if (p.paths.length === 0) return;
          if (selectedId) {
            void sendFiles(p.paths);
          } else {
            flash("err", "先在上方选中一台设备，再拖入文件");
          }
        }
      })
      .then((f) => {
        if (alive) off = f;
        else f();
      })
      .catch(() => {});
    return () => {
      alive = false;
      off?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  function flash(kind: "info" | "ok" | "err", msg: string) {
    setNotice({ kind, text: msg });
  }

  function markCopied(key: string) {
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1400);
  }

  async function copyRaw(key: string, value: string) {
    if (!value) return;
    await writeText(value).catch(() => navigator.clipboard.writeText(value));
    markCopied(key);
  }

  async function saveConfig(patch: Partial<NonNullable<typeof state>["config"]>) {
    if (!state) return;
    const next = { ...state.config, ...patch };
    const updated = await lanApi.updateConfig(next).catch((err) => {
      flash("err", `保存失败：${err}`);
      return null;
    });
    if (updated) {
      setState(updated);
    }
  }

  async function commitName() {
    setEditingName(false);
    const trimmed = nameDraft.trim();
    if (!state || !trimmed || trimmed === state.config.device_name) return;
    await saveConfig({ device_name: trimmed });
  }

  async function connectAndPair() {
    const addr = probeAddr.trim();
    if (!addr) return;
    setBusy(true);
    flash("info", `正在连接 ${addr}…`);
    try {
      const peer = await lanApi.probeAddr(addr);
      setSelectedId(peer.device_id);
      setProbeAddr("");
      setProbeOpen(false);
      refresh();
      if (peer.trusted) {
        flash("ok", `已连上已信任设备「${peer.name}」`);
      } else {
        flash("info", `已找到「${peer.name}」，正在发起配对，请在对方窗口确认…`);
        try {
          const code = await lanApi.pairRequest(peer.device_id);
          flash("ok", `已与「${peer.name}」完成配对（配对码 ${code}）`);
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
      flash("ok", `已与「${peer.name}」完成配对（配对码 ${code}）`);
      refresh();
    } catch (err) {
      flash("err", `配对未完成：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function sendTextNow() {
    if (!selectedId || !text.trim()) return;
    const payload = text;
    setText("");
    setNotice(null);
    try {
      await lanApi.sendText(selectedId, payload);
    } catch (err) {
      setText(payload);
      flash("err", `发送失败：${err}`);
    }
  }

  async function sendClipboardNow() {
    if (!selectedId) {
      flash("err", "先在上方选中一台设备");
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await lanApi.sendClipboard(selectedId);
    } catch (err) {
      flash("err", `发送失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function pickAndSendFiles() {
    if (!selectedId) {
      flash("err", "先在上方选中一台设备");
      return;
    }
    const sel = await openDialog({ multiple: true }).catch(() => null);
    const list = Array.isArray(sel) ? sel : sel ? [sel] : [];
    if (list.length > 0) await sendFiles(list);
  }

  async function sendFiles(paths: string[]) {
    if (!selectedId) return;
    setBusy(true);
    setNotice(null);
    try {
      await lanApi.sendFiles(selectedId, paths);
    } catch (err) {
      flash("err", `发送失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function sendPastedFiles(files: File[]) {
    if (!selectedId) return;
    setBusy(true);
    setNotice(null);
    try {
      for (const file of files) {
        const buf = new Uint8Array(await file.arrayBuffer());
        await lanApi.sendBytes(selectedId, pasteFilename(file), bytesToBase64(buf));
      }
    } catch (err) {
      flash("err", `粘贴发送失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function chooseSaveDir() {
    if (!state) return;
    const sel = await openDialog({ directory: true, multiple: false }).catch(() => null);
    if (typeof sel === "string") {
      await saveConfig({ save_dir: sel });
    }
  }

  async function runSyncNow() {
    if (!selectedPeer) {
      flash("err", "请先选择一台已信任的配对设备");
      return;
    }
    if (!selectedPeer.trusted) {
      flash("err", "安全同步仅支持已配对信任的设备，请先点上方「配对」");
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

  const hasDoneHistory = (state?.transfers ?? []).some(
    (t) => t.status === "done" || t.status === "rejected" || t.status === "failed",
  );

  return (
    <div className="lan-page">
      <div className="lan-shell">
        {/* 顶栏（浮层挂在顶栏内，展开/收起绝不推动下方内容） */}
        <div ref={headRef} className="lan-head">
          <PageTitle>{module.title}</PageTitle>

          <div className="lan-self">
            <span className={`lan-dot ${state?.config.enabled ? "ok" : ""}`} />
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
              />
            ) : (
              <button
                type="button"
                title="点击修改本机名称"
                onClick={() => {
                  setNameDraft(state?.config.device_name ?? "");
                  setEditingName(true);
                }}
                className="lan-self-name"
              >
                {state?.config.device_name || "本机"}
              </button>
            )}
            {myIp && (
              <button
                type="button"
                title="点击复制本机局域网 IP"
                onClick={() => void copyRaw("my-ip", myIp)}
                className={`lan-ip-pill ${copiedKey === "my-ip" ? "ok" : ""}`}
              >
                {copiedKey === "my-ip" ? <Check size={11} /> : null}
                {copiedKey === "my-ip" ? "已复制" : myIp}
              </button>
            )}
          </div>

          <div className="lan-head-actions">
            <button
              type="button"
              onClick={() => {
                setProbeOpen((o) => !o);
                setSettingsOpen(false);
              }}
              className={`lan-pill-btn ${probeOpen ? "on" : ""}`}
            >
              <Link2 size={13} />
              <span>IP 连接</span>
            </button>
            <button type="button" title="刷新附近设备" onClick={refresh} className="lan-icon-btn">
              <RefreshCw size={13} />
            </button>
            <button
              type="button"
              title="偏好设置"
              onClick={() => {
                setSettingsOpen((o) => !o);
                setProbeOpen(false);
              }}
              className={`lan-icon-btn ${settingsOpen ? "on" : ""}`}
            >
              <Settings2 size={13} />
            </button>
          </div>

          {/* 浮层：IP 直连并自动配对 */}
          <AnimatePresence>
            {probeOpen && (
              <motion.div
                initial={{ opacity: 0, y: -6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.98 }}
                transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
                className="lan-popover lan-drawer"
              >
                <Link2 size={14} style={{ color: "var(--text-2)", flex: "none" }} />
                <input
                  autoFocus
                  value={probeAddr}
                  onChange={(e) => setProbeAddr(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void connectAndPair()}
                  placeholder="对方 IP（如 192.168.0.101），回车直连配对"
                  spellCheck={false}
                  className="lan-drawer-input"
                />
                <Button variant="primary" disabled={busy || !probeAddr.trim()} onClick={() => void connectAndPair()}>
                  连接并配对
                </Button>
              </motion.div>
            )}
          </AnimatePresence>

          {/* 浮层：轻量偏好 */}
          <AnimatePresence>
            {settingsOpen && state && (
              <motion.div
                initial={{ opacity: 0, y: -6, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.98 }}
                transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
                className="lan-popover lan-prefs"
              >
                <button
                  type="button"
                  onClick={() => void saveConfig({ auto_accept_trusted: !state.config.auto_accept_trusted })}
                  className="lan-toggle-btn"
                >
                  <span>已信任设备自动接收文件与截图</span>
                  <span className={`lan-switch ${state.config.auto_accept_trusted ? "on" : ""}`} />
                </button>
                <div className="lan-pref-divider" />
                <button type="button" onClick={() => void chooseSaveDir()} className="lan-pref-link" title={state.self_info.save_dir}>
                  <FolderOpen size={13} style={{ flex: "none" }} />
                  <span className="lan-pref-path">保存位置：{state.self_info.save_dir}</span>
                </button>
                <div className="lan-pref-divider" />
                <div className="lan-pref-row">
                  <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-3)" }}>
                    端口 {state.self_info.port} · 指纹 {state.self_info.fingerprint}
                  </span>
                  <button
                    type="button"
                    onClick={() => void saveConfig({ enabled: !state.config.enabled })}
                    className="lan-pref-link"
                  >
                    {state.config.enabled ? "暂停互联" : "恢复互联"}
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* 模式切换：独立一行左对齐，窄窗口下绝不挤压标题与操作栏 */}
        <div className="lan-subbar">
          <div className="lan-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === "transfer"} onClick={() => setTab("transfer")} className={`lan-tab ${tab === "transfer" ? "on" : ""}`}>
              <Send size={12} />
              <span>互传</span>
            </button>
            <button type="button" role="tab" aria-selected={tab === "sync"} onClick={() => setTab("sync")} className={`lan-tab ${tab === "sync" ? "on" : ""}`}>
              <ArrowLeftRight size={12} />
              <span>数据同步</span>
            </button>
          </div>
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
                <span className="lan-pair-code">{req.code}</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Button variant="secondary" onClick={() => void lanApi.pairRespond(req.request_id, false).then(refresh)}>
                  拒绝
                </Button>
                <Button variant="primary" onClick={() => void lanApi.pairRespond(req.request_id, true).then(refresh)}>
                  <Check size={14} />
                  信任并配对
                </Button>
              </div>
            </motion.div>
          ))}
        </AnimatePresence>

        {/* 设备卡片行 */}
        <div className="lan-peers">
          {peers.map((peer) => {
            const selected = peer.device_id === selectedId;
            const DevIcon = peer.os === "windows" ? Monitor : Laptop;
            return (
              <div
                key={peer.device_id}
                role="button"
                tabIndex={0}
                onClick={() => setSelectedId(peer.device_id)}
                onKeyDown={(e) => e.key === "Enter" && setSelectedId(peer.device_id)}
                className={`lan-peer ${selected ? "selected" : ""}`}
              >
                <div className="lan-avatar">
                  <DevIcon size={18} strokeWidth={1.8} />
                  <span className={`lan-avatar-dot ${peer.online ? "ok" : ""}`} />
                </div>
                <div className="lan-peer-meta">
                  <div className="lan-peer-name">
                    <span>{peer.name}</span>
                    {peer.trusted && <ShieldCheck size={13} style={{ color: "var(--ok)", flex: "none" }} />}
                  </div>
                  <div className="lan-peer-sub">
                    {peer.ip} · {osLabel(peer.os)}
                  </div>
                </div>
                <div onClick={(e) => e.stopPropagation()}>
                  {peer.trusted ? (
                    <button
                      type="button"
                      title="取消信任"
                      onClick={() => void lanApi.unpair(peer.device_id)}
                      className="lan-peer-rm"
                    >
                      <X size={13} />
                    </button>
                  ) : (
                    peer.online && (
                      <button type="button" disabled={busy} onClick={() => void pair(peer)} className="lan-peer-pair">
                        配对
                      </button>
                    )
                  )}
                </div>
              </div>
            );
          })}

          <button
            type="button"
            onClick={() => {
              setProbeOpen(true);
              setSettingsOpen(false);
            }}
            className="lan-peer-add"
          >
            <Plus size={15} />
            <span>{peers.length === 0 ? "自动发现中… 或点此输入 IP 配对" : "添加设备"}</span>
          </button>
        </div>

        {/* 主内容区：按顶部「互传 / 数据同步」切换 */}
        {tab === "transfer" ? (
          <div className={`lan-stage ${dragOver ? "drag" : ""}`}>
            <AnimatePresence>
              {dragOver && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="lan-drag-mask"
                >
                  <div className="lan-drag-icon">
                    <Upload size={24} />
                  </div>
                  <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text)" }}>
                    {selectedPeer ? `松手发送给「${selectedPeer.name}」` : "请先在上方选中一台设备"}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* 画布顶条 */}
            <div className="lan-stage-bar">
              <div className={`lan-stage-title ${notice?.kind === "ok" ? "ok" : notice?.kind === "err" ? "err" : ""}`}>
                {notice ? (
                  <span>{notice.text}</span>
                ) : selectedPeer ? (
                  <>
                    <span>拖入文件 · {PASTE_KEY} 粘贴截图或文字即发</span>
                    {selectedPeer.trusted && (
                      <span className="lan-badge">
                        <ShieldCheck size={11} />
                        已信任
                      </span>
                    )}
                  </>
                ) : (
                  <span>等待发现设备，或点右上角 IP 连接</span>
                )}
              </div>
              {hasDoneHistory && (
                <button type="button" onClick={() => void lanApi.clearTransfers()} className="lan-clear-btn">
                  <Trash2 size={12} />
                  <span>清屏</span>
                </button>
              )}
            </div>

            {/* 气泡 / 文件流 */}
            <div className="lan-feed">
              {streamItems.length === 0 ? (
                <button type="button" onClick={() => void pickAndSendFiles()} className="lan-empty">
                  <div className="lan-empty-icon">
                    <Upload size={22} strokeWidth={1.7} />
                  </div>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text)" }}>
                      {selectedPeer ? `上传文件，或直接 ${PASTE_KEY} 粘贴截图即发` : "连接设备后，上传或粘贴即可直接发送"}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 4 }}>
                      支持拖入多文件、截完图直接 {PASTE_KEY} 发出、以及下方发送文字与剪贴板
                    </div>
                  </div>
                </button>
              ) : (
                <>
                  {streamItems.map((item) => (
                    <TransferBubble
                      key={item.id}
                      item={item}
                      copied={copiedKey === item.id}
                      onCopy={() => item.text && void copyRaw(item.id, item.text)}
                      onCopyImage={() =>
                        void lanApi
                          .copyFile(item.id)
                          .then(() => markCopied(item.id))
                          .catch((e) => flash("err", `复制图片失败：${e}`))
                      }
                      onOpen={() => void lanApi.openFile(item.id).catch((e) => flash("err", String(e)))}
                      onReveal={() => void lanApi.revealFile(item.id).catch((e) => flash("err", String(e)))}
                      onRespond={(accept) => void lanApi.respondTransfer(item.id, accept)}
                    />
                  ))}
                  <div ref={feedEndRef} />
                </>
              )}
            </div>

            {/* 底部发送栏 */}
            <div className="lan-composer-wrap">
              <div className="lan-composer">
                <button
                  type="button"
                  title="选择文件发送"
                  disabled={!selectedId || busy}
                  onClick={() => void pickAndSendFiles()}
                  className="lan-tool-btn"
                >
                  <Paperclip size={16} />
                </button>
                <textarea
                  ref={inputRef}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void sendTextNow();
                    }
                  }}
                  placeholder={selectedPeer ? `发给 ${selectedPeer.name}（回车发送，Shift+回车换行）…` : "先在上方选中一台设备…"}
                  rows={1}
                  className="lan-composer-input"
                />
                <button
                  type="button"
                  title="一键发送剪贴板（支持截图、复制的文件或文字）"
                  disabled={!selectedId || busy}
                  onClick={() => void sendClipboardNow()}
                  className="lan-tool-btn"
                >
                  <ClipboardPaste size={15} />
                </button>
                <button
                  type="button"
                  title="发送"
                  disabled={!selectedId || !text.trim() || busy}
                  onClick={() => void sendTextNow()}
                  className="lan-send-btn"
                >
                  <ArrowUp size={16} strokeWidth={2.2} />
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="lan-sync-wrap">
            {/* 局域网端到端加密同步卡片 */}
            <div className="lan-sync-card">
              <div className="lan-sync-hero">
                <div className="lan-sync-hero-left">
                  <div className="lan-sync-icon">
                    <Lock size={19} strokeWidth={1.9} />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 600, color: "var(--text)" }}>
                      <span>局域网端到端加密同步</span>
                      <span className="lan-badge">X25519 · ChaCha20</span>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 3 }}>
                      {notice
                        ? notice.text
                        : state?.last_sync
                          ? `上次与「${state.last_sync.peer_name}」同步于 ${formatAgo(state.last_sync.ts)}`
                          : selectedPeer?.trusted
                            ? `目标设备：${selectedPeer.name}（${selectedPeer.ip}）· 仅在已信任设备间直连加密同步`
                            : "请先在上方连接并配对信任你的另一台设备"}
                    </div>
                  </div>
                </div>
                <Button variant="primary" disabled={syncBusy || !selectedPeer?.trusted} onClick={() => void runSyncNow()}>
                  <RefreshCw size={14} className={syncBusy ? "animate-spin" : ""} />
                  {syncBusy ? "正在同步…" : "立即双向同步"}
                </Button>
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
                        <div className="lan-sync-row-sub">发现已信任设备上线后自动静默加密双向合并</div>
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

            {/* 本地备份导入与导出卡片 */}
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
        )}
      </div>
    </div>
  );
}

function TransferBubble({
  item,
  copied,
  onCopy,
  onCopyImage,
  onOpen,
  onReveal,
  onRespond,
}: {
  item: TransferView;
  copied: boolean;
  onCopy: () => void;
  onCopyImage: () => void;
  onOpen: () => void;
  onReveal: () => void;
  onRespond: (accept: boolean) => void;
}) {
  const mine = item.direction === "send";
  const pct =
    item.size > 0 ? Math.min(100, Math.round((item.transferred / item.size) * 100)) : item.status === "done" ? 100 : 0;

  return (
    <div className={`lan-row ${mine ? "mine" : ""}`}>
      {item.kind === "text" ? (
        <div className="lan-bubble">
          <div>{item.text ?? item.name}</div>
          {item.direction === "receive" && item.status === "pending" && (
            <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
              <button type="button" onClick={() => onRespond(true)} className="lan-mini-btn primary">
                接收
              </button>
              <button type="button" onClick={() => onRespond(false)} className="lan-mini-btn">
                拒绝
              </button>
            </div>
          )}
        </div>
      ) : item.is_image && item.preview_path ? (
        <div className="lan-img-bubble">
          <button
            type="button"
            className="lan-img-wrap"
            title="点击复制图片"
            onClick={() => (item.path || item.preview_path) && onCopyImage()}
          >
            <img src={convertFileSrc(item.preview_path, "xcache")} alt={item.name} draggable={false} />
            <span className={`lan-img-badge ${copied ? "show" : ""}`}>
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? "已复制" : "复制图片"}</span>
            </span>
          </button>
          <div className="lan-img-bar">
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {formatBytes(item.size)}
              {item.status === "transferring"
                ? ` · ${pct}%${item.speed_bps ? ` · ${formatSpeed(item.speed_bps)}` : ""}`
                : item.status === "done" && item.speed_bps
                  ? ` · ${formatSpeed(item.speed_bps)}`
                  : item.status === "failed"
                    ? ` · ${item.error || "失败"}`
                    : ""}
            </span>
            <div className="lan-file-actions">
              {item.direction === "receive" && item.status === "pending" && (
                <>
                  <button type="button" onClick={() => onRespond(true)} className="lan-mini-btn primary">
                    接收
                  </button>
                  <button type="button" onClick={() => onRespond(false)} className="lan-mini-btn">
                    拒绝
                  </button>
                </>
              )}
              {item.status === "done" && item.path && (
                <>
                  <button type="button" onClick={onOpen} className="lan-mini-btn">
                    预览
                  </button>
                  <button type="button" title="在文件夹中定位" onClick={onReveal} className="lan-mini-btn icon">
                    <FolderOpen size={13} />
                  </button>
                </>
              )}
            </div>
          </div>
          {item.status === "transferring" && (
            <div className="lan-progress">
              <div style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      ) : (
        <div className="lan-file-card">
          <div className="lan-file-icon">
            <FileIcon size={18} strokeWidth={1.8} />
          </div>
          <div className="lan-file-info">
            <div className="lan-file-name" title={item.name}>
              {item.name}
            </div>
            <div className="lan-file-sub">
              {formatBytes(item.size)}
              {item.status === "transferring"
                ? ` · ${pct}%${item.speed_bps ? ` · ${formatSpeed(item.speed_bps)}` : ""}`
                : item.status === "pending"
                  ? item.direction === "receive"
                    ? " · 等待确认"
                    : " · 等待接收"
                  : item.status === "rejected"
                    ? " · 已拒绝"
                    : item.status === "failed"
                      ? ` · ${item.error || "失败"}`
                      : ` · 已送达${item.speed_bps ? ` · ${formatSpeed(item.speed_bps)}` : ""}`}
            </div>
          </div>
          <div className="lan-file-actions">
            {item.direction === "receive" && item.status === "pending" && (
              <>
                <button type="button" onClick={() => onRespond(true)} className="lan-mini-btn primary">
                  接收
                </button>
                <button type="button" onClick={() => onRespond(false)} className="lan-mini-btn">
                  拒绝
                </button>
              </>
            )}
            {item.direction === "receive" && item.status === "done" && item.path && (
              <>
                <button type="button" onClick={onOpen} className="lan-mini-btn">
                  打开
                </button>
                <button type="button" title="在文件夹中定位" onClick={onReveal} className="lan-mini-btn icon">
                  <FolderOpen size={13} />
                </button>
              </>
            )}
          </div>
          {item.status === "transferring" && (
            <div className="lan-progress">
              <div style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      )}

      <div className="lan-row-foot">
        <span>{shortTime(item.ts)}</span>
        {item.status === "failed" && item.kind === "text" && <span>· {item.error || "失败"}</span>}
        {item.status === "rejected" && item.kind === "text" && <span>· 已拒绝</span>}
        {item.kind === "text" && item.status === "done" && item.text && (
          <button type="button" onClick={onCopy} className={`lan-copy-btn ${copied ? "done" : ""}`}>
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        )}
      </div>
    </div>
  );
}
