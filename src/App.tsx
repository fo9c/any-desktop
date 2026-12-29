import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { setPendingLink } from "./lib/pendingLink";
import { setPendingAsk } from "./lib/pendingAsk";
import { onNavigateRequest } from "./lib/navigate";
import Sidebar, { type PageId } from "./core/Sidebar";
import SettingsPage from "./core/SettingsPage";
import ModulePage from "./core/ModulePage";
import WindowControls from "./core/WindowControls";
import { startSilentUpdateCheck } from "./core/updaterStore";
import { HOME_ID, builtinModules, useModules } from "./core/registry";
import { modulesApi } from "./services";
import { HeaderCollapseProvider } from "./lib/headerCollapse";
import { PageContext } from "./lib/pageActive";
import { ScrollContainerProvider, useScrollContainerRef } from "./lib/scrollContainer";
import { OverlayScrollbar, CollapsingHeader } from "./ui";
import LayoutGuides from "./ui/LayoutGuides";

// 滚动条相对窗口顶/底的留白
const SCROLLBAR_TOP = 60;
const SCROLLBAR_BOTTOM = 20;
// 常驻页面上限（LRU）
const MAX_MOUNTED = 6;

/** 单个常驻页面：自己的滚动容器；当前页把容器登记为共享滚动容器。 */
function PageSlot({
  pageId,
  active,
  children,
}: {
  pageId: string;
  active: boolean;
  children: React.ReactNode;
}) {
  const setScrollEl = useScrollContainerRef();
  const elRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (active) setScrollEl(elRef.current);
  }, [active, setScrollEl]);

  const inertProps = active ? {} : ({ inert: "" } as Record<string, string>);

  return (
    // 像系统设置那样瞬切：新旧页面在同一帧交换，不淡入淡出，不出现空白帧（用户 2026-11-16 定）
    <div
      ref={elRef}
      className="content-scroll absolute inset-0 overflow-y-auto overflow-x-hidden"
      // 只许纵向滚动：overflow-x hidden 挡住触控板横滑；万一被 scrollIntoView 等带偏也立刻归位
      onScroll={(e) => {
        if (e.currentTarget.scrollLeft !== 0) e.currentTarget.scrollLeft = 0;
      }}
      style={active ? undefined : { visibility: "hidden", pointerEvents: "none" }}
      aria-hidden={active ? undefined : true}
      {...inertProps}
    >
      <PageContext.Provider value={{ pageId, active }}>
        <div className="relative min-h-full">
          {children}
          {active && <LayoutGuides />}
        </div>
      </PageContext.Provider>
    </div>
  );
}

function AppInner() {
  const [page, setPage] = useState<PageId>(HOME_ID);
  const modules = useModules();

  // 把内置模块交给 Rust 注册表（调度器、托盘也从那里读），并启动后台静默更新检查
  useEffect(() => {
    modulesApi.syncBuiltins(builtinModules);
    startSilentUpdateCheck();
  }, []);

  // 托盘小窗口可要求主窗口跳转到某页
  useEffect(() => {
    const p = listen<PageId>("navigate", (e) => setPage(e.payload));
    // 菜单栏小窗口「粘贴作品链接」：暂存链接，跳到采集工具（页面挂载后取走解析）
    const q = listen<string>("collector-paste", (e) => {
      setPendingLink(e.payload);
      setPage("collector");
    });
    // 菜单栏小窗口输入框回车：交给智能体发送
    const a = listen<string>("ask-send", (e) => {
      setPendingAsk(e.payload);
      setPage(HOME_ID);
    });
    const offLocal = onNavigateRequest((id) => setPage(id));
    return () => {
      p.then((f) => f());
      q.then((f) => f());
      a.then((f) => f());
      offLocal();
    };
  }, []);

  const current = modules.find((m) => m.id === page);
  const effective: PageId = current || page === "settings" ? page : HOME_ID;

  // 访问过的页面常驻：按首次访问顺序挂载（保持 DOM 顺序稳定，避免重排丢滚动位置），超出上限卸载最久未访问的
  const [mounted, setMounted] = useState<PageId[]>([HOME_ID]);
  const lastUsed = useRef<Record<string, number>>({ [HOME_ID]: 0 });
  const tick = useRef(0);

  useLayoutEffect(() => {
    lastUsed.current[effective] = ++tick.current;
    setMounted((prev) => {
      let next = prev.includes(effective) ? prev : [...prev, effective];
      while (next.length > MAX_MOUNTED) {
        const victim = next
          .filter((id) => id !== effective)
          .reduce((a, b) => ((lastUsed.current[a] ?? 0) <= (lastUsed.current[b] ?? 0) ? a : b));
        next = next.filter((id) => id !== victim);
        delete lastUsed.current[victim];
      }
      return next === prev ? prev : next;
    });
  }, [effective]);

  const ids = mounted.includes(effective) ? mounted : [...mounted, effective];

  function renderPage(id: PageId) {
    if (id === "settings") return <SettingsPage />;
    const m = modules.find((x) => x.id === id);
    return m ? <ModulePage key={m.id} module={m} /> : null;
  }

  return (
    <HeaderCollapseProvider pageId={effective}>
      {/* 全窗统一无缝底板：彻底消除左侧灰底与右侧白底之间的生硬割裂，让液体玻璃侧栏真正悬浮在同一片干净画布上 */}
      <div className="pointer-events-none fixed inset-0 bg-bg" />
      {/* 窗口最上面 52px 的整条拖动区 */}
      <div data-tauri-drag-region className="fixed inset-x-0 top-0 h-[52px]" />
      {/* 内容区：坐落于统一无缝画布之上，不创建多余层叠上下文 */}
      <main className="fixed bottom-0 left-[236px] right-0 top-0">
        {ids.map((id) => (
          <PageSlot key={id} pageId={id} active={id === effective}>
            {renderPage(id)}
          </PageSlot>
        ))}
        <CollapsingHeader />
      </main>
      <Sidebar current={effective} onSelect={setPage} />
      <OverlayScrollbar top={SCROLLBAR_TOP} bottom={SCROLLBAR_BOTTOM} />
      <WindowControls />
    </HeaderCollapseProvider>
  );
}

export default function App() {
  return (
    <ScrollContainerProvider>
      <AppInner />
    </ScrollContainerProvider>
  );
}
