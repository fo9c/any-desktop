import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Download, RotateCw, Search, Settings, X, type LucideIcon } from "lucide-react";
import { isWindows } from "../lib/platform";
import { navigateToSettings } from "../lib/navigate";
import { iconByName } from "../ui/Icon";
import { StatusDot, Squircle } from "../ui";
import { useAllStatuses } from "../services";
import { useLanIndicators } from "../modules/lan/syncStatus";
import { dismissUpdateBanner, restartToUpdate, useUpdater } from "./updaterStore";
import { HOME_ID, useModules } from "./registry";
import { groupTitles, type ModuleGroup, type Status } from "../core/types";

export type PageId = string; // "today" | "settings" | 模块 id

interface SidebarProps {
  current: PageId;
  onSelect: (id: PageId) => void;
}

function NavRow({
  id,
  label,
  icon: Icon,
  highlighted,
  status,
  badgeCount,
  dotColor,
  btnRef,
  onSelect,
}: {
  id: PageId;
  label: string;
  icon: LucideIcon;
  highlighted: boolean;
  status?: Status;
  badgeCount?: number;
  dotColor?: string;
  btnRef: (el: HTMLButtonElement | null) => void;
  onSelect: (id: PageId) => void;
}) {
  return (
    <button
      ref={btnRef}
      type="button"
      onClick={() => onSelect(id)}
      className={`sb-nav-row ${highlighted ? "on" : ""}`}
    >
      <Icon size={16} className={`relative z-[1] shrink-0 transition-colors duration-150 ${highlighted ? "text-accent" : "text-text-2"}`} />
      <span className={`relative z-[1] min-w-0 flex-1 truncate ${highlighted ? "font-medium" : ""}`}>{label}</span>
      {badgeCount && badgeCount > 0 ? (
        <span
          className="relative z-[1] inline-flex h-[16px] min-w-[16px] shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-white tabular-nums"
          style={{ background: "var(--accent)" }}
        >
          {badgeCount}
        </span>
      ) : dotColor ? (
        <span className="relative z-[1] h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: dotColor }} />
      ) : status && status !== "ok" ? (
        <span className="relative z-[1]">
          <StatusDot status={status} />
        </span>
      ) : null}
    </button>
  );
}

const groupOrder: ModuleGroup[] = ["data", "tools", "connect", "script", "server"];

/** 搜索别名：页面名之外常被想到的叫法（中英文、功能词），只用来筛选侧栏 */
const ALIASES: Record<string, string> = {
  "quick-ask": "ai 问答 聊天 助手 annie wenda",
  subscriptions: "续费 会员 订阅 subscription dingyue dy",
  ledger: "账户 邮箱 手机号 密码 account zhanghao zh",
  collector: "下载 x twitter 推特 b站 bilibili 抖音 youtube 视频 图片 caijigongju cj cjgj",
  image: "媒体 图片 视频 剪辑 裁剪 截取 片段 抠图 去背景 透明 gif 识字 识别 文字 ocr 截图 提取 格式 压缩 转换 尺寸 heic webp png jpg exif meiti shipin jianji video clip trim tupiangongju tupian tp tpgj koutu kt shizi wzsb zhuanhuan",
  fx: "汇率 货币 美元 外币 换算 exchange huilvjisuan huilv hl hljs",
  lan: "设备互联 连接 配对 ip 发现 局域网 重连 hulian shebei lianjie peidui",
  "lan-transfer": "数据传输 互传 传文件 传图 截图 剪贴板 localsend airdrop chuanshu huchuan",
  license: "激活码 授权 签名 license shouquanqianfa sq sqqf",
  netwatch: "网络 测速 延迟 代理 ip wangluo wl",
  settings: "设置 偏好 数据 同步 备份 导入 导出 存储 更新 模型 卸载 自启 setting shezhi sz tongbu beifen",
};

