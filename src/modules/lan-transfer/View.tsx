import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowUp,
  Check,
  ClipboardPaste,
  Copy,
  File as FileIcon,
  FolderOpen,
  Laptop,
  Monitor,
  Paperclip,
  Radio,
  Settings2,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import { Button, PageTitle } from "../../ui";
import { usePageActive } from "../../lib/pageActive";
import { isWindows } from "../../lib/platform";
import { navigateTo } from "../../lib/navigate";
import { formatBytes } from "../../services";
import type { ModuleDef } from "../../core/types";
import { lanApi, useLanState, useSelectedPeerId, type PeerView, type TransferView } from "../lan/api";
import LanToast, { type ToastMsg } from "../lan/LanToast";
import ImageLightbox from "./ImageLightbox";
import "../lan/lan.css";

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
  const pad = (n: number) => String(n).padStart(2, "0");
  return `截图-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${imageExt(file.type)}`;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 数据传输：基于底层「设备互联」的专注高速互传工作台（文本、图片预览/点击复制、多文件拖拽）。 */
export default function LanTransferView({ module }: { module: ModuleDef }) {
  const pageActive = usePageActive();
  const { state, setState } = useLanState();
  const [selectedId, setSelectedId] = useSelectedPeerId();
  const [text, setText] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<ToastMsg | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [previewItem, setPreviewItem] = useState<TransferView | null>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const headRef = useRef<HTMLDivElement>(null);

  const peers = state?.peers ?? [];
  const onlineCount = peers.filter((p) => p.online).length;

  useEffect(() => {
    if (peers.length === 0) {
      if (selectedId) setSelectedId(null);
      return;
    }
    const existing = selectedId ? peers.find((p) => p.device_id === selectedId) : null;
    if (existing && (existing.online || !peers.some((p) => p.online))) return;
    const preferred =
      peers.find((p) => p.online && p.trusted) ??
      peers.find((p) => p.online) ??
      peers.find((p) => p.trusted) ??
      peers[0];
    setSelectedId(preferred?.device_id ?? null);
  }, [peers, selectedId, setSelectedId]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (headRef.current && !headRef.current.contains(e.target as Node)) {
        setSettingsOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [settingsOpen]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(120, Math.max(32, el.scrollHeight))}px`;
  }, [text]);

  useEffect(() => {
    if (!pageActive) return;
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inOtherInput =
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA") && target !== inputRef.current;
      if (inOtherInput) return;

      const dt = e.clipboardData;
      const files: File[] = [];
      if (dt?.items) {
        for (const item of Array.from(dt.items)) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length === 0 && dt?.files && dt.files.length > 0) {
        files.push(...Array.from(dt.files));
      }
      if (files.length > 0) {
        e.preventDefault();
        void sendPastedFiles(files);
        return;
      }

      if (target !== inputRef.current) {
        e.preventDefault();
        void sendClipboardNow();
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageActive, selectedId]);

  const selectedPeer: PeerView | null = useMemo(
    () => peers.find((p) => p.device_id === selectedId) ?? null,
    [peers, selectedId],
  );

  const streamItems = useMemo(() => {
    const all = state?.transfers ?? [];
    const filtered = selectedId ? all.filter((t) => t.peer_id === selectedId || t.status === "pending") : all;
    return [...filtered].sort((a, b) => a.ts - b.ts);
  }, [state?.transfers, selectedId]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [streamItems.length]);

  useEffect(() => {
    if (!pageActive) return;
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
            flash("err", "请先前往「设备互联」连接一台设备");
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
  }, [pageActive, selectedId]);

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
    if (updated) setState(updated);
  }

  async function chooseSaveDir() {
    if (!state) return;
    const sel = await openDialog({ directory: true, multiple: false }).catch(() => null);
    if (typeof sel === "string") {
      await saveConfig({ save_dir: sel });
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
      flash("err", "请先在「设备互联」中连接设备");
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

  async function sendFiles(paths: string[]) {
    if (!selectedId || paths.length === 0) return;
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

  async function pickAndSendFiles() {
    if (!selectedId) {
      navigateTo("lan");
      return;
    }
    const sel = await openDialog({ multiple: true, directory: false }).catch(() => null);
    if (!sel) return;
    const paths = Array.isArray(sel) ? sel : [sel];
    await sendFiles(paths);
  }

  async function sendPastedFiles(files: File[]) {
    if (!selectedId) {
      flash("err", "请先在「设备互联」中连接设备");
      return;
    }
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

  const hasDoneHistory = (state?.transfers ?? []).some(
    (t) => t.status === "done" || t.status === "rejected" || t.status === "failed",
  );

  return (
    <div className="lan-page">
      <div className="lan-shell">
        {/* 顶栏：专注传输，设备管理统一交给「设备互联」 */}
        <div ref={headRef} className="lan-head">
          <PageTitle>{module.title}</PageTitle>

          <div className="lan-self">
            <span className={`lan-dot ${onlineCount > 0 ? "ok" : ""}`} />
            <span>{onlineCount > 0 ? `${onlineCount} 台在线` : "未连接设备"}</span>
          </div>

          <div className="lan-head-actions">
            <button
              type="button"
              title="传输偏好"
              onClick={() => setSettingsOpen((o) => !o)}
              className={`lan-icon-btn ${settingsOpen ? "on" : ""}`}
            >
              <Settings2 size={13} />
            </button>
          </div>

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
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* 目标设备切换条 */}
        {peers.length > 0 && (
          <div className="lan-peers">
            {peers.map((peer) => {
              const active = peer.device_id === selectedId;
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
                      {peer.trusted && <ShieldCheck size={13} style={{ color: "var(--ok)", flex: "none" }} />}
                    </div>
                    <div className="lan-peer-sub">
                      {peer.ip || "离线"} · {osLabel(peer.os)}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* 主互传空间 */}
        <div className={`lan-stage ${dragOver ? "drag" : ""}`}>
          <div className="lan-stage-bar">
            <div className="lan-stage-title">
              {selectedPeer ? (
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
                <span>请先在「设备互联」中连接并配对设备</span>
              )}
            </div>
            {hasDoneHistory && (
              <button type="button" onClick={() => void lanApi.clearTransfers()} className="lan-clear-btn">
                <Trash2 size={12} />
                <span>清屏</span>
              </button>
            )}
          </div>

          <div className="lan-feed">
            {streamItems.length === 0 ? (
              selectedPeer ? (
                <button type="button" onClick={() => void pickAndSendFiles()} className="lan-empty">
                  <div className="lan-empty-icon">
                    <Upload size={22} strokeWidth={1.7} />
                  </div>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text)" }}>
                      上传文件，或直接 {PASTE_KEY} 粘贴截图即发
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 4 }}>
                      支持拖入多文件、截完图直接 {PASTE_KEY} 发出、以及下方发送文字与剪贴板
                    </div>
                  </div>
                </button>
              ) : (
                <div className="lan-empty">
                  <div className="lan-empty-icon">
                    <Radio size={22} strokeWidth={1.7} />
                  </div>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text)" }}>尚未连接到其他设备</div>
                    <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 4 }}>
                      先去「设备互联」发现或输入 IP 配对，之后回到同一 Wi-Fi 会自动重连
                    </div>
                  </div>
                  <Button variant="primary" onClick={() => navigateTo("lan")}>
                    前往设备互联
                  </Button>
                </div>
              )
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
                    onPreview={() => setPreviewItem(item)}
                    onOpen={() => void lanApi.openFile(item.id).catch((e) => flash("err", String(e)))}
                    onReveal={() => void lanApi.revealFile(item.id).catch((e) => flash("err", String(e)))}
                    onRespond={(accept) => void lanApi.respondTransfer(item.id, accept)}
                  />
                ))}
                <div ref={feedEndRef} />
              </>
            )}
          </div>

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
                rows={1}
                disabled={!selectedId}
                placeholder={selectedPeer ? `发给 ${selectedPeer.name}（回车发送，Shift+回车换行）…` : "先在「设备互联」连接一台设备"}
                className="lan-composer-input"
              />
              <button
                type="button"
                title="立即发送剪贴板（截图 / 文件 / 文字）"
                disabled={!selectedId || busy}
                onClick={() => void sendClipboardNow()}
                className="lan-tool-btn"
              >
                <ClipboardPaste size={16} />
              </button>
              <button
                type="button"
                title="发送"
                disabled={!selectedId || !text.trim() || busy}
                onClick={() => void sendTextNow()}
                className="lan-send-btn"
              >
                <ArrowUp size={15} strokeWidth={2.3} />
              </button>
            </div>
          </div>

          {dragOver && (
            <div className="lan-drag-mask">
              <div className="lan-drag-icon">
                <Upload size={22} />
              </div>
              <div style={{ fontSize: 13, fontWeight: 500, color: "var(--text)" }}>
                松开即可上传到「{selectedPeer?.name ?? "对方设备"}」
              </div>
            </div>
          )}
        </div>
      </div>

      <LanToast notice={notice} onClose={() => setNotice(null)} />
      <ImageLightbox
        item={previewItem}
        copied={previewItem != null && copiedKey === previewItem.id}
        onClose={() => setPreviewItem(null)}
        onCopyImage={() =>
          previewItem &&
          void lanApi
            .copyFile(previewItem.id)
            .then(() => markCopied(previewItem.id))
            .catch((e) => flash("err", `复制图片失败：${e}`))
        }
        onOpenExternal={() => previewItem && void lanApi.openFile(previewItem.id).catch((e) => flash("err", String(e)))}
        onReveal={() => previewItem && void lanApi.revealFile(previewItem.id).catch((e) => flash("err", String(e)))}
      />
    </div>
  );
}

function TransferBubble({
  item,
  copied,
  onCopy,
  onCopyImage,
  onPreview,
  onOpen,
  onReveal,
  onRespond,
}: {
  item: TransferView;
  copied: boolean;
  onCopy: () => void;
  onCopyImage: () => void;
  onPreview: () => void;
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
              {item.status === "done" && (item.preview_path || item.path) && (
                <>
                  <button type="button" onClick={onPreview} className="lan-mini-btn">
                    预览
                  </button>
                  {item.path && (
                    <button type="button" title="在文件夹中定位" onClick={onReveal} className="lan-mini-btn icon">
                      <FolderOpen size={13} />
                    </button>
                  )}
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
        <span>{formatTime(item.ts)}</span>
        {item.kind === "text" && item.text && (
          <button type="button" onClick={onCopy} className={`lan-copy-btn ${copied ? "done" : ""}`}>
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        )}
      </div>
    </div>
  );
}
