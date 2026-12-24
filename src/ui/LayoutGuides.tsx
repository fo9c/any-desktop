// 只在开发版、且用 VITE_LAYOUT_GUIDES=1 启动时显示；正式版永远不渲染。没有快捷键。
const ENV = (import.meta as unknown as { env?: { DEV?: boolean; VITE_LAYOUT_GUIDES?: string } }).env;
const SHOW = ENV?.DEV === true && ENV?.VITE_LAYOUT_GUIDES === "1";

const RED = "rgba(255,59,48,0.35)";
const BLUE = "rgba(10,132,255,0.35)";
const GREEN = "rgba(52,199,89,0.35)";
const RIGHT = "min(100% - var(--page-gutter), var(--page-gutter) + var(--page-max))";
const GUIDES = [
  { key: "l0", left: "var(--page-gutter)", color: RED },
  { key: "l1", left: "calc(var(--page-gutter) + var(--inset))", color: BLUE },
  { key: "l2", left: "calc(var(--page-gutter) + var(--list-text))", color: GREEN },
  { key: "r2", left: `calc(${RIGHT} - var(--list-text))`, color: GREEN },
  { key: "r1", left: `calc(${RIGHT} - var(--inset))`, color: BLUE },
  { key: "r0", left: RIGHT, color: RED },
];

/**
 * 开发版参考线（DESIGN.md §9）：VITE_LAYOUT_GUIDES=1 pnpm tauri dev 启动时显示。
 * 挂在内容区内，position: absolute 随页面滚动；整层 pointer-events: none。
 */
export default function LayoutGuides() {
  if (!SHOW) return null;

  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 z-50">
      {/* 4px 网格横线 */}
      <div
        className="absolute inset-0"
        style={{
          backgroundImage: "linear-gradient(to bottom, rgba(255,59,48,0.06) 1px, transparent 1px)",
          backgroundSize: "100% 4px",
        }}
      />
      {/* 竖线：L0 红、L1 蓝、L2 绿（透明度 0.35）；右侧镜像，右边界 = min(内容区右边 − gutter, gutter + page-max) */}
      {GUIDES.map((g) => (
        <div
          key={g.key}
          className="absolute bottom-0 top-0 w-px"
          style={{ left: g.left, backgroundColor: g.color }}
        />
      ))}
      {/* 顶栏下沿（52px）：实线 */}
      <div className="absolute inset-x-0 h-px bg-[rgba(255,59,48,0.6)]" style={{ top: "var(--page-header)" }} />
    </div>
  );
}
