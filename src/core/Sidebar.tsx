import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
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
  onSelect,
}: {
  id: PageId;
  label: string;
  icon: LucideIcon;
  highlighted: boolean;
  status?: Status;
  badgeCount?: number;
  dotColor?: string;
  onSelect: (id: PageId) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(id)}
      className={`relative flex h-[32px] w-full items-center gap-2 rounded-control px-2 text-left text-body transition-colors duration-fast ease-standard ${
        highlighted ? "bg-fill-selected text-accent" : "text-text hover:bg-[color-mix(in_srgb,var(--fill-selected)_60%,transparent)]"
      }`}
    >
      <Icon size={16} className={`shrink-0 ${highlighted ? "text-accent" : "text-text-2"}`} />
      <span className={`min-w-0 flex-1 truncate ${highlighted ? "font-medium" : ""}`}>{label}</span>
      {badgeCount && badgeCount > 0 ? (
        <span
          className="inline-flex h-[16px] min-w-[16px] shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-white tabular-nums"
          style={{ background: "var(--accent)" }}
        >
          {badgeCount}
        </span>
      ) : dotColor ? (
        <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: dotColor }} />
      ) : status && status !== "ok" ? (
        <span>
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

  const innerContent = (
    <>
      {/* 顶部高光 */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-[45%]"
        style={{ background: "linear-gradient(180deg, var(--glass-specular) 0%, transparent 100%)" }}
      />
      {/* 顶栏拖动区：macOS 留给原生红绿灯，Windows 显示极简品牌名避免左上角空洞 */}
      {winMode ? (
        <div data-tauri-drag-region className="flex h-[46px] shrink-0 items-center gap-2 px-4">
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
        <div data-tauri-drag-region className="h-[52px] shrink-0" />
      )}

      <div className="px-3">
        <label className="flex h-[28px] items-center gap-1 rounded-full bg-fill-search px-2">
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
        </label>
      </div>

      <nav className="mt-3 flex-1 overflow-y-auto px-2">
        {home && hit(home.id, home.title) && (
          <NavRow
            id={home.id}
            label={home.title}
            icon={iconByName(home.icon)}
            highlighted={current === home.id}
            onSelect={selectPage}
          />
        )}
        {groupOrder.map((g) => {
          const items = modules.filter((m) => m.group === g && m.id !== HOME_ID && hit(m.id, m.title));
          if (items.length === 0) return null;
          return (
            <div key={g} className="mt-4">
              <div className="mb-1 px-2 text-caption text-text-3">{groupTitles[g]}</div>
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
                  onSelect={selectPage}
                />
              ))}
            </div>
          );
        })}
        {query && !firstHit && !settingsHit && <div className="mt-4 px-2 text-body text-text-3">没有匹配的页面</div>}
      </nav>

      <div className={`shrink-0 px-2 pb-3 pt-2 transition-opacity duration-fast ${settingsHit ? "" : "pointer-events-none opacity-30"}`}>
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
          onSelect={selectPage}
        />
      </div>
    </>
  );

  // Windows WebView2 下避开 filter:drop-shadow + SVG clip-path 叠层，消除字形重影与高频点击卡死
  if (winMode) {
    return (
      <aside className="fixed bottom-2 left-2 top-2 w-[220px]">
        <div
          className="relative flex h-full w-full flex-col overflow-hidden rounded-[16px]"
          style={{
            background: "var(--win-sidebar-bg)",
            boxShadow: "0 6px 20px var(--glass-shadow), 0 1px 2px var(--glass-shadow-near), inset 0 0 0 1px var(--line)",
          }}
        >
          {innerContent}
        </div>
      </aside>
    );
  }

  return (
    <div
      className="fixed bottom-2 left-2 top-2 w-[220px]"
      style={{
        filter: "drop-shadow(0 8px 24px var(--glass-shadow)) drop-shadow(0 1px 2px var(--glass-shadow-near))",
      }}
    >
      <Squircle
        radius={16}
        rim
        className="flex h-full w-full flex-col"
        style={{
          background: "var(--glass-tint)",
          backdropFilter: "blur(24px) saturate(180%)",
          WebkitBackdropFilter: "blur(24px) saturate(180%)",
        }}
      >
        {innerContent}
      </Squircle>
    </div>
  );
}
