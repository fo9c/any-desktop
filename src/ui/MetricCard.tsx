import Sparkline from "./Sparkline";
import Squircle from "./Squircle";

interface MetricCardProps {
  label: string;
  value: string;
  unit?: string;
  description?: string;
  /** 可选迷你折线：绝对定位在卡片右下角，96×28，距右 20、距下 20；文字只占左侧 */
  sparkline?: (number | null)[];
  /** large：数值用大标题字号 28/34/700（用于设置页总大小等场景） */
  size?: "default" | "large";
}

/** 数值 + 单位 + 可选迷你折线。沿用 FeatureCard 的底色、圆角和内边距。 */
export default function MetricCard({ label, value, unit, description, sparkline, size = "default" }: MetricCardProps) {
  const hasSpark = !!sparkline && sparkline.length > 0;
  return (
    <Squircle radius={14} className="relative flex h-full min-h-[96px] items-center gap-4 bg-bg-sub p-inset">
      <div className={`min-w-0 flex-1 ${hasSpark ? "pr-[120px]" : ""}`}>
        <div className="text-caption text-text-2">{label}</div>
        <div className="mt-1 flex items-baseline gap-1">
          <span className={`tabular-nums text-text ${size === "large" ? "text-large-title" : "text-title"}`}>{value}</span>
          {unit && <span className="text-body text-text-2">{unit}</span>}
        </div>
        {description && <div className="mt-1 text-body text-text-2">{description}</div>}
      </div>
      {hasSpark && (
        <div className="pointer-events-none absolute text-accent" style={{ right: "var(--inset)", bottom: "var(--inset)" }}>
          <Sparkline values={sparkline!} width={96} height={28} />
        </div>
      )}
    </Squircle>
  );
}
