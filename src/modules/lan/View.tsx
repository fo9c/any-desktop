import { useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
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
  Link2,
  Monitor,
  Paperclip,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Button, PageTitle } from "../../ui";
import { formatBytes } from "../../services";
import type { ModuleDef } from "../../core/types";
import { lanApi, useLanState, type PeerView, type TransferView } from "./api";

const osLabel = (os: string) => (os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux");

function shortTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default function LanView({ module }: { module: ModuleDef }) {
  const { state, setState, refresh } = useLanState();
  const [selectedId, setSelectedId] = useState<string>("");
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

  const peers = state?.peers ?? [];
  const selectedPeer = useMemo(() => peers.find((p) => p.device_id === selectedId) ?? null, [peers, selectedId]);
  const myIp = state?.self_info.local_ips?.[0] ?? "";

  // 默认选中第一台在线（优先已信任）的设备
  useEffect(() => {
    if (!state) return;
    if (!selectedId || !state.peers.some((p) => p.device_id === selectedId)) {
      const preferred = state.peers.find((p) => p.online && p.trusted) ?? state.peers.find((p) => p.online);
      setSelectedId(preferred?.device_id ?? "");
    }
  }, [state, selectedId]);

  // 消息/文件列表（按时间正序显示在气泡区）
  const streamItems = useMemo(() => {
    const all = state?.transfers ?? [];
    const filtered = selectedId ? all.filter((t) => t.peer_id === selectedId || t.status === "pending") : all;
    return [...filtered].reverse();
  }, [state?.transfers, selectedId]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [streamItems.length]);

  // 拖拽文件直接发送到当前选中的设备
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

  // 一键连接 IP 并自动发起配对（如果还未信任）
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
    const clip = ((await readText().catch(() => "")) ?? "").trim();
    if (!clip) {
      flash("info", "剪贴板里没有文字");
      return;
    }
    setNotice(null);
    try {
      await lanApi.sendText(selectedId, clip);
    } catch (err) {
      flash("err", `发送失败：${err}`);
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

  async function chooseSaveDir() {
    if (!state) return;
    const sel = await openDialog({ directory: true, multiple: false }).catch(() => null);
    if (typeof sel === "string") {
      await saveConfig({ save_dir: sel });
    }
  }

  const hasDoneHistory = (state?.transfers ?? []).some((t) => t.status === "done" || t.status === "rejected" || t.status === "failed");

  return (
    <div className="absolute inset-0 flex flex-col px-gutter pt-page-header pb-5">
      <div className="relative mx-auto flex min-h-0 w-full max-w-page flex-1 flex-col gap-4">
        {/* 顶栏：标题 + 本机状态胶囊 + IP 连接 / 设置 */}
        <div className="flex flex-wrap items-center gap-3">
          <PageTitle>{module.title}</PageTitle>

          {/* 本机名称 + IP 一键复制 */}
          <div className="flex items-center gap-1.5 rounded-full bg-bg-sub px-2.5 py-1 text-caption text-text-2">
            <span
              className={`h-1.5 w-1.5 rounded-full ${state?.config.enabled ? "bg-ok" : "bg-text-3"}`}
            />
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
                className="w-[120px] bg-transparent text-caption font-medium text-text outline-none"
              />
            ) : (
              <button
                type="button"
                title="点击修改本机名称"
                onClick={() => {
                  setNameDraft(state?.config.device_name ?? "");
                  setEditingName(true);
                }}
                className="font-medium text-text transition-opacity hover:opacity-75"
              >
                {state?.config.device_name || "本机"}
              </button>
            )}
            {myIp && (
              <button
                type="button"
                title="点击复制本机局域网 IP"
                onClick={() => void copyRaw("my-ip", myIp)}
                className="ml-0.5 inline-flex items-center gap-1 rounded-full bg-fill-search px-2 py-0.5 font-mono text-[11px] text-text-2 transition-colors hover:text-text"
              >
                {copiedKey === "my-ip" ? <Check size={11} className="text-ok" /> : null}
                {copiedKey === "my-ip" ? "已复制" : myIp}
              </button>
            )}
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setProbeOpen((o) => !o);
                setSettingsOpen(false);
              }}
              className={`inline-flex h-[30px] items-center gap-1.5 rounded-full px-3 text-caption font-medium transition-colors ${
                probeOpen ? "bg-text text-bg" : "bg-bg-sub text-text hover:bg-fill-search"
              }`}
            >
              <Link2 size={13} />
              IP 连接
            </button>
            <button
              type="button"
              title="刷新附近设备"
              onClick={refresh}
              className="grid h-[30px] w-[30px] place-items-center rounded-full bg-bg-sub text-text-2 transition-colors hover:bg-fill-search hover:text-text"
            >
              <RefreshCw size={13} />
            </button>
            <button
              type="button"
              title="偏好设置"
              onClick={() => {
                setSettingsOpen((o) => !o);
                setProbeOpen(false);
              }}
              className={`grid h-[30px] w-[30px] place-items-center rounded-full transition-colors ${
                settingsOpen ? "bg-text text-bg" : "bg-bg-sub text-text-2 hover:bg-fill-search hover:text-text"
              }`}
            >
              <Settings2 size={13} />
            </button>
          </div>
        </div>

        {/* 展开：IP 直连并自动配对 */}
        <AnimatePresence initial={false}>
          {probeOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.18, ease: [0.25, 0.1, 0.25, 1] }}
              className="overflow-hidden"
            >
              <div className="flex items-center gap-2 rounded-card bg-bg-sub px-3 py-2.5">
                <Link2 size={14} className="shrink-0 text-text-2" />
                <input
                  autoFocus
                  value={probeAddr}
                  onChange={(e) => setProbeAddr(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void connectAndPair()}
                  placeholder="输入对方 IP（例如 192.168.0.101），回车连接并自动发起配对"
                  spellCheck={false}
                  className="h-[28px] flex-1 bg-transparent text-body text-text outline-none placeholder:text-text-3"
                />
                <Button variant="primary" disabled={busy || !probeAddr.trim()} onClick={() => void connectAndPair()}>
                  连接并配对
                </Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* 展开：轻量偏好面板 */}
        <AnimatePresence initial={false}>
          {settingsOpen && state && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.18, ease: [0.25, 0.1, 0.25, 1] }}
              className="overflow-hidden"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-card bg-bg-sub px-4 py-3 text-caption">
                <div className="flex flex-wrap items-center gap-4">
                  <button
                    type="button"
                    onClick={() => void saveConfig({ auto_accept_trusted: !state.config.auto_accept_trusted })}
                    className="inline-flex items-center gap-2 text-text"
                  >
                    <span
                      className={`relative h-4 w-7 rounded-full transition-colors ${
                        state.config.auto_accept_trusted ? "bg-ok" : "bg-fill-search"
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 h-3 w-3 rounded-full bg-bg shadow transition-transform ${
                          state.config.auto_accept_trusted ? "left-3.5" : "left-0.5"
                        }`}
                      />
                    </span>
                    已信任设备自动接收
                  </button>
                  <button
                    type="button"
                    onClick={() => void chooseSaveDir()}
                    className="inline-flex items-center gap-1.5 text-text-2 transition-colors hover:text-text"
                  >
                    <FolderOpen size={13} />
                    <span className="max-w-[260px] truncate">保存到：{state.self_info.save_dir}</span>
                  </button>
                </div>
                <div className="flex items-center gap-3 text-text-3">
                  <span className="font-mono text-[11px]">
                    端口 {state.self_info.port} · 指纹 {state.self_info.fingerprint}
                  </span>
                  <button
                    type="button"
                    onClick={() => void saveConfig({ enabled: !state.config.enabled })}
                    className="text-text-2 transition-colors hover:text-text"
                  >
                    {state.config.enabled ? "暂停互联" : "恢复互联"}
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* 来电式配对确认横幅 */}
        <AnimatePresence initial={false}>
          {state?.pending_pairs.map((req) => (
            <motion.div
              key={req.request_id}
              initial={{ opacity: 0, y: -8, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -8, scale: 0.98 }}
              className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-accent/30 bg-bg-sub px-5 py-3.5"
            >
              <div className="flex items-center gap-3.5">
                <div className="grid h-10 w-10 place-items-center rounded-full bg-accent/15 text-accent">
                  {req.os === "windows" ? <Monitor size={18} /> : <Laptop size={18} />}
                </div>
                <div>
                  <div className="text-body font-semibold text-text">
                    {req.name} 请求与你配对
                  </div>
                  <div className="text-caption text-text-2">
                    {osLabel(req.os)} · {req.ip} · 核对配对码
                  </div>
                </div>
                <span className="ml-2 rounded-control bg-fill-search px-3 py-1 font-mono text-[18px] font-semibold tracking-[0.2em] text-accent tabular-nums">
                  {req.code}
                </span>
              </div>
              <div className="flex items-center gap-2">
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

        {/* 设备选择器（AirDrop 式大图标卡片） */}
        <div className="flex flex-wrap items-center gap-3">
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
                className={`group relative flex min-w-[168px] cursor-pointer items-center gap-3 rounded-card border px-3.5 py-2.5 transition-all ${
                  selected
                    ? "border-accent/60 bg-fill-selected shadow-[0_0_0_3px_rgba(10,132,255,0.12)]"
                    : "border-transparent bg-bg-sub hover:bg-fill-search"
                }`}
              >
                <div className="relative grid h-10 w-10 shrink-0 place-items-center rounded-full bg-fill-search text-text">
                  <DevIcon size={18} />
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-bg-sub ${
                      peer.online ? "bg-ok" : "bg-text-3"
                    }`}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1 text-body font-semibold text-text">
                    <span className="max-w-[120px] truncate">{peer.name}</span>
                    {peer.trusted && <ShieldCheck size={12} className="shrink-0 text-ok" />}
                  </div>
                  <div className="font-mono text-[11px] text-text-2">{peer.ip}</div>
                </div>
                <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                  {peer.trusted ? (
                    <button
                      type="button"
                      title="取消信任"
                      onClick={() => void lanApi.unpair(peer.device_id)}
                      className="grid h-6 w-6 place-items-center rounded-full text-text-3 opacity-0 transition-opacity hover:bg-fill-search hover:text-fail group-hover:opacity-100"
                    >
                      <X size={13} />
                    </button>
                  ) : (
                    peer.online && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void pair(peer)}
                        className="rounded-full bg-accent px-2.5 py-0.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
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
            className="flex h-[62px] items-center gap-2 rounded-card border border-dashed border-line px-4 text-caption font-medium text-text-2 transition-colors hover:border-accent/50 hover:text-text"
          >
            <Plus size={15} />
            {peers.length === 0 ? "自动发现中… 或点此输入 IP 配对" : "添加设备"}
          </button>
        </div>

        {/* 主互传画布（气泡 + 文件卡片 + 拖拽投送区） */}
        <div
          className={`relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-card bg-bg-sub transition-all ${
            dragOver ? "ring-2 ring-accent" : ""
          }`}
        >
          {/* 拖拽遮罩 */}
          <AnimatePresence>
            {dragOver && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-bg/85 backdrop-blur-sm"
              >
                <div className="grid h-14 w-14 place-items-center rounded-full bg-accent/15 text-accent">
                  <Upload size={24} />
                </div>
                <div className="text-body font-semibold text-text">
                  {selectedPeer ? `松手发送给「${selectedPeer.name}」` : "请先在上方选中一台设备"}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* 顶部轻提示 + 清屏 */}
          {(notice || hasDoneHistory) && (
            <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2 text-caption">
              <div
                className={`truncate ${
                  notice?.kind === "err" ? "text-fail" : notice?.kind === "ok" ? "text-ok" : "text-text-2"
                }`}
              >
                {notice?.text ?? (selectedPeer ? `与 ${selectedPeer.name} 的互传空间` : "互传空间")}
              </div>
              {hasDoneHistory && (
                <button
                  type="button"
                  onClick={() => void lanApi.clearTransfers()}
                  className="inline-flex shrink-0 items-center gap-1 text-[11px] text-text-3 transition-colors hover:text-text"
                >
                  <Trash2 size={11} />
                  清屏
                </button>
              )}
            </div>
          )}

          {/* 中央消息/文件流动区 */}
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
            {streamItems.length === 0 ? (
              <button
                type="button"
                onClick={() => void pickAndSendFiles()}
                className="m-auto flex flex-col items-center justify-center gap-3 rounded-card px-8 py-10 text-center transition-colors hover:bg-fill-search/60"
              >
                <div className="grid h-14 w-14 place-items-center rounded-full bg-fill-search text-text-2">
                  <Upload size={22} />
                </div>
                <div>
                  <div className="text-body font-medium text-text">
                    {selectedPeer ? `把文件拖进来，或点此发给「${selectedPeer.name}」` : "先连接并选中一台设备，就可以随时互传"}
                  </div>
                  <div className="mt-1 text-caption text-text-3">
                    支持多文件直传、SHA-256 校验，以及下方一键发送文字与剪贴板
                  </div>
                </div>
              </button>
            ) : (
              <div className="flex flex-col gap-3">
                {streamItems.map((item) => (
                  <TransferBubble
                    key={item.id}
                    item={item}
                    copied={copiedKey === item.id}
                    onCopy={() => item.text && void copyRaw(item.id, item.text)}
                    onOpen={() => void lanApi.openFile(item.id).catch((e) => flash("err", String(e)))}
                    onReveal={() => void lanApi.revealFile(item.id).catch((e) => flash("err", String(e)))}
                    onRespond={(accept) => void lanApi.respondTransfer(item.id, accept)}
                  />
                ))}
                <div ref={feedEndRef} />
              </div>
            )}
          </div>

          {/* 底部统一发送栏 */}
          <div className="border-t border-line px-3 py-2.5">
            <div className="flex items-end gap-2 rounded-[14px] bg-fill-search px-2.5 py-2">
              <button
                type="button"
                title="选择文件发送"
                disabled={!selectedId || busy}
                onClick={() => void pickAndSendFiles()}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-text-2 transition-colors hover:bg-bg-sub hover:text-text disabled:opacity-40"
              >
                <Paperclip size={16} />
              </button>
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendTextNow();
                  }
                }}
                placeholder={selectedPeer ? `发送文字或链接给 ${selectedPeer.name}（回车发送）…` : "先选中上方设备…"}
                rows={1}
                className="max-h-[120px] min-h-[32px] flex-1 resize-none bg-transparent py-1.5 text-body text-text outline-none placeholder:text-text-3"
              />
              <button
                type="button"
                title="一键发送剪贴板内容"
                disabled={!selectedId || busy}
                onClick={() => void sendClipboardNow()}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-text-2 transition-colors hover:bg-bg-sub hover:text-text disabled:opacity-40"
              >
                <ClipboardPaste size={15} />
              </button>
              <button
                type="button"
                title="发送"
                disabled={!selectedId || !text.trim() || busy}
                onClick={() => void sendTextNow()}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-accent text-white transition-opacity hover:opacity-90 disabled:opacity-35"
              >
                <ArrowUp size={16} strokeWidth={2.2} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function TransferBubble({
  item,
  copied,
  onCopy,
  onOpen,
  onReveal,
  onRespond,
}: {
  item: TransferView;
  copied: boolean;
  onCopy: () => void;
  onOpen: () => void;
  onReveal: () => void;
  onRespond: (accept: boolean) => void;
}) {
  const mine = item.direction === "send";
  const pct = item.size > 0 ? Math.min(100, Math.round((item.transferred / item.size) * 100)) : item.status === "done" ? 100 : 0;

  return (
    <div className={`flex flex-col ${mine ? "items-end" : "items-start"}`}>
      {item.kind === "text" ? (
        <div
          className={`group relative max-w-[78%] rounded-[16px] px-3.5 py-2.5 text-body leading-relaxed ${
            mine ? "rounded-br-[6px] bg-accent text-white" : "rounded-bl-[6px] bg-fill-search text-text"
          }`}
        >
          <div className="select-text whitespace-pre-wrap break-words">{item.text ?? item.name}</div>
          {item.direction === "receive" && item.status === "pending" && (
            <div className="mt-2 flex gap-1.5">
              <Button variant="primary" onClick={() => onRespond(true)}>
                接收
              </Button>
              <Button variant="secondary" onClick={() => onRespond(false)}>
                拒绝
              </Button>
            </div>
          )}
          {item.status === "done" && item.text && (
            <button
              type="button"
              title="复制"
              onClick={onCopy}
              className={`absolute -bottom-2 ${mine ? "-left-8" : "-right-8"} grid h-6 w-6 place-items-center rounded-full bg-bg text-text-2 shadow-sm opacity-0 transition-opacity hover:text-text group-hover:opacity-100`}
            >
              {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
            </button>
          )}
        </div>
      ) : (
        <div
          className={`relative w-full max-w-[360px] overflow-hidden rounded-[14px] border px-3.5 py-3 ${
            mine ? "border-accent/25 bg-accent/10" : "border-line bg-fill-search"
          }`}
        >
          <div className="flex items-center gap-3">
            <div className={`grid h-9 w-9 shrink-0 place-items-center rounded-[10px] ${mine ? "bg-accent/15 text-accent" : "bg-bg-sub text-text-2"}`}>
              <FileIcon size={17} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-body font-medium text-text">{item.name}</div>
              <div className="text-[11px] text-text-2 tabular-nums">
                {formatBytes(item.size)}
                {item.status === "transferring"
                  ? ` · ${pct}%`
                  : item.status === "pending"
                    ? item.direction === "receive"
                      ? " · 等待确认"
                      : " · 等待接收"
                    : item.status === "rejected"
                      ? " · 已拒绝"
                      : item.status === "failed"
                        ? ` · ${item.error || "失败"}`
                        : " · 已送达"}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {item.direction === "receive" && item.status === "pending" && (
                <>
                  <button
                    type="button"
                    onClick={() => onRespond(true)}
                    className="rounded-full bg-accent px-2.5 py-1 text-[11px] font-medium text-white"
                  >
                    接收
                  </button>
                  <button
                    type="button"
                    onClick={() => onRespond(false)}
                    className="rounded-full bg-bg-sub px-2.5 py-1 text-[11px] font-medium text-text-2"
                  >
                    拒绝
                  </button>
                </>
              )}
              {item.kind === "file" && item.direction === "receive" && item.status === "done" && item.path && (
                <>
                  <button
                    type="button"
                    onClick={onOpen}
                    className="rounded-full bg-bg-sub px-2.5 py-1 text-[11px] font-medium text-text transition-colors hover:bg-bg"
                  >
                    打开
                  </button>
                  <button
                    type="button"
                    title="在文件夹中定位"
                    onClick={onReveal}
                    className="grid h-6 w-6 place-items-center rounded-full bg-bg-sub text-text-2 transition-colors hover:bg-bg hover:text-text"
                  >
                    <FolderOpen size={12} />
                  </button>
                </>
              )}
            </div>
          </div>
          {item.status === "transferring" && (
            <div className="absolute inset-x-0 bottom-0 h-[3px] bg-black/5">
              <div className="h-full bg-accent transition-all duration-150" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      )}
      <div className="mt-1 px-1 text-[11px] text-text-3 tabular-nums">
        {shortTime(item.ts)}
        {item.status === "failed" && item.kind === "text" ? ` · ${item.error || "失败"}` : ""}
        {item.status === "rejected" && item.kind === "text" ? " · 已拒绝" : ""}
      </div>
    </div>
  );
}
