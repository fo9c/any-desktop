import { useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { Search, Settings, type LucideIcon } from "lucide-react";
import { motionTokens } from "../lib/motion";
import { isWindows } from "../lib/platform";
import { iconByName } from "../ui/Icon";
import { StatusDot, Squircle } from "../ui";
import { useAllStatuses } from "../services";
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
  onSelect,
  registerRef,
  onPressStart,
}: {
  id: PageId;
  label: string;
  icon: LucideIcon;
  highlighted: boolean;
  status?: Status;
  onSelect: (id: PageId) => void;
  registerRef: (id: PageId, el: HTMLButtonElement | null) => void;
  onPressStart: (id: PageId, el: HTMLButtonElement) => void;
}) {
  return (
    <button
      type="button"
      ref={(el) => registerRef(id, el)}
      onPointerDown={(e) => onPressStart(id, e.currentTarget)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onSelect(id);
      }}
      className="relative flex h-[32px] w-full items-center gap-2 rounded-control px-2 text-left text-body text-text transition-colors duration-fast ease-standard"
    >
      {highlighted && (
        <motion.span
          layoutId="nav-selected"
          className="absolute inset-0 rounded-control bg-fill-selected"
          transition={motionTokens.fast}
        />
      )}
      <Icon size={16} className={`relative shrink-0 ${highlighted ? "text-accent" : "text-text-2"}`} />
      {/* 选中不换字重：换字重会让字形宽度和基线差零点几像素，选中时文字会跳一下；用极细描边加粗，不影响排版 */}
      <span
        className={`relative min-w-0 flex-1 truncate ${highlighted ? "text-accent" : ""}`}
        style={{ WebkitTextStroke: highlighted ? "0.35px currentColor" : "0px transparent" }}
      >
        {label}
      </span>
      {status && status !== "ok" && (
        <span className="relative">
          <StatusDot status={status} />
        </span>
      )}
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
  image: "图片 抠图 去背景 透明 gif 识字 识别 文字 ocr 截图 提取 格式 压缩 转换 尺寸 heic webp png jpg exif tupiangongju tupian tp tpgj koutu kt shizi wzsb zhuanhuan",
  fx: "汇率 货币 美元 外币 换算 exchange huilvjisuan huilv hl hljs",
  lan: "互联 互传 局域网 跨端 传文件 传图 剪贴板 localsend airdrop ip hulian huchuan hl hc",
  license: "激活码 授权 签名 license shouquanqianfa sq sqqf",
  netwatch: "网络 测速 延迟 代理 ip wangluo wl",
  settings: "设置 偏好 数据 卸载 setting shezhi sz",
};

export default function Sidebar({ current, onSelect }: SidebarProps) {
  const modules = useModules();
  const home = modules.find((m) => m.id === HOME_ID);
  const statuses = useAllStatuses();

  const [pressId, setPressId] = useState<PageId | null>(null);
  const [overPressed, setOverPressed] = useState(false);
  const pressElRef = useRef<HTMLButtonElement | null>(null);
  const pressIdRef = useRef<PageId | null>(null);
  const rowElsRef = useRef<Map<PageId, HTMLButtonElement>>(new Map());

  function registerRef(id: PageId, el: HTMLButtonElement | null) {
    if (el) rowElsRef.current.set(id, el);
    else rowElsRef.current.delete(id);
  }

  function handlePressStart(id: PageId, el: HTMLButtonElement) {
    pressElRef.current = el;
    pressIdRef.current = id;
    setPressId(id);
    setOverPressed(true);
  }

  useEffect(() => {
    if (pressId == null) return;
    function isInside(x: number, y: number) {
      const el = pressElRef.current;
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }
    function onMove(e: PointerEvent) {
      setOverPressed(isInside(e.clientX, e.clientY));
    }
    function onUp(e: PointerEvent) {
      if (isInside(e.clientX, e.clientY) && pressIdRef.current) {
        onSelect(pressIdRef.current);
      }
      setPressId(null);
      setOverPressed(false);
      pressElRef.current = null;
      pressIdRef.current = null;
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [pressId, onSelect]);

  const highlighted = pressId != null ? (overPressed ? pressId : current) : current;

  // 搜索：按页面名和别名筛选侧栏；回车打开第一项
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();
  const hit = (id: string, title: string) => !query || title.toLowerCase().includes(query) || (ALIASES[id] ?? "").includes(query);
  const firstHit = [home, ...groupOrder.flatMap((g) => modules.filter((m) => m.group === g && m.id !== HOME_ID))]
    .filter((m): m is NonNullable<typeof m> => !!m)
    .find((m) => hit(m.id, m.title));
  const settingsHit = hit("settings", "设置");

  const winMode = isWindows();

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
        background: winMode ? "var(--win-sidebar-bg)" : "var(--glass-tint)",
        backdropFilter: winMode ? undefined : "blur(24px) saturate(180%)",
        WebkitBackdropFilter: winMode ? undefined : "blur(24px) saturate(180%)",
      }}
    >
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
                  onSelect(id);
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
          highlighted={highlighted === home.id}
          onSelect={onSelect}
          registerRef={registerRef}
          onPressStart={handlePressStart}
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
                  highlighted={highlighted === m.id}
                  status={statuses[m.id]?.status}
                  onSelect={onSelect}
                  registerRef={registerRef}
                  onPressStart={handlePressStart}
                />
              ))}
            </div>
          );
        })}
        {query && !firstHit && !settingsHit && <div className="mt-4 px-2 text-body text-text-3">没有匹配的页面</div>}
      </nav>

      <div className={`shrink-0 px-2 pb-3 pt-2 transition-opacity duration-fast ${settingsHit ? "" : "pointer-events-none opacity-30"}`}>
        <NavRow
          id="settings"
          label="设置"
          icon={Settings}
          highlighted={highlighted === "settings"}
          onSelect={onSelect}
          registerRef={registerRef}
          onPressStart={handlePressStart}
        />
      </div>
    </Squircle>
    </div>
  );
}
