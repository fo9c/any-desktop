import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { disable as disableAutostart, enable as enableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
import { confirm, message, open as openDialog, save } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Archive,
  ArrowLeftRight,
  CheckCircle2,
  Clipboard,
  Cpu,
  Download,
  FolderOpen,
  HardDrive,
  Laptop,
  Lock,
  Monitor,
  PackageX,
  Palette,
  Power,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { Button, PageTitle } from "../ui";
import anyLogo from "../assets/any-logo.png";
import { dataApi, formatAgo, formatBytes, useStorageUsage } from "../services";
import { isWindows } from "../lib/platform";
import { useOnPageActivate } from "../lib/pageActive";
import {
  navigateTo,
  onSettingsTabRequest,
  takePendingSettingsTab,
  type SettingsTabId,
} from "../lib/navigate";
import { lanApi, useLanState, useSelectedPeerId, type PeerView } from "../modules/lan/api";
import LanToast, { type ToastMsg } from "../modules/lan/LanToast";
import type { AiEngineStatus } from "../modules/image/EngineSetupCard";
import AccountsSection from "./AccountsSection";
import {
  checkForUpdate,
  downloadUpdate,
  ensureCheckedOnGeneralTab,
  restartToUpdate,
  setAutoDownload,
  useUpdater,
} from "./updaterStore";
import "../modules/lan/lan.css";
import "./settings.css";

const osLabel = (os: string) => (os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux");

const TAB_ORDER: SettingsTabId[] = ["general", "services", "sync", "storage"];

const paneVariants = {
  enter: (dir: number) => ({
    opacity: 0,
    x: dir * 14,
  }),
  center: {
    opacity: 1,
    x: 0,
    transition: {
      duration: 0.22,
      ease: [0.16, 1, 0.3, 1] as const,
    },
  },
  exit: (dir: number) => ({
    opacity: 0,
    x: dir * -10,
    transition: {
      duration: 0.1,
      ease: [0.4, 0, 1, 1] as const,
    },
  }),
};

export default function SettingsPage() {
  const reduced = !!useReducedMotion();
  const [tab, setTab] = useState<SettingsTabId>(() => takePendingSettingsTab() ?? "general");
  const [dir, setDir] = useState<1 | -1>(1);
  const [notice, setNotice] = useState<ToastMsg | null>(null);
  const updater = useUpdater();
  const updateDot: "ok" | "accent" | undefined =
    updater.state.kind === "ready" || updater.state.kind === "restarting"
      ? "ok"
      : updater.state.kind === "available" || updater.state.kind === "downloading"
        ? "accent"
        : undefined;

  const switchTab = useCallback((next: SettingsTabId) => {
    setTab((prev) => {
      if (prev === next) return prev;
      setDir(TAB_ORDER.indexOf(next) >= TAB_ORDER.indexOf(prev) ? 1 : -1);
      return next;
    });
  }, []);

  useEffect(() => {
    const pending = takePendingSettingsTab();
    if (pending) switchTab(pending);
    return onSettingsTabRequest((t) => switchTab(t));
  }, [switchTab]);

  // 顶部 Tab 栏 120fps GPU 滑动胶囊（与侧边栏同款 Expo-Out 快中慢尾曲线）
  const tabsBarRef = useRef<HTMLDivElement>(null);
  const tabPillRef = useRef<HTMLSpanElement>(null);
  const tabBtnRefs = useRef(new Map<SettingsTabId, HTMLButtonElement>());
  const tabInitRef = useRef(false);

  const syncTabPill = useCallback(
    (animate: boolean) => {
      const bar = tabsBarRef.current;
      const pill = tabPillRef.current;
      const btn = tabBtnRefs.current.get(tab);
      if (!bar || !pill || !btn) return;
      const left = btn.offsetLeft;
      const width = btn.offsetWidth;
      const useAnim = animate && tabInitRef.current && !reduced;
      pill.style.transition = useAnim
        ? "transform 220ms cubic-bezier(0.16, 1, 0.3, 1), width 220ms cubic-bezier(0.16, 1, 0.3, 1), opacity 140ms ease"
        : "none";
      pill.style.width = `${width}px`;
      pill.style.transform = `translate3d(${left}px, 0, 0)`;
      pill.style.opacity = "1";
      tabInitRef.current = true;
    },
    [tab, reduced],
  );

  useLayoutEffect(() => {
    syncTabPill(true);
  }, [syncTabPill]);

  useEffect(() => {
    const onResize = () => syncTabPill(false);
    document.fonts?.ready.then(onResize);
    const ro = new ResizeObserver(onResize);
    if (tabsBarRef.current) ro.observe(tabsBarRef.current);
    return () => ro.disconnect();
  }, [syncTabPill]);

  const flash = (kind: ToastMsg["kind"], text: string) => setNotice({ kind, text });

  const tabs: { id: SettingsTabId; label: string; icon: typeof SlidersHorizontal; dot?: "ok" | "accent" }[] = [
    { id: "general", label: "常规与更新", icon: SlidersHorizontal, dot: updateDot },
    { id: "services", label: "服务与授权", icon: Sparkles },
    { id: "sync", label: "跨端同步", icon: ArrowLeftRight },
    { id: "storage", label: "存储与备份", icon: HardDrive },
  ];

  return (
    <div className="set-page">
      <div className="set-shell">
        <div className="set-header">
          <PageTitle>设置</PageTitle>
          <div ref={tabsBarRef} className="set-tabs" role="tablist">
            <span ref={tabPillRef} aria-hidden className="set-tab-indicator" />
            {tabs.map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  ref={(el) => {
                    if (el) tabBtnRefs.current.set(t.id, el);
                    else tabBtnRefs.current.delete(t.id);
                  }}
                  type="button"
                  role="tab"
                  aria-selected={tab === t.id}
                  onClick={() => switchTab(t.id)}
                  className={`set-tab ${tab === t.id ? "on" : ""}`}
                >
                  <Icon size={13} />
                  <span>{t.label}</span>
                  {t.dot && <span className={`set-tab-dot ${t.dot}`} />}
                </button>
              );
            })}
          </div>
        </div>

        <div className="set-pane-stage">
          <AnimatePresence mode="wait" initial={false} custom={dir}>
            <motion.div
              key={tab}
              custom={dir}
              variants={reduced ? undefined : paneVariants}
              initial={reduced ? { opacity: 0 } : "enter"}
              animate={reduced ? { opacity: 1, transition: { duration: 0.1 } } : "center"}
              exit={reduced ? { opacity: 0, transition: { duration: 0.08 } } : "exit"}
              className="set-pane"
            >
              {tab === "general" && <GeneralTab onFlash={flash} />}
              {tab === "services" && <AccountsSection hideHeading />}
              {tab === "sync" && <SyncTab onFlash={flash} />}
              {tab === "storage" && <StorageTab onFlash={flash} />}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>

      <LanToast notice={notice} onClose={() => setNotice(null)} />
    </div>
  );
}

