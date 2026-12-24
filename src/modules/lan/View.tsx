import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  Check,
  ClipboardPaste,
  Copy,
  FileUp,
  FolderOpen,
  Laptop,
  Monitor,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { Button, GroupedList, PageLayout, Section, StatusDot } from "../../ui";
import { formatBytes } from "../../services";
import type { ModuleDef } from "../../core/types";
import { lanApi, useLanState, type PeerView, type TransferView } from "./api";

const osLabel = (os: string) => (os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux");

export default function LanView({ module }: { module: ModuleDef }) {
  const { state, setState, refresh } = useLanState();
  const [selectedId, setSelectedId] = useState<string>("");
  const [text, setText] = useState("");
  const [probeAddr, setProbeAddr] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    setDeviceName((prev) => (prev ? prev : state.config.device_name));
    if (!selectedId) {
      const firstOnline = state.peers.find((p) => p.online);
      if (firstOnline) setSelectedId(firstOnline.device_id);
    } else if (!state.peers.some((p) => p.device_id === selectedId)) {
      setSelectedId(state.peers.find((p) => p.online)?.device_id ?? "");
    }
  }, [state, selectedId]);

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
          if (selectedId && p.paths.length > 0) {
            void sendFiles(p.paths);
          } else if (p.paths.length > 0) {
            setNotice("请先在上方选择一台在线设备再拖入文件");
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

  async function saveConfig(patch: Partial<NonNullable<typeof state>["config"]>) {
    if (!state) return;
    const next = { ...state.config, ...patch };
    const updated = await lanApi.updateConfig(next).catch((err) => {
      setNotice(`保存设置失败：${err}`);
      return null;
    });
    if (updated) {
      setState(updated);
      setDeviceName(updated.config.device_name);
    }
  }

  async function probe() {
    if (!probeAddr.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const peer = await lanApi.probeAddr(probeAddr.trim());
      setSelectedId(peer.device_id);
      setProbeAddr("");
      setNotice(`已找到设备：${peer.name}（${peer.ip}:${peer.port}）`);
      refresh();
    } catch (err) {
      setNotice(`连接失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function pair(peer: PeerView) {
    setBusy(true);
    setNotice(`正在向 ${peer.name} 发送配对请求，请在对方窗口确认…`);
    try {
      const code = await lanApi.pairRequest(peer.device_id);
      setNotice(`已与 ${peer.name} 完成配对（配对码 ${code}）`);
      refresh();
    } catch (err) {
      setNotice(`配对未完成：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function sendText() {
    if (!selectedId || !text.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      await lanApi.sendText(selectedId, text);
      setText("");
    } catch (err) {
      setNotice(`发送文字失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function sendClipboard() {
    if (!selectedId) {
      setNotice("请先选择目标设备");
      return;
    }
    const clip = ((await readText().catch(() => "")) ?? "").trim();
    if (!clip) {
      setNotice("剪贴板里没有文字");
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await lanApi.sendText(selectedId, clip);
    } catch (err) {
      setNotice(`发送剪贴板失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function pickAndSendFiles() {
    if (!selectedId) {
      setNotice("请先选择目标设备");
      return;
    }
    const sel = await openDialog({ multiple: true }).catch(() => null);
    const list = Array.isArray(sel) ? sel : sel ? [sel] : [];
    if (list.length > 0) {
      await sendFiles(list);
    }
  }

  async function sendFiles(paths: string[]) {
    if (!selectedId) return;
    setBusy(true);
    setNotice(null);
    try {
      await lanApi.sendFiles(selectedId, paths);
    } catch (err) {
      setNotice(`发送文件失败：${err}`);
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

  async function copyTransferText(item: TransferView) {
    if (!item.text) return;
    await writeText(item.text).catch(() => navigator.clipboard.writeText(item.text!));
    setCopiedId(item.id);
    window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1500);
  }

  const selectedPeer = state?.peers.find((p) => p.device_id === selectedId) ?? null;

  return (
    <PageLayout title={module.title}>
      <div className={`flex flex-col gap-section ${dragOver ? "rounded-card ring-2 ring-accent/60" : ""}`}>
        {state && state.pending_pairs.length > 0 && (
          <Section title="配对请求">
            <div className="flex flex-col gap-2">
              {state.pending_pairs.map((req) => (
                <div key={req.request_id} className="flex items-center justify-between gap-4 rounded-card bg-bg-sub px-4 py-3">
                  <div className="min-w-0">
                    <div className="text-body font-semibold text-text">
                      {req.name}（{osLabel(req.os)} · {req.ip}）
                    </div>
                    <div className="mt-0.5 text-caption text-text-2">
                      配对码：<span className="font-mono text-body font-semibold text-accent">{req.code}</span> · 指纹 {req.fingerprint}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <Button variant="primary" onClick={() => lanApi.pairRespond(req.request_id, true).then(refresh)}>
                      <Check size={14} />
                      确认配对
                    </Button>
                    <Button variant="secondary" onClick={() => lanApi.pairRespond(req.request_id, false).then(refresh)}>
                      <X size={14} />
                      拒绝
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </Section>
        )}

        <Section title="附近设备">
          <div className="flex flex-col gap-grid">
            {state && state.peers.length > 0 ? (
              <div className="overflow-hidden rounded-card bg-bg-sub">
                {state.peers.map((peer, idx) => {
                  const selected = peer.device_id === selectedId;
                  const DevIcon = peer.os === "windows" ? Monitor : Laptop;
                  return (
                    <div
                      key={peer.device_id}
                      onClick={() => setSelectedId(peer.device_id)}
                      className={`flex cursor-pointer items-center justify-between gap-3 px-4 py-3 transition-colors ${
                        idx > 0 ? "border-t border-line" : ""
                      } ${selected ? "bg-fill-selected" : "hover:bg-fill-search"}`}
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <DevIcon size={18} className="shrink-0 text-text-2" />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-body font-semibold text-text">
                            <StatusDot status={peer.online ? "ok" : "warn"} />
                            <span className="truncate">{peer.name}</span>
                            {peer.trusted && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-fill-search px-2 py-0.5 text-[11px] font-medium text-ok">
                                <ShieldCheck size={11} />
                                已信任
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 text-caption text-text-2">
                            {osLabel(peer.os)} · {peer.ip}:{peer.port} · {peer.online ? "在线" : "离线"}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
                        {peer.trusted ? (
                          <Button variant="secondary" onClick={() => lanApi.unpair(peer.device_id)}>
                            取消信任
                          </Button>
                        ) : (
                          peer.online && (
                            <Button variant="secondary" disabled={busy} onClick={() => void pair(peer)}>
                              配对
                            </Button>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="rounded-card bg-bg-sub px-4 py-5 text-body text-text-2">
                正在同一 Wi-Fi 下自动搜索其他 Any 设备… 请确认另一台设备也已打开 Any 并连在同一个网络。如果路由器开启了 AP 隔离，可在下方直接输入 IP 地址连接。
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <input
                value={probeAddr}
                onChange={(e) => setProbeAddr(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void probe()}
                placeholder="手动添加 IP（例如 192.168.1.23 或 Tailscale IP）"
                className="h-[32px] min-w-[260px] flex-1 rounded-control bg-fill-search px-3 text-body text-text outline-none placeholder:text-text-3"
                spellCheck={false}
              />
              <Button variant="secondary" disabled={busy || !probeAddr.trim()} onClick={() => void probe()}>
                连接
              </Button>
              <Button variant="secondary" onClick={refresh}>
                <RefreshCw size={14} />
                刷新
              </Button>
            </div>
          </div>
        </Section>

        <Section title="快速互传">
          <div className="flex flex-col gap-3 rounded-card bg-bg-sub p-4">
            <div className="text-caption text-text-2">
              当前目标：{selectedPeer ? `${selectedPeer.name}（${selectedPeer.ip}）` : "尚未选择设备（可从上方列表点击选择）"}
            </div>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="输入要发送到另一台设备的文字或链接…（也可以直接把文件拖进窗口发送）"
              rows={3}
              className="w-full resize-none rounded-control bg-fill-search px-3 py-2 text-body text-text outline-none placeholder:text-text-3"
            />
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" disabled={busy || !selectedId || !text.trim()} onClick={() => void sendText()}>
                <Send size={14} />
                发送文字
              </Button>
              <Button variant="secondary" disabled={busy || !selectedId} onClick={() => void sendClipboard()}>
                <ClipboardPaste size={14} />
                发送剪贴板
              </Button>
              <Button variant="secondary" disabled={busy || !selectedId} onClick={() => void pickAndSendFiles()}>
                <FileUp size={14} />
                选择文件发送
              </Button>
            </div>
            {notice && <div className="select-text text-caption text-text-2">{notice}</div>}
          </div>
        </Section>

        {state && state.transfers.length > 0 && (
          <Section title="传输记录">
            <div className="flex flex-col gap-2">
              <div className="overflow-hidden rounded-card bg-bg-sub">
                {state.transfers.map((item, idx) => {
                  const pct = item.size > 0 ? Math.min(100, Math.round((item.transferred / item.size) * 100)) : item.status === "done" ? 100 : 0;
                  const statusLabel =
                    item.status === "pending"
                      ? item.direction === "receive"
                        ? "等待确认"
                        : "等待对方接收…"
                      : item.status === "transferring"
                        ? `${pct}%`
                        : item.status === "done"
                          ? "已完成"
                          : item.status === "rejected"
                            ? "已拒绝"
                            : item.error || "失败";
                  return (
                    <div key={item.id} className={`flex flex-col gap-2 px-4 py-3 ${idx > 0 ? "border-t border-line" : ""}`}>
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="truncate text-body font-semibold text-text">
                            {item.direction === "send" ? "发送" : "收到"} · {item.name}
                          </div>
                          <div className="text-caption text-text-2">
                            {item.peer_name} · {item.kind === "file" ? formatBytes(item.size) : "文本"} · {statusLabel}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {item.direction === "receive" && item.status === "pending" && (
                            <>
                              <Button variant="primary" onClick={() => void lanApi.respondTransfer(item.id, true)}>
                                接收
                              </Button>
                              <Button variant="secondary" onClick={() => void lanApi.respondTransfer(item.id, false)}>
                                拒绝
                              </Button>
                            </>
                          )}
                          {item.kind === "text" && item.text && item.status === "done" && (
                            <Button variant="secondary" onClick={() => void copyTransferText(item)}>
                              {copiedId === item.id ? <Check size={14} /> : <Copy size={14} />}
                              {copiedId === item.id ? "已复制" : "复制"}
                            </Button>
                          )}
                          {item.kind === "file" && item.direction === "receive" && item.status === "done" && item.path && (
                            <>
                              <Button variant="secondary" onClick={() => void lanApi.openFile(item.id).catch((e) => setNotice(String(e)))}>
                                打开
                              </Button>
                              <Button variant="secondary" onClick={() => void lanApi.revealFile(item.id).catch((e) => setNotice(String(e)))}>
                                <FolderOpen size={14} />
                                定位
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                      {item.status === "transferring" && (
                        <div className="h-1.5 overflow-hidden rounded-full bg-fill-search">
                          <div className="h-full bg-accent transition-all duration-150" style={{ width: `${pct}%` }} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-end">
                <Button variant="secondary" onClick={() => void lanApi.clearTransfers()}>
                  <Trash2 size={14} />
                  清空已完成记录
                </Button>
              </div>
            </div>
          </Section>
        )}

        <Section title="本机与偏好">
          <div className="flex flex-col gap-grid">
            <GroupedList
              rows={[
                {
                  icon: Radio,
                  title: `本机指纹 ${state?.self_info.fingerprint || "—"}`,
                  value: state ? `TCP 端口 ${state.self_info.port} · ${state.self_info.discovery_ok ? "自动发现已开启" : "广播兜底模式"}` : "—",
                },
                {
                  icon: ShieldCheck,
                  title: "已信任设备自动接收文件与文字",
                  value: state?.config.auto_accept_trusted ? "已开启" : "已关闭",
                  onClick: () => state && void saveConfig({ auto_accept_trusted: !state.config.auto_accept_trusted }),
                },
                {
                  icon: FolderOpen,
                  title: "文件保存位置",
                  value: state?.self_info.save_dir || "系统下载目录",
                  onClick: () => void chooseSaveDir(),
                },
              ]}
            />
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                placeholder="本机显示名称"
                className="h-[32px] w-[240px] rounded-control bg-fill-search px-3 text-body text-text outline-none placeholder:text-text-3"
              />
              <Button variant="secondary" onClick={() => void saveConfig({ device_name: deviceName })}>
                保存名称
              </Button>
              <Button
                variant="secondary"
                onClick={() => state && void saveConfig({ enabled: !state.config.enabled })}
              >
                {state?.config.enabled ? "暂停局域网互联" : "恢复局域网互联"}
              </Button>
            </div>
          </div>
        </Section>
      </div>
    </PageLayout>
  );
}
