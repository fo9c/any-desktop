import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowUp,
  Check,
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  File as FileIcon,
  FolderOpen,
  Globe,
  Laptop,
  Monitor,
  Paperclip,
  Power,
  QrCode,
  Radio,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
} from "lucide-react";
import { Button, PageTitle } from "../../ui";
import { usePageActive } from "../../lib/pageActive";
import { isWindows } from "../../lib/platform";
import { navigateTo } from "../../lib/navigate";
import { setPendingLink } from "../../lib/pendingLink";
import { isCollectable } from "../collector/links";
import { formatBytes } from "../../services";
import type { ModuleDef } from "../../core/types";
import {
  lanApi,
  MOBILE_PEER_ID,
  useLanState,
  useSelectedPeerId,
  type MobileSessionView,
  type PeerView,
  type TransferView,
} from "../lan/api";
import LanToast, { type ToastMsg } from "../lan/LanToast";
import ImageLightbox from "./ImageLightbox";
import "../lan/lan.css";

const osLabel = (os: string) => (os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux");
const PASTE_KEY = !isWindows() && /Mac/i.test(navigator.platform) ? "⌘V" : "Ctrl+V";

type TextSeg =
  | { kind: "text"; value: string }
  | { kind: "url"; value: string; host: string };

const URL_RE = /https?:\/\/[^\s<>"'，。！？；：、（）【】《》]+/g;

function trimUrlTrailing(raw: string): { url: string; tail: string } {
  let url = raw;
  let tail = "";
  while (url.length > 0) {
    const ch = url[url.length - 1];
    if (ch === ")" && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) {
      break;
    }
    if (/[.,!?;:)\]}'"`~]/.test(ch)) {
      tail = ch + tail;
      url = url.slice(0, -1);
    } else {
      break;
    }
  }
  return { url, tail };
}