export default function Sidebar({ current, onSelect }: SidebarProps) {
  const reduced = !!useReducedMotion();
  const modules = useModules();
  const home = modules.find((m) => m.id === HOME_ID);
  const statuses = useAllStatuses();
  const lanInd = useLanIndicators();
  const updater = useUpdater();
  const updateState = updater.state;
  const updateReady = updateState.kind === "ready";
  const updateRestarting = updateState.kind === "restarting";
  const updateDownloading = updateState.kind === "downloading";
  const updateAvailable = updateState.kind === "available";
  const showReadyCard =
    (updateReady && updater.dismissedVersion !== updateState.update.version) || updateRestarting;
  const showDownloadingCard = updateDownloading;
  const settingsDotColor =
    updateReady || updateRestarting
      ? "var(--ok)"
      : updateAvailable || updateDownloading
        ? "var(--accent)"
        : undefined;

  const selectPage = (id: PageId) => {
    if (id !== current) onSelect(id);
  };

  // 搜索：按页面名和别名筛选侧栏；回车打开第一项
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();
  const hit = (id: string, title: string) => !query || title.toLowerCase().includes(query) || (ALIASES[id] ?? "").includes(query);
  const firstHit = [home, ...groupOrder.flatMap((g) => modules.filter((m) => m.group === g && m.id !== HOME_ID))]
    .filter((m): m is NonNullable<typeof m> => !!m)
    .find((m) => hit(m.id, m.title));
  const settingsHit = hit("settings", "设置");
  const winMode = isWindows();

  // 120fps 纯 GPU 合成层选中指示胶囊：彻底避开 layoutId 在 backdrop-filter + clip-path 下的重排掉帧
  // 曲线采用 Expo-Out（中段极速启动，末端丝滑缓降落地），响应干脆不拖沓
  const shellRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const hasPlacedRef = useRef(false);

  const registerRow = useCallback(
    (id: string) => (el: HTMLButtonElement | null) => {
      if (el) rowRefs.current.set(id, el);
      else rowRefs.current.delete(id);
    },
    [],
  );

  const positionPill = useCallback(
    (animate: boolean) => {
      const shell = shellRef.current;
      const pill = pillRef.current;
      const btn = rowRefs.current.get(current);
      if (!shell || !pill) return;
      if (!btn) {
        pill.style.opacity = "0";
        return;
      }
      const sRect = shell.getBoundingClientRect();
      const bRect = btn.getBoundingClientRect();
      if (bRect.width <= 0 || bRect.height <= 0) {
        pill.style.opacity = "0";
        return;
      }
      // 若滚动条把选中项滚出 nav 可视区，轻柔隐藏避免盖到搜索框或设置栏
      const nav = navRef.current;
      if (nav && nav.contains(btn)) {
        const nRect = nav.getBoundingClientRect();
        if (bRect.bottom < nRect.top + 4 || bRect.top > nRect.bottom - 4) {
          pill.style.opacity = "0";
          return;
        }
      }
      const x = Math.round((bRect.left - sRect.left) * 2) / 2;
      const y = Math.round((bRect.top - sRect.top) * 2) / 2;
      const w = Math.round(bRect.width * 2) / 2;
      const h = Math.round(bRect.height * 2) / 2;

      const useAnim = animate && hasPlacedRef.current && !reduced;
      pill.style.transition = useAnim
        ? "transform 220ms cubic-bezier(0.16, 1, 0.3, 1), opacity 140ms ease"
        : "none";
      pill.style.width = `${w}px`;
      pill.style.height = `${h}px`;
      pill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      pill.style.opacity = "1";
      hasPlacedRef.current = true;
    },
    [current, reduced],
  );

  // 切换页面：触发 220ms Expo-Out 丝滑滑动；仅搜索/更新卡片变化时瞬时贴合不漂移
  const prevCurrentRef = useRef(current);
  useLayoutEffect(() => {
    const pageChanged = prevCurrentRef.current !== current;
    prevCurrentRef.current = current;
    positionPill(pageChanged);
  }, [current, query, showReadyCard, showDownloadingCard, modules.length, positionPill]);

  useEffect(() => {
    const syncInstant = () => positionPill(false);
    const nav = navRef.current;
    nav?.addEventListener("scroll", syncInstant, { passive: true });
    const ro = new ResizeObserver(syncInstant);
    if (shellRef.current) ro.observe(shellRef.current);
    return () => {
      nav?.removeEventListener("scroll", syncInstant);
      ro.disconnect();
    };
  }, [positionPill]);

  // 指针在液体玻璃表面滑过时，柔化追踪一束微弱的玻璃表面反射高光（零重渲染，仅改 CSS 变量）
  const sheenRef = useRef<HTMLDivElement>(null);
  const onGlassMove = (e: React.PointerEvent<HTMLElement>) => {
    if (reduced || !sheenRef.current) return;
    const r = e.currentTarget.getBoundingClientRect();
    sheenRef.current.style.setProperty("--mx", `${Math.round(e.clientX - r.left)}px`);
    sheenRef.current.style.setProperty("--my", `${Math.round(e.clientY - r.top)}px`);
    sheenRef.current.style.opacity = "1";
  };
  const onGlassLeave = () => {
    if (sheenRef.current) sheenRef.current.style.opacity = "0";
  };

  const innerContent = (
    <div ref={shellRef} className="relative flex h-full w-full flex-col">
      {/* 液体玻璃曲面顶部高光 + 底部漫反射 + 指针随动微光 */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[42%]"
        style={{ background: "var(--glass-specular)" }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[24%]"
        style={{ background: "var(--glass-bounce)" }}
      />
      <div
        ref={sheenRef}
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300"
        style={{
          background: "radial-gradient(220px circle at var(--mx, 50%) var(--my, 20%), var(--glass-pointer) 0%, transparent 72%)",
        }}
      />

      {/* 单个纯 GPU 合成层悬浮选中胶囊（120fps 零卡顿，Expo-Out 快中慢尾） */}
      <span ref={pillRef} aria-hidden className="sb-nav-indicator" />

      {/* 顶栏拖动区：macOS 留给原生红绿灯，Windows 显示极简品牌名避免左上角空洞 */}
      {winMode ? (
        <div data-tauri-drag-region className="relative z-[2] flex h-[46px] shrink-0 items-center gap-2 px-4">
          <span
            data-tauri-drag-region
            className="h-[7px] w-[7px] rounded-full"
            style={{ background: "var(--accent)", opacity: 0.9 }}
          />
          <span
            data-tauri-drag-region
            className="text-[13px] font-semibold tracking-[-0.01em] text-text"
            style={{ opacity: 0.85 }}
          >
            Any
          </span>
        </div>
      ) : (
        <div data-tauri-drag-region className="relative z-[2] h-[50px] shrink-0" />
      )}

      <div className="relative z-[2] px-[12px]">
        <label className="sb-glass-search flex h-[30px] items-center gap-[7px] rounded-full px-[10px]">
          <Search size={13} className="shrink-0 text-text-3" />
          <input
            placeholder="搜索"
            value={q}
            spellCheck={false}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                const id = firstHit?.id ?? (settingsHit ? "settings" : null);
                if (id) {
                  selectPage(id);
                  setQ("");
                  (e.target as HTMLInputElement).blur();
                }
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-body text-text outline-none"
          />
          {q && (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => setQ("")}
              className="flex h-[16px] w-[16px] shrink-0 items-center justify-center rounded-full text-text-3 hover:text-text"
            >
              <X size={11} />
            </button>
          )}
        </label>
      </div>

      <nav ref={navRef} className="relative z-[2] mt-[12px] flex-1 overflow-y-auto px-[12px]">
        {home && hit(home.id, home.title) && (
          <NavRow
            id={home.id}
            label={home.title}
            icon={iconByName(home.icon)}
            highlighted={current === home.id}
            btnRef={registerRow(home.id)}
            onSelect={selectPage}
          />
        )}
        {groupOrder.map((g) => {
          const items = modules.filter((m) => m.group === g && m.id !== HOME_ID && hit(m.id, m.title));
          if (items.length === 0) return null;
          return (
            <div key={g} className="mt-[16px]">
              <div className="mb-[4px] px-[10px] text-caption text-text-3">{groupTitles[g]}</div>
              <div className="flex flex-col gap-[2px]">
                {items.map((m) => (
                  <NavRow
                    key={m.id}
                    id={m.id}
                    label={m.title}
                    icon={iconByName(m.icon)}
                    highlighted={current === m.id}
                    status={statuses[m.id]?.status}
                    badgeCount={m.id === "lan" ? lanInd.pendingPairs : undefined}
                    dotColor={m.id === "lan" && lanInd.pendingPairs === 0 && lanInd.onlineTrusted > 0 ? "var(--ok)" : undefined}
                    btnRef={registerRow(m.id)}
                    onSelect={selectPage}
                  />
                ))}
              </div>
            </div>
          );
        })}
        {query && !firstHit && !settingsHit && <div className="mt-[16px] px-[10px] text-body text-text-3">没有匹配的页面</div>}
      </nav>

      <div className={`relative z-[2] shrink-0 px-[12px] pb-[12px] pt-[8px] transition-opacity duration-fast ${settingsHit ? "" : "pointer-events-none opacity-30"}`}>
        <AnimatePresence initial={false}>
          {showReadyCard && (
            <motion.div
              key="upd-ready"
              initial={{ opacity: 0, height: 0, y: 6 }}
              animate={{ opacity: 1, height: "auto", y: 0 }}
              exit={{ opacity: 0, height: 0, y: 6 }}
              transition={{ duration: 0.22, ease: [0.2, 0, 0, 1] }}
              style={{ overflow: "hidden" }}
            >
              <div className="sb-upd-card">
                <div className="sb-upd-head">
                  <button
                    type="button"
                    className="sb-upd-info"
                    onClick={() => navigateToSettings("general")}
                    title="前往设置查看更新详情"
                  >
                    <div className="sb-upd-title">
                      <span className="sb-upd-pulse" />
                      <span>
                        v{updateState.kind === "ready" ? updateState.update.version : updateState.version} 已就绪
                      </span>
                    </div>
                    <div className="sb-upd-sub">
                      {updateRestarting ? "正在应用更新并重启…" : "新版本已自动下好"}
                    </div>
                  </button>
                  {updateState.kind === "ready" && (
                    <button
                      type="button"
                      className="sb-upd-close"
                      title="稍后提醒"
                      aria-label="稍后提醒"
                      onClick={() => dismissUpdateBanner(updateState.update.version)}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  disabled={updateRestarting}
                  className="sb-upd-btn"
                  onClick={() => void restartToUpdate()}
                >
                  <RotateCw size={12} className={updateRestarting ? "lan-spin" : ""} />
                  <span>{updateRestarting ? "正在重启更新…" : "重启更新"}</span>
                </button>
              </div>
            </motion.div>
          )}

          {showDownloadingCard && updateState.kind === "downloading" && (
            <motion.div
              key="upd-dl"
              initial={{ opacity: 0, height: 0, y: 6 }}
              animate={{ opacity: 1, height: "auto", y: 0 }}
              exit={{ opacity: 0, height: 0, y: 6 }}
              transition={{ duration: 0.2, ease: [0.2, 0, 0, 1] }}
              style={{ overflow: "hidden" }}
            >
              <button
                type="button"
                className="sb-upd-dl"
                onClick={() => navigateToSettings("general")}
                title="点击查看更新进度"
              >
                <div className="sb-upd-dl-row">
                  <span className="sb-upd-dl-label">
                    <Download size={11} className="shrink-0 text-accent" />
                    <span className="truncate">自动更新 v{updateState.version}</span>
                  </span>
                  <span className="sb-upd-dl-pct">
                    {updateState.percent != null ? `${updateState.percent}%` : "下载中"}
                  </span>
                </div>
                <div className="sb-upd-bar">
                  <div
                    className="sb-upd-bar-fill"
                    style={{
                      width: updateState.percent != null ? `${Math.max(6, updateState.percent)}%` : "38%",
                      animation: updateState.percent == null ? "xc-sweep 1.2s ease-in-out infinite" : undefined,
                    }}
                  />
                </div>
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        <NavRow
          id="settings"
          label="设置"
          icon={Settings}
          highlighted={current === "settings"}
          dotColor={settingsDotColor}
          btnRef={registerRow("settings")}
          onSelect={selectPage}
        />
      </div>
    </div>
  );

  // Windows WebView2 下避开 filter:drop-shadow + SVG clip-path 叠层，保持锐利字体与同款悬浮液体玻璃外观
  if (winMode) {
    return (
      <aside className="fixed bottom-2 left-2 top-2 z-30 w-[220px]">
        <div
          onPointerMove={onGlassMove}
          onPointerLeave={onGlassLeave}
          className="relative flex h-full w-full flex-col overflow-hidden rounded-[18px]"
          style={{
            background: "var(--win-sidebar-bg)",
            boxShadow:
              "0 10px 28px var(--glass-shadow), 0 2px 6px var(--glass-shadow-near), inset 0 1px 0 var(--glass-rim-top), inset 0 0 0 0.5px var(--glass-edge)",
          }}
        >
          {innerContent}
        </div>
      </aside>
    );
  }

  return (
    <aside
      className="fixed bottom-2 left-2 top-2 z-30 w-[220px]"
      style={{
        filter: "drop-shadow(0 10px 28px var(--glass-shadow)) drop-shadow(0 2px 6px var(--glass-shadow-near))",
      }}
    >
      <Squircle
        radius={18}
        rim
        onPointerMove={onGlassMove}
        onPointerLeave={onGlassLeave}
        className="flex h-full w-full flex-col"
        style={{
          background: "var(--glass-tint)",
          backdropFilter: "blur(32px) saturate(190%)",
          WebkitBackdropFilter: "blur(32px) saturate(190%)",
        }}
      >
        {innerContent}
      </Squircle>
    </aside>
  );
}