/* ───────────────────────── 1. 常规与更新 ───────────────────────── */

function GeneralTab({ onFlash }: { onFlash: (kind: ToastMsg["kind"], text: string) => void }) {
  const { version, state, autoDownload } = useUpdater();
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);

  useEffect(() => {
    isAutostartEnabled()
      .then(setAutostart)
      .catch(() => setAutostart(false));
    ensureCheckedOnGeneralTab();
  }, []);

  useOnPageActivate(() => {
    ensureCheckedOnGeneralTab();
  });

  async function toggleAutostart() {
    if (autostart == null || autoBusy) return;
    setAutoBusy(true);
    try {
      if (autostart) {
        await disableAutostart();
        setAutostart(false);
        onFlash("ok", "已关闭开机自动启动");
      } else {
        await enableAutostart();
        setAutostart(true);
        onFlash("ok", "已开启开机自动启动");
      }
    } catch (e) {
      onFlash("err", `设置开机自启失败：${e}`);
    } finally {
      setAutoBusy(false);
    }
  }

  function toggleAutoDownload() {
    const next = !autoDownload;
    setAutoDownload(next);
    onFlash("ok", next ? "已开启后台自动下载更新" : "已切换为手动下载更新");
  }

  const busy = state.kind === "checking" || state.kind === "downloading" || state.kind === "restarting";
  const showBar = state.kind === "downloading" || state.kind === "restarting";
  const pct = state.kind === "restarting" ? 100 : state.kind === "downloading" ? state.percent : null;

  const pill = (() => {
    switch (state.kind) {
      case "ready":
        return { cls: "ok", text: `v${state.update.version} 已下好` };
      case "available":
        return { cls: "accent", text: `新版本 v${state.update.version}` };
      case "downloading":
        return { cls: "accent", text: pct != null ? `自动下载中 ${pct}%` : "正在后台下载…" };
      case "restarting":
        return { cls: "ok", text: "正在重启更新…" };
      case "latest":
        return { cls: "ok", text: "已是最新" };
      case "checking":
        return { cls: "accent", text: "检查中…" };
      case "error":
        return { cls: "err", text: "更新失败" };
      default:
        return { cls: "ok", text: autoDownload ? "自动更新已开启" : "手动更新" };
    }
  })();

  const subtitle = (() => {
    switch (state.kind) {
      case "ready":
        return state.update.body?.trim()
          ? `已自动下好并校验签名 · ${state.update.body.trim()}`
          : `v${state.update.version} 已在后台自动下载并校验完成，点击右侧立即重启即可更新。`;
      case "downloading":
        return `正在后台静默下载 v${state.update.version} 并校验签名，完成后会在左下角提醒重启…`;
      case "available":
        return state.update.body?.trim() || "macOS 与 Windows 双端同步发布，点击右侧下载安装包。";
      case "restarting":
        return `正在安装 v${state.version} 并重新启动 Any，请稍候…`;
      case "error":
        return state.message;
      default:
        return autoDownload
          ? "已开启后台自动下载 · 检测到新版本会自动下好并在左下角提醒重启"
          : "跨平台效率工具台 · 通过 GitHub Releases 自动签名校验更新";
    }
  })();

  return (
    <>
      {/* 品牌光感头卡：融合版本、状态、更新动作与下载进度条 */}
      <div className="set-hero">
        <div className="set-hero-top">
          <div className="set-hero-brand">
            <img src={anyLogo} alt="Any" className="set-logo-tile" draggable={false} />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 17, fontWeight: 700, color: "var(--text)", letterSpacing: "-0.01em" }}>Any</span>
                <span className="set-ver-pill">v{version}</span>
                <span className={`set-status-pill ${pill.cls}`}>
                  {pill.cls === "ok" && <CheckCircle2 size={11} />}
                  <span>{pill.text}</span>
                </span>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 4 }}>{subtitle}</div>
            </div>
          </div>

          <div className="set-hero-actions">
            {state.kind === "ready" && (
              <Button variant="primary" disabled={busy} onClick={() => void restartToUpdate()}>
                <RotateCw size={14} />
                立即重启更新
              </Button>
            )}
            {state.kind === "available" && (
              <Button variant="primary" disabled={busy} onClick={() => void downloadUpdate(false)}>
                <Download size={14} />
                下载 v{state.update.version}
              </Button>
            )}
            {state.kind === "error" && state.update && (
              <Button variant="primary" disabled={busy} onClick={() => void downloadUpdate(false)}>
                <Download size={14} />
                重试下载
              </Button>
            )}
            <Button variant="secondary" disabled={busy} onClick={() => void checkForUpdate(false)}>
              <RefreshCw size={13} className={state.kind === "checking" ? "lan-spin" : ""} />
              检查更新
            </Button>
          </div>
        </div>

        {showBar && (
          <div className="h-[5px] w-full overflow-hidden rounded-full bg-fill-search">
            <div
              className="h-full rounded-full transition-[width] duration-150 ease-standard"
              style={{
                width: pct != null ? `${Math.max(4, pct)}%` : "38%",
                background: "var(--accent)",
                animation: pct == null ? "xc-sweep 1.2s ease-in-out infinite" : undefined,
              }}
            />
          </div>
        )}
      </div>

      {/* 开放式系统偏好行（无多余灰框） */}
      <div className="set-group">
        <div className="set-group-title">系统偏好</div>

        <button type="button" onClick={toggleAutoDownload} className="set-row clickable">
          <div className="set-row-left">
            <div className="set-icon-badge blue">
              <Download size={15} />
            </div>
            <div style={{ textAlign: "left" }}>
              <div className="set-row-title">后台自动下载更新</div>
              <div className="set-row-sub">启动与进入本页时自动检查并静默下载新版本，就绪后在左下角提醒一键重启</div>
            </div>
          </div>
          <span className={`lan-switch ${autoDownload ? "on" : ""}`} />
        </button>

        <button type="button" onClick={() => void toggleAutostart()} disabled={autoBusy} className="set-row clickable">
          <div className="set-row-left">
            <div className="set-icon-badge green">
              <Power size={15} />
            </div>
            <div style={{ textAlign: "left" }}>
              <div className="set-row-title">开机自动启动</div>
              <div className="set-row-sub">登录系统后自动在后台启动，随时响应局域网互联与托盘快捷操作</div>
            </div>
          </div>
          <span className={`lan-switch ${autostart ? "on" : ""}`} />
        </button>

        <div className="set-row">
          <div className="set-row-left">
            <div className="set-icon-badge purple">
              <Palette size={15} />
            </div>
            <div>
              <div className="set-row-title">外观主题</div>
              <div className="set-row-sub">自动跟随系统浅色 / 深色模式实时切换</div>
            </div>
          </div>
          <span style={{ fontSize: 12, color: "var(--text-3)" }}>跟随系统</span>
        </div>

        <div className="set-row" style={{ borderBottom: 0 }}>
          <div className="set-row-left">
            <div className="set-icon-badge blue">
              <ShieldCheck size={15} />
            </div>
            <div>
              <div className="set-row-title">运行平台</div>
              <div className="set-row-sub">数据目录与局域网协议在 macOS / Windows 之间完全互通</div>
            </div>
          </div>
          <span style={{ fontSize: 12, fontFamily: "var(--font-mono)", color: "var(--text-3)" }}>
            {isWindows() ? "Windows" : "macOS"}
          </span>
        </div>
      </div>
    </>
  );
}