function parseMessageLinks(text: string): { segs: TextSeg[]; urls: string[]; isPureUrl: boolean } {
  const segs: TextSeg[] = [];
  const urls: string[] = [];
  let last = 0;
  URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_RE.exec(text)) !== null) {
    if (m.index > last) {
      segs.push({ kind: "text", value: text.slice(last, m.index) });
    }
    const { url, tail } = trimUrlTrailing(m[0]);
    let host = "";
    try {
      host = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      host = "";
    }
    if (host) {
      segs.push({ kind: "url", value: url, host });
      urls.push(url);
      if (tail) segs.push({ kind: "text", value: tail });
    } else {
      segs.push({ kind: "text", value: m[0] });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    segs.push({ kind: "text", value: text.slice(last) });
  }
  const isPureUrl = urls.length === 1 && text.trim() === urls[0];
  return { segs, urls, isPureUrl };
}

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
  const reduced = !!useReducedMotion();
  const { state, setState, refresh } = useLanState();
  const [selectedId, setSelectedId] = useSelectedPeerId();
  const [text, setText] = useState("");
  const [sendSeq, setSendSeq] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [qrCollapsed, setQrCollapsed] = useState(false);
  const [mobileOverride, setMobileOverride] = useState<MobileSessionView | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<ToastMsg | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [previewItem, setPreviewItem] = useState<TransferView | null>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const seenReadyRef = useRef(false);
  const lastPeerRef = useRef<string | null>(selectedId);

  const peers = state?.peers ?? [];
  const mobile: MobileSessionView | null = mobileOverride ?? state?.mobile ?? null;
  const isMobileSelected = selectedId === MOBILE_PEER_ID;
  const onlineCount = peers.filter((p) => p.online).length + (mobile?.connected ? 1 : 0);

  useEffect(() => {
    if (state?.mobile) setMobileOverride(null);
  }, [state?.mobile]);

  useEffect(() => {
    if (selectedId === MOBILE_PEER_ID) return;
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

  // 选中手机扫码且处于开启状态时，每 4 秒轻刷新状态以感知手机离线/上线
  useEffect(() => {
    if (!pageActive || !isMobileSelected || !mobile?.active) return;
    const t = window.setInterval(() => {
      lanApi
        .mobileStatus()
        .then((m) => setState((prev) => (prev ? { ...prev, mobile: m } : prev)))
        .catch(() => {});
    }, 4000);
    return () => window.clearInterval(t);
  }, [pageActive, isMobileSelected, mobile?.active, setState]);

  async function selectMobile(ip?: string) {
    try {
      const m = await lanApi.mobileStart(ip);
      setMobileOverride(m);
      setState((prev) => (prev ? { ...prev, mobile: m } : prev));
      setQrCollapsed(false);
      setSelectedId(MOBILE_PEER_ID);
      refresh();
    } catch (err) {
      flash("err", `开启手机快传失败：${err}`);
    }
  }

  async function refreshMobileToken() {
    try {
      const m = await lanApi.mobileRefresh();
      setMobileOverride(m);
      setState((prev) => (prev ? { ...prev, mobile: m } : prev));
      refresh();
      flash("ok", "已刷新一次性口令，旧二维码已失效");
    } catch (err) {
      flash("err", `刷新口令失败：${err}`);
    }
  }

  async function stopMobileSession() {
    try {
      const m = await lanApi.mobileStop();
      setMobileOverride(m);
      setState((prev) => (prev ? { ...prev, mobile: m } : prev));
      refresh();
      flash("info", "已关闭手机扫码快传");
    } catch (err) {
      flash("err", `停止失败：${err}`);
    }
  }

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

  // 区分历史消息与本次新发/新收的消息：只有新消息执行弹簧上弹，切设备或初次加载不乱跳
  if (lastPeerRef.current !== selectedId) {
    lastPeerRef.current = selectedId;
    seenIdsRef.current = new Set(streamItems.map((x) => x.id));
    seenReadyRef.current = true;
  } else if (!seenReadyRef.current && state) {
    seenIdsRef.current = new Set(streamItems.map((x) => x.id));
    seenReadyRef.current = true;
  }
  const freshIds = new Set<string>();
  for (const it of streamItems) {
    if (!seenIdsRef.current.has(it.id)) {
      freshIds.add(it.id);
    }
  }
  useEffect(() => {
    if (freshIds.size > 0) {
      for (const id of freshIds) seenIdsRef.current.add(id);
    }
    feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  async function openExternalUrl(url: string) {
    try {
      await invoke("ask_open_url", { url });
    } catch (err) {
      flash("err", `无法打开链接：${err}`);
    }
  }

  function collectUrl(url: string) {
    setPendingLink(url);
    navigateTo("collector");
  }

  async function sendTextNow() {
    if (!selectedId || !text.trim()) return;
    const payload = text;
    setText("");
    setSendSeq((s) => s + 1);
    setNotice(null);
    inputRef.current?.focus();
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

  const targetReady = isMobileSelected ? !!mobile?.active : !!selectedPeer;
  const targetName = isMobileSelected ? mobile?.client_label || "手机浏览器" : selectedPeer?.name ?? "对方设备";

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

        {/* 目标设备切换条（始终包含「手机扫码传」入口） */}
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

          {/* 手机扫码免装 App 快传卡片 */}
          <div
            onClick={() => void (isMobileSelected && mobile?.active ? setQrCollapsed(false) : selectMobile())}
            className={`lan-peer ${isMobileSelected ? "selected" : ""}`}
          >
            <div className="lan-avatar">
              <Smartphone size={17} strokeWidth={1.8} />
              <span className={`lan-avatar-dot ${mobile?.connected ? "ok" : ""}`} />
            </div>
            <div className="lan-peer-meta">
              <div className="lan-peer-name">
                <span>手机扫码传</span>
                {mobile?.active && <QrCode size={12} style={{ color: "var(--accent)", flex: "none" }} />}
              </div>
              <div className="lan-peer-sub">
                {mobile?.connected
                  ? `${mobile.client_label || "手机"} 已连接`
                  : mobile?.active
                    ? "等待手机扫码"
                    : "免装 App · 扫码直连"}
              </div>
            </div>
          </div>
        </div>

        {/* 主互传空间 */}
        <div className={`lan-stage ${dragOver ? "drag" : ""}`}>
          <div className="lan-stage-bar">
            <div className="lan-stage-title">
              {isMobileSelected ? (
                <>
                  <span>手机浏览器免装 App 双向直传 · 原图原视频零压缩</span>
                  {mobile?.connected && (
                    <span className="lan-badge">
                      <Smartphone size={11} />
                      {mobile.client_label || "手机"} 在线
                    </span>
                  )}
                </>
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
                <span>可点击上方「手机扫码传」，或在「设备互联」中配对电脑</span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {isMobileSelected && mobile?.active && (
                <button
                  type="button"
                  onClick={() => setQrCollapsed((v) => !v)}
                  className="lan-clear-btn"
                >
                  <QrCode size={12} />
                  <span>{qrCollapsed ? "显示二维码" : "收起二维码"}</span>
                </button>
              )}
              {hasDoneHistory && (
                <button type="button" onClick={() => void lanApi.clearTransfers()} className="lan-clear-btn">
                  <Trash2 size={12} />
                  <span>清屏</span>
                </button>
              )}
            </div>
          </div>

          {/* 手机扫码二维码面板（平滑高度与透明度展开/收起，彻底告别跳变） */}
          <AnimatePresence initial={false}>
            {isMobileSelected && !qrCollapsed && (
              <motion.div
                key="mobile-qr-panel"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
                style={{ overflow: "hidden", flex: "none" }}
              >
                <motion.div
                  initial={{ y: -8 }}
                  animate={{ y: 0 }}
                  exit={{ y: -8 }}
                  transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                  className="lan-mobile-banner"
                >
                  {mobile?.active && mobile.qr_svg ? (
                    <>
                      <motion.div
                        key={mobile.token || mobile.url}
                        initial={{ opacity: 0.35, scale: 0.94 }}
                        animate={{ opacity: 1, scale: 1 }}
                        transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                        className="lan-qr-box"
                        dangerouslySetInnerHTML={{ __html: mobile.qr_svg }}
                      />
                      <div className="lan-mobile-info">
                        <div className="lan-mobile-head">
                          <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text)" }}>
                            {mobile.connected ? `${mobile.client_label || "手机"} 已连入` : "用手机相机或微信扫一扫"}
                          </span>
                          <span
                            className="lan-badge"
                            style={
                              mobile.connected
                                ? undefined
                                : { color: "var(--accent)", background: "color-mix(in srgb, var(--accent) 13%, transparent)" }
                            }
                          >
                            {mobile.connected ? "局域网高速直连" : "等待扫码"}
                          </span>
                        </div>
                        <div className="lan-mobile-url">{mobile.url}</div>
                        {mobile.ips.length > 1 && (
                          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                            <span style={{ fontSize: 11, color: "var(--text-3)" }}>切换网卡 IP：</span>
                            {mobile.ips.map((ip) => (
                              <button
                                key={ip}
                                type="button"
                                onClick={() => void selectMobile(ip)}
                                className={`lan-ip-chip ${ip === mobile.ip ? "on" : ""}`}
                              >
                                {ip}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="lan-mobile-actions">
                          <Button variant="secondary" onClick={() => void copyRaw("mobile-url", mobile.url)}>
                            {copiedKey === "mobile-url" ? <Check size={13} style={{ color: "var(--ok)" }} /> : <Copy size={13} />}
                            {copiedKey === "mobile-url" ? "已复制链接" : "复制链接"}
                          </Button>
                          <Button variant="secondary" onClick={() => void refreshMobileToken()}>
                            <RefreshCw size={13} />
                            刷新口令
                          </Button>
                          <Button variant="destructive" onClick={() => void stopMobileSession()}>
                            <Power size={13} />
                            停止共享
                          </Button>
                        </div>
                      </div>
                    </>
                  ) : (
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 12 }}>
                      <div>
                        <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text)" }}>手机扫码快传已停止</div>
                        <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 2 }}>
                          旧二维码与口令已立即失效，点击右侧按钮可重新生成一次性口令
                        </div>
                      </div>
                      <Button variant="primary" onClick={() => void selectMobile()}>
                        <QrCode size={13} />
                        开启扫码快传
                      </Button>
                    </div>
                  )}
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>

          <div className="lan-feed">
            {streamItems.length === 0 ? (
              targetReady ? (
                <button type="button" onClick={() => void pickAndSendFiles()} className="lan-empty">
                  <div className="lan-empty-icon">
                    <Upload size={22} strokeWidth={1.7} />
                  </div>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text)" }}>
                      {isMobileSelected
                        ? `拖入文件或 ${PASTE_KEY} 粘贴截图发给手机，手机传来的原图也会出现在这里`
                        : `上传文件，或直接 ${PASTE_KEY} 粘贴截图即发`}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 4 }}>
                      {isMobileSelected
                        ? "手机扫上方二维码即可免装 App 互传原图、4K 视频与文字"
                        : `支持拖入多文件、截完图直接 ${PASTE_KEY} 发出、以及下方发送文字与剪贴板`}
                    </div>
                  </div>
                </button>
              ) : (
                <div className="lan-empty">
                  <div className="lan-empty-icon">
                    <Radio size={22} strokeWidth={1.7} />
                  </div>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text)" }}>
                      {isMobileSelected ? "点击上方「开启扫码快传」生成二维码" : "尚未连接到其他设备"}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 4 }}>
                      {isMobileSelected
                        ? "开启后会生成一次性局域网口令，用完可随时停止"
                        : "先去「设备互联」发现或输入 IP 配对，或直接点上方「手机扫码传」"}
                    </div>
                  </div>
                  {isMobileSelected ? (
                    <Button variant="primary" onClick={() => void selectMobile()}>
                      <QrCode size={13} />
                      开启扫码快传
                    </Button>
                  ) : (
                    <Button variant="primary" onClick={() => navigateTo("lan")}>
                      前往设备互联
                    </Button>
                  )}
                </div>
              )
            ) : (
              <>
                {(() => {
                  let qIdx = 0;
                  return streamItems.map((item) => {
                    const queuePos = item.status === "queued" ? ++qIdx : undefined;
                    return (
                      <TransferBubble
                        key={item.id}
                        item={item}
                        queuePos={queuePos}
                        isNew={freshIds.has(item.id)}
                        reduced={reduced}
                        copied={copiedKey === item.id}
                        onCopy={() => item.text && void copyRaw(item.id, item.text)}
                        onOpenUrl={(url) => void openExternalUrl(url)}
                        onCollectUrl={collectUrl}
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
                        onRetry={() =>
                          void lanApi
                            .retryTransfer(item.id)
                            .then((sent) => flash(sent ? "ok" : "info", sent ? "已成功送达" : "对方暂未上线，已保留在队列中按序等待发送"))
                            .catch((e) => flash("err", String(e)))
                        }
                        onCancelQueued={() => void lanApi.cancelQueuedTransfer(item.id)}
                      />
                    );
                  });
                })()}
                <div ref={feedEndRef} />
              </>
            )}
          </div>

          <div className="lan-composer-wrap">
            <div className="lan-composer">
              <button
                type="button"
                title="选择文件发送"
                disabled={!targetReady || busy}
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
                disabled={!targetReady}
                placeholder={
                  targetReady
                    ? `发给 ${targetName}（回车发送，Shift+回车换行）…`
                    : isMobileSelected
                      ? "先开启扫码快传后再发送"
                      : "先选择「手机扫码传」或在「设备互联」连接设备"
                }
                className="lan-composer-input"
              />
              <button
                type="button"
                title="立即发送剪贴板（截图 / 文件 / 文字）"
                disabled={!targetReady || busy}
                onClick={() => void sendClipboardNow()}
                className="lan-tool-btn"
              >
                <ClipboardPaste size={16} />
              </button>
              <motion.button
                type="button"
                title="发送"
                disabled={!targetReady || !text.trim() || busy}
                whileTap={reduced ? undefined : { scale: 0.86 }}
                onClick={() => void sendTextNow()}
                className="lan-send-btn"
              >
                <motion.span
                  key={sendSeq}
                  initial={sendSeq > 0 && !reduced ? { y: 4, opacity: 0.4 } : false}
                  animate={{ y: 0, opacity: 1 }}
                  transition={{ type: "spring", stiffness: 520, damping: 24 }}
                  className="flex items-center justify-center"
                >
                  <ArrowUp size={15} strokeWidth={2.3} />
                </motion.span>
              </motion.button>
            </div>
          </div>

          {dragOver && (
            <div className="lan-drag-mask">
              <div className="lan-drag-icon">
                <Upload size={22} />
              </div>
              <div style={{ fontSize: 13, fontWeight: 500, color: "var(--text)" }}>
                松开即可上传到「{targetName}」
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
  queuePos,
  isNew,
  reduced,
  copied,
  onCopy,
  onOpenUrl,
  onCollectUrl,
  onCopyImage,
  onPreview,
  onOpen,
  onReveal,
  onRespond,
  onRetry,
  onCancelQueued,
}: {
  item: TransferView;
  queuePos?: number;
  isNew: boolean;
  reduced: boolean;
  copied: boolean;
  onCopy: () => void;
  onOpenUrl: (url: string) => void;
  onCollectUrl: (url: string) => void;
  onCopyImage: () => void;
  onPreview: () => void;
  onOpen: () => void;
  onReveal: () => void;
  onRespond: (accept: boolean) => void;
  onRetry: () => void;
  onCancelQueued: () => void;
}) {
  const mine = item.direction === "send";
  const pct =
    item.size > 0 ? Math.min(100, Math.round((item.transferred / item.size) * 100)) : item.status === "done" ? 100 : 0;
  const rawText = item.kind === "text" ? (item.text ?? item.name) : "";
  const parsed = useMemo(() => (item.kind === "text" ? parseMessageLinks(rawText) : null), [item.kind, rawText]);
  const firstUrl = parsed?.urls[0] ?? null;
  const collectable = firstUrl ? isCollectable(firstUrl) : false;

  return (
    <motion.div
      layout={reduced ? undefined : "position"}
      initial={
        isNew
          ? reduced
            ? { opacity: 0 }
            : mine
              ? { opacity: 0, y: 28, scale: 0.86 }
              : { opacity: 0, y: 18, scale: 0.92 }
          : false
      }
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={
        reduced
          ? { duration: 0.1 }
          : {
              type: "spring",
              stiffness: mine ? 460 : 420,
              damping: mine ? 27 : 30,
              mass: mine ? 0.72 : 0.78,
            }
      }
      style={{ transformOrigin: mine ? "bottom right" : "bottom left" }}
      className={`lan-row ${mine ? "mine" : ""}`}
    >
      {item.kind === "text" ? (
        <div className="lan-bubble">
          {parsed?.isPureUrl && firstUrl ? (
            <button
              type="button"
              className="lan-link-card"
              title={`在默认浏览器中打开 ${firstUrl}`}
              onClick={() => onOpenUrl(firstUrl)}
            >
              <span className="lan-link-card-head">
                <Globe size={13} className="shrink-0" />
                <span className="lan-link-card-host">
                  {parsed.segs.find((s) => s.kind === "url")?.kind === "url"
                    ? (parsed.segs.find((s) => s.kind === "url") as { kind: "url"; value: string; host: string }).host
                    : firstUrl}
                </span>
                <ExternalLink size={12} className="lan-link-card-arrow shrink-0" />
              </span>
              <span className="lan-link-card-url">{firstUrl}</span>
            </button>
          ) : (
            <div>
              {parsed?.segs.map((seg, i) =>
                seg.kind === "url" ? (
                  <button
                    key={i}
                    type="button"
                    className="lan-inline-link"
                    title={`在默认浏览器中打开 ${seg.value}`}
                    onClick={() => onOpenUrl(seg.value)}
                  >
                    <span>{seg.value}</span>
                    <ExternalLink size={11} className="lan-inline-link-ico" />
                  </button>
                ) : (
                  <span key={i}>{seg.value}</span>
                ),
              )}
            </div>
          )}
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
              {item.status === "queued"
                ? ` · 排队 #${queuePos ?? 1}（对方上线按序发送）`
                : item.status === "transferring"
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
              {item.status === "queued"
                ? ` · 排队 #${queuePos ?? 1}（对方上线按序发送）`
                : item.status === "transferring"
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
        {item.status === "queued" && (
          <>
            <span style={{ color: "var(--warn)", fontWeight: 500 }}>
              排队 #{queuePos ?? 1} · 对方上线按序发送
            </span>
            <button type="button" onClick={onRetry} className="lan-copy-btn">
              <RefreshCw size={11} />
              <span>重试</span>
            </button>
            <button type="button" onClick={onCancelQueued} className="lan-copy-btn">
              <span>取消</span>
            </button>
          </>
        )}
        {firstUrl && (
          <button type="button" onClick={() => onOpenUrl(firstUrl)} className="lan-copy-btn">
            <ExternalLink size={11} />
            <span>打开网页</span>
          </button>
        )}
        {firstUrl && collectable && (
          <button type="button" onClick={() => onCollectUrl(firstUrl)} className="lan-copy-btn">
            <Download size={11} />
            <span>去采集</span>
          </button>
        )}
        {item.kind === "text" && item.text && (
          <button type="button" onClick={onCopy} className={`lan-copy-btn ${copied ? "done" : ""}`}>
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        )}
      </div>
    </motion.div>
  );
}
