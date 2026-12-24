interface SparklineProps {
  values: (number | null)[];
  width?: number;
  height?: number;
  className?: string;
}

/** 纯 SVG 迷你折线。null 处断开。颜色继承 currentColor。 */
export default function Sparkline({ values, width = 96, height = 32, className = "text-accent" }: SparklineProps) {
  const nums = values.filter((v): v is number => v != null);
  if (nums.length < 2) {
    return <svg width={width} height={height} className={className} aria-hidden />;
  }
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const pad = 2;
  const step = (width - pad * 2) / Math.max(values.length - 1, 1);
  let d = "";
  let pen = false;
  values.forEach((v, i) => {
    if (v == null) {
      pen = false;
      return;
    }
    const x = pad + i * step;
    const y = pad + (height - pad * 2) * (1 - (v - min) / span);
    d += `${pen ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)} `;
    pen = true;
  });
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className={className} aria-hidden>
      <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