/* ───────────────────────── 2. 跨端同步 ───────────────────────── */

function SyncTab({ onFlash }: { onFlash: (kind: ToastMsg["kind"], text: string) => void }) {
  const { state, setState, refresh } = useLanState();
  const [selectedId, setSelectedId] = useSelectedPeerId();
  const [syncBusy, setSyncBusy] = useState(false);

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

  async function saveConfig(patch: Partial<NonNullable<typeof state>["config"]>) {
    if (!state) return;
    const next = { ...state.config, ...patch };
    const updated = await lanApi.updateConfig(next).catch((err) => {
      onFlash("err", `保存失败：${err}`);
      return null;
    });
    if (updated) setState(updated);
  }

  async function runSyncNow() {
    if (!selectedPeer) {
      onFlash("err", "请先在「设备互联」中配对一台设备");
      return;
    }
    setSyncBusy(true);
    onFlash("info", `正在与「${selectedPeer.name}」端到端加密同步…`);
    try {
      const sum = await lanApi.syncNow(selectedPeer.device_id);
      const total = sum.accounts_merged + sum.idents_merged + sum.subs_merged + sum.files_merged + sum.configs_merged;
      onFlash(
        "ok",
        total > 0
          ? `同步完成：合入 ${sum.accounts_merged} 个账号、${sum.idents_merged} 条绑定项、${sum.subs_merged} 条订阅、${sum.files_merged} 个附件`
          : `已与「${selectedPeer.name}」对齐，两边数据已是最新`,
      );
      refresh();
    } catch (err) {
      onFlash("err", `同步失败：${err}`);
    } finally {
      setSyncBusy(false);
    }
  }

  return (
    <>
      {/* 加密同步光感头卡 */}
      <div className="set-hero">
        <div className="set-hero-top">
          <div className="set-hero-brand">
            <div className="set-icon-badge blue" style={{ width: 44, height: 44, borderRadius: 12 }}>
              <Lock size={19} strokeWidth={1.9} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 15.5, fontWeight: 600, color: "var(--text)" }}>局域网端到端加密同步</span>
                <span className="set-status-pill ok">X25519 · ChaCha20</span>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 4 }}>
                {state?.last_sync
                  ? `上次与「${state.last_sync.peer_name}」同步于 ${formatAgo(state.last_sync.ts)}`
                  : selectedPeer
                    ? `复用「设备互联」安全通道与「${selectedPeer.name}」双向合并数据`
                    : "先在侧边栏「设备互联」配对一台设备，即可开启无感自动同步"}
              </div>
            </div>
          </div>

          <div className="set-hero-actions">
            {selectedPeer ? (
              <Button variant="primary" disabled={syncBusy || !selectedPeer.online} onClick={() => void runSyncNow()}>
                <RefreshCw size={13} className={syncBusy ? "lan-spin" : ""} />
                {syncBusy ? "同步中…" : "立即双向同步"}
              </Button>
            ) : (
              <Button variant="primary" onClick={() => navigateTo("lan")}>
                前往设备互联
              </Button>
            )}
          </div>
        </div>

        {/* 目标设备快速切换（精简胶囊，不堆大卡片） */}
        {trustedPeers.length > 0 && (
          <div className="set-sync-peers">
            {trustedPeers.map((peer) => {
              const active = peer.device_id === selectedPeer?.device_id;
              return (
                <button
                  key={peer.device_id}
                  type="button"
                  onClick={() => setSelectedId(peer.device_id)}
                  className={`set-peer-chip ${active ? "on" : ""}`}
                >
                  <span className={`lan-dot ${peer.online ? "ok" : ""}`} />
                  {peer.os === "windows" ? <Monitor size={13} /> : <Laptop size={13} />}
                  <span style={{ fontWeight: active ? 600 : 500 }}>{peer.name}</span>
                  <span style={{ fontSize: 11, color: "var(--text-3)", fontFamily: "var(--font-mono)" }}>
                    {peer.online ? osLabel(peer.os) : "离线"}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 开放式同步规则开关 */}
      {state && (
        <div className="set-group">
          <div className="set-group-title">同步规则与范围</div>

          <button
            type="button"
            className="set-row clickable"
            onClick={() => void saveConfig({ auto_sync_trusted: !state.config.auto_sync_trusted })}
          >
            <div className="set-row-left">
              <div className="set-icon-badge green">
                <ArrowLeftRight size={15} />
              </div>
              <div style={{ textAlign: "left" }}>
                <div className="set-row-title">实时自动同步</div>
                <div className="set-row-sub">设备在线时每次修改账号、订阅或配置后 1.5 秒自动同步；离线改动重连后自动补齐</div>
              </div>
            </div>
            <span className={`lan-switch ${state.config.auto_sync_trusted ? "on" : ""}`} />
          </button>

          <button
            type="button"
            className="set-row clickable"
            onClick={() => void saveConfig({ sync_clipboard: !(state.config.sync_clipboard ?? true) })}
          >
            <div className="set-row-left">
              <div className="set-icon-badge blue">
                <Clipboard size={15} />
              </div>
              <div style={{ textAlign: "left" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span className="set-row-title">跨端通用剪贴板</span>
                  {state.last_clip && (state.config.sync_clipboard ?? true) && (
                    <span className="set-status-pill ok">
                      {state.last_clip.direction === "receive" ? `收到自 ${state.last_clip.peer_name}` : `已同步至 ${state.last_clip.peer_name}`} · {formatAgo(state.last_clip.ts)}
                    </span>
                  )}
                </div>
                <div className="set-row-sub">
                  Mac 与 Windows 自动同步复制的文字、网址与截图（不同步文件）；对方后打开软件时也会自动补齐最新剪贴板
                </div>
              </div>
            </div>
            <span className={`lan-switch ${(state.config.sync_clipboard ?? true) ? "on" : ""}`} />
          </button>

          <button
            type="button"
            className="set-row clickable"
            onClick={() => void saveConfig({ sync_ledger: !state.config.sync_ledger })}
          >
            <div className="set-row-left">
              <div className="set-icon-badge blue">
                <ShieldCheck size={15} />
              </div>
              <div style={{ textAlign: "left" }}>
                <div className="set-row-title">账号台账与附件</div>
                <div className="set-row-sub">同步账号密码、邮箱/手机/社交绑定关系与恢复码附件</div>
              </div>
            </div>
            <span className={`lan-switch ${state.config.sync_ledger ? "on" : ""}`} />
          </button>

          <button
            type="button"
            className="set-row clickable"
            onClick={() => void saveConfig({ sync_subs: !state.config.sync_subs })}
          >
            <div className="set-row-left">
              <div className="set-icon-badge purple">
                <Sparkles size={15} />
              </div>
              <div style={{ textAlign: "left" }}>
                <div className="set-row-title">订阅管理</div>
                <div className="set-row-sub">同步订阅分组、金额、到期日与续费记录</div>
              </div>
            </div>
            <span className={`lan-switch ${state.config.sync_subs ? "on" : ""}`} />
          </button>

          <button
            type="button"
            className="set-row clickable"
            onClick={() => void saveConfig({ sync_config: !state.config.sync_config })}
          >
            <div className="set-row-left">
              <div className="set-icon-badge amber">
                <SlidersHorizontal size={15} />
              </div>
              <div style={{ textAlign: "left" }}>
                <div className="set-row-title">基础配置</div>
                <div className="set-row-sub">同步汇率偏好与网络监控配置（不同步缓存与日志）</div>
              </div>
            </div>
            <span className={`lan-switch ${state.config.sync_config ? "on" : ""}`} />
          </button>
        </div>
      )}
    </>
  );
}

/* ───────────────────────── 3. 存储与备份 ───────────────────────── */

function StorageTab({ onFlash }: { onFlash: (kind: ToastMsg["kind"], text: string) => void }) {
  const { usage, refresh } = useStorageUsage();
  const [busy, setBusy] = useState(false);
  const [aiStatus, setAiStatus] = useState<AiEngineStatus | null>(null);
  const win = isWindows();

  useEffect(() => {
    invoke<AiEngineStatus>("ai_engine_status")
      .then(setAiStatus)
      .catch(() => {});
  }, []);

  const segments = usage
    ? [
        { key: "cache", label: "采集缓存", bytes: usage.cache, color: "var(--series-1)" },
        { key: "db", label: "数据库", bytes: usage.db, color: "var(--series-6)" },
        { key: "logs", label: "日志", bytes: usage.logs, color: "var(--series-4)" },
        { key: "config", label: "配置", bytes: usage.config, color: "var(--series-2)" },
        { key: "tmp", label: "临时文件", bytes: usage.tmp, color: "var(--series-3)" },
      ]
    : [];
  const segTotal = segments.reduce((a, b) => a + b.bytes, 0);

  async function exportBackup() {
    const name = await dataApi.backupFileName();
    const dest = await save({ defaultPath: name, title: "导出备份", filters: [{ name: "Zip", extensions: ["zip"] }] });
    if (!dest) return;
    setBusy(true);
    try {
      const size = await dataApi.exportBackup(dest);
      onFlash("ok", `已导出备份（${formatBytes(size)}）`);
    } catch (err) {
      onFlash("err", `导出失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function importBackup() {
    const src = await openDialog({ title: "选择备份文件", multiple: false, filters: [{ name: "Zip", extensions: ["zip"] }] });
    if (typeof src !== "string") return;
    const ok = await confirm(`将从以下备份恢复数据库、配置和附件：\n${src}\n\n本机互联设备身份与配对信任会保留。恢复后将自动重启 Any。`, {
      title: "从备份导入恢复",
      kind: "warning",
      okLabel: "导入并重启",
      cancelLabel: "取消",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await dataApi.importBackup(src);
    } catch (err) {
      onFlash("err", `导入失败：${err}`);
      setBusy(false);
    }
  }

  async function clearModels() {
    const ok = await confirm("将删除已下载的本地 ONNX 抠图 / 识字模型以释放空间，之后需要时可随时重新下载。", {
      title: "清理本地 AI 模型",
      kind: "warning",
      okLabel: "清理",
      cancelLabel: "取消",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const next = await invoke<AiEngineStatus>("ai_engine_clear");
      setAiStatus(next);
      refresh();
      onFlash("ok", "已清理本地 AI 模型文件");
    } catch (err) {
      onFlash("err", `清理失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function clearAll() {
    if (!usage) return;
    const ok = await confirm(`将删除整个数据文件夹：\n${usage.root}\n\n包括全部设置、监控数据、运行记录和日志。删除后重建空目录并重启 Any。`, {
      title: "清除所有数据",
      kind: "warning",
      okLabel: "清除并重启",
      cancelLabel: "取消",
    });
    if (ok) await dataApi.clearAll();
  }

  async function uninstall() {
    const plan = await dataApi.uninstallPlan();
    const list = [
      ...plan.paths,
      win ? "开机启动项：取消登录自启" : `开机启动项：先关闭，再删除 ${plan.launch_agent}`,
      win
        ? "应用本身：退出后请在系统「应用与功能」中移除"
        : `应用本身：${plan.app_bundle ?? "（开发版没有 .app）"} → 移到废纸篓`,
    ].join("\n");
    const ok = await confirm(`将删除以下内容，然后退出：\n\n${list}${plan.dev ? "\n\n（开发版：只打印路径，不会真的删除）" : ""}`, {
      title: "卸载 Any",
      kind: "warning",
      okLabel: "卸载",
      cancelLabel: "取消",
    });
    if (!ok) return;
    await dataApi.uninstall();
    if (plan.dev) await message("开发版只在终端里打印了要删除的路径，没有删除任何文件。", { title: "卸载（开发版）" });
  }

  return (
    <>
      {/* 三合一存储总览卡：直接替代原来的 3 个重复灰框 */}
      <div className="set-storage-card">
        <div className="set-storage-top">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 12, color: "var(--text-2)", marginBottom: 4 }}>本地数据总占用</div>
            <div className="set-storage-total">{usage ? formatBytes(usage.total) : "—"}</div>
            {usage?.root && <div className="set-storage-path">{usage.root}</div>}
          </div>
          <div style={{ display: "flex", gap: 8, flex: "none" }}>
            <Button variant="secondary" onClick={() => dataApi.reveal()}>
              <FolderOpen size={14} />
              {!win && /Mac/i.test(navigator.platform) ? "在访达中显示" : "打开数据目录"}
            </Button>
            <Button variant="secondary" onClick={refresh}>
              <RefreshCw size={13} />
              刷新
            </Button>
          </div>
        </div>

        <div className="set-storage-bar">
          {segTotal > 0 ? (
            segments
              .filter((s) => s.bytes > 0)
              .map((s) => (
                <div
                  key={s.key}
                  title={`${s.label}：${formatBytes(s.bytes)}`}
                  style={{
                    width: `${Math.max(2, (s.bytes / segTotal) * 100)}%`,
                    background: s.color,
                    borderRadius: 9999,
                  }}
                />
              ))
          ) : (
            <div style={{ width: "100%", height: "100%" }} />
          )}
        </div>

        <div className="set-storage-grid">
          {segments.map((s) => (
            <div key={s.key} className="set-storage-item">
              <div className="set-storage-item-head">
                <span style={{ width: 7, height: 7, borderRadius: "50%", background: s.color, flex: "none" }} />
                <span>{s.label}</span>
              </div>
              <div className="set-storage-item-val">{formatBytes(s.bytes)}</div>
            </div>
          ))}
        </div>
      </div>

      {/* 本地备份与离线迁移（唯一入口，彻底零重复） */}
      <div className="set-group">
        <div className="set-group-title">备份与离线迁移</div>

        <div className="set-row">
          <div className="set-row-left">
            <div className="set-icon-badge blue">
              <Archive size={15} />
            </div>
            <div>
              <div className="set-row-title">导出完整备份</div>
              <div className="set-row-sub">打包数据库、账号附件与偏好配置为单个 .zip 文件，适合归档或换机迁移</div>
            </div>
          </div>
          <div className="set-row-right">
            <Button variant="secondary" disabled={busy} onClick={() => void exportBackup()}>
              导出 .zip
            </Button>
          </div>
        </div>

        <div className="set-row">
          <div className="set-row-left">
            <div className="set-icon-badge cyan">
              <Upload size={15} />
            </div>
            <div>
              <div className="set-row-title">从备份导入恢复</div>
              <div className="set-row-sub">恢复历史备份包（自动保留本机互联身份与配对信任，完成后自动重启）</div>
            </div>
          </div>
          <div className="set-row-right">
            <Button variant="secondary" disabled={busy} onClick={() => void importBackup()}>
              选择文件
            </Button>
          </div>
        </div>

        {aiStatus && !aiStatus.native_apple && (
          <div className="set-row" style={{ borderBottom: 0 }}>
            <div className="set-row-left">
              <div className="set-icon-badge purple">
                <Cpu size={15} />
              </div>
              <div>
                <div className="set-row-title">本地 AI 视觉模型</div>
                <div className="set-row-sub">
                  {aiStatus.total_bytes > 0
                    ? `已占用 ${formatBytes(aiStatus.total_bytes)}（${[
                        aiStatus.matte_ready ? "RMBG-1.4 抠图" : null,
                        aiStatus.ocr_ready ? "PP-OCRv4 识字" : null,
                      ]
                        .filter(Boolean)
                        .join(" + ") || "推理引擎"}）`
                    : "尚未下载本地 ONNX 抠图 / 识字模型"}
                </div>
              </div>
            </div>
            <div className="set-row-right">
              {aiStatus.total_bytes > 0 && (
                <Button variant="secondary" disabled={busy} onClick={() => void clearModels()}>
                  清理模型
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 克制的危险操作区 */}
      <div className="set-danger-box">
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--fail)" }}>重置与卸载</div>
          <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 2 }}>
            清空本地数据库与配置，或彻底移除 Any（建议操作前先导出备份）
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flex: "none" }}>
          <Button variant="destructive" onClick={() => void clearAll()}>
            <Trash2 size={13} />
            清除数据
          </Button>
          <Button variant="destructive" onClick={() => void uninstall()}>
            <PackageX size={13} />
            卸载 Any
          </Button>
        </div>
      </div>
    </>
  );
}
