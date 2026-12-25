import { SiteLogo } from "./Logos";

/** 延迟分级：绿（顺畅）→ 琥珀（偏慢）→ 红（慢/卡顿）。国内站直连阈值更严格。 */
const GRADES = { overseas: [200, 500], domestic: [80, 200] };
export function latencyColor(ms: number | null | undefined, domestic: boolean): string {
  if (ms == null) return "var(--text)";
  const [okMax, warnMax] = domestic ? GRADES.domestic : GRADES.overseas;
  return ms <= okMax ? "var(--ok)" : ms <= warnMax ? "var(--warn)" : "var(--fail)";
}
import { useMemo, useRef, useState } from "react";
import { Squircle } from "../../ui";
import { hhmm, type SiteInfo, type SitePoint } from "./types";

/** 悬停弹层宽度 / 估计高度（用于判断是否向上弹） */
const POP_W = 260;
const POP_H = 200;
/** 曲线区域 */
const CURVE_W = POP_W - 24;
const CURVE_H = 64;
const HOUR = 3_600_000;
/** 两点间隔超过这个值就断开曲线 */
const GAP = 5 * 60_000;

function fmtMs(v: number | null | undefined): string {
  return v == null ? "—" : String(Math.round(v));
}

/** 单调三次插值（Fritsch–Carlson）：平滑且不会超出数据范围，转成三次贝塞尔路径。 */
function smoothPath(pts: [number, number][]): string {
  const n = pts.length;
  if (n === 0) return "";
  if (n === 1) return `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  const dx: number[] = [];
  const s: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1][0] - pts[i][0]);
    s.push(dx[i] === 0 ? 0 : (pts[i + 1][1] - pts[i][1]) / dx[i]);
  }
  const m: number[] = new Array(n);
  m[0] = s[0];
  m[n - 1] = s[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = s[i - 1] * s[i] <= 0 ? 0 : (s[i - 1] + s[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (s[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / s[i];
    const b = m[i + 1] / s[i];
    const h = a * a + b * b;
    if (h > 9) {
      const t = 3 / Math.sqrt(h);
      m[i] = t * a * s[i];
      m[i + 1] = t * b * s[i];
    }
  }
  let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[i + 1];
    const k = dx[i] / 3;
    d += `C${(x0 + k).toFixed(1)} ${(y0 + m[i] * k).toFixed(1)} ${(x1 - k).toFixed(1)} ${(y1 - m[i + 1] * k).toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  }
  return d;
}

/** 近 1 小时曲线：线宽 1.6、圆端，下方 10% 面积；失败点在底边画小红点。 */
function Curve({ series, lo, hi }: { series: SitePoint[]; lo: number; hi: number }) {
  const g = useMemo(() => {
    const ok = series.filter((p) => p.value != null) as { ts: number; value: number }[];
    const end = Math.max(series[series.length - 1]?.ts ?? 0, 0);
    const t0 = end - HOUR;
    const padY = 6;
    const range = Math.max(hi - lo, 1);
    const x = (ts: number) => ((ts - t0) / HOUR) * CURVE_W;
    const y = (v: number) => padY + (1 - (v - lo) / range) * (CURVE_H - padY * 2);
    // 按时间间隔切成若干段
    const runs: [number, number][][] = [];
    let cur: [number, number][] = [];
    let prev = 0;
    for (const p of ok) {
      if (cur.length && p.ts - prev > GAP) {
        runs.push(cur);
        cur = [];
      }
      cur.push([x(p.ts), y(p.value)]);
      prev = p.ts;
    }
    if (cur.length) runs.push(cur);
    const lines = runs.map((r) => smoothPath(r));
    const areas = runs.filter((r) => r.length > 1).map((r) => `${smoothPath(r)}L${r[r.length - 1][0].toFixed(1)} ${CURVE_H}L${r[0][0].toFixed(1)} ${CURVE_H}Z`);
    const dots = runs.filter((r) => r.length === 1).map((r) => r[0]);
    const fails = series.filter((p) => p.value == null).map((p) => x(p.ts));
    return { lines, areas, dots, fails };
  }, [series, lo, hi]);

  return (
    <svg width={CURVE_W} height={CURVE_H} className="block overflow-visible">
      {g.areas.map((d, i) => (
        <path key={i} d={d} fill="var(--accent)" opacity={0.1} />
      ))}
      {g.lines.map((d, i) => (
        <path key={i} d={d} fill="none" stroke="var(--accent)" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
      ))}
      {g.dots.map((p, i) => (
        <circle key={i} cx={p[0]} cy={p[1]} r={1.6} fill="var(--accent)" />
      ))}
      {g.fails.map((x, i) => (
        <circle key={i} cx={x} cy={CURVE_H - 2} r={2} fill="var(--fail)" />
      ))}
    </svg>
  );
}

function Stat({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="flex flex-1 flex-col">
      <span className="text-caption text-text-3">{label}</span>
      <span className="text-body tabular-nums text-text">
        {fmtMs(value)}
        <span className="ml-[2px] text-text-3">ms</span>
      </span>
    </div>
  );
}

function Pop({ s }: { s: SiteInfo }) {
  const l = s.last;
  const okPts = s.series_1h.filter((p) => p.value != null).length;
  const entry = !l ? "—" : l.entry === "direct" ? "直连" : l.entry === "none" || !l.entry ? "无代理" : l.entry;
  const detail = !l
    ? "还没有数据"
    : l.ok
      ? `上次 ${hhmm(l.ts)} · 建连+TLS ${fmtMs(l.tls)} ms · 首字节 ${fmtMs(l.ttfb)} ms · 节点 ${entry}`
      : `上次 ${hhmm(l.ts)} · ${l.err ?? "失败"}`;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between text-body">
        <span className="text-text-2">近 1 小时</span>
        <span style={{ color: s.fails_1h ? "var(--fail)" : "var(--text-3)" }}>{s.fails_1h ? `失败 ${s.fails_1h} 次` : "无失败"}</span>
      </div>
      {okPts >= 2 ? (
        <Curve series={s.series_1h} lo={s.min_1h ?? 0} hi={s.max_1h ?? 1} />
      ) : (
        <div className="flex items-center justify-center text-body text-text-3" style={{ height: CURVE_H }}>
          数据还不够
        </div>
      )}
      <div className="flex">
        <Stat label="最低" value={s.min_1h} />
        <Stat label="中位" value={s.median_1h} />
        <Stat label="最高" value={s.max_1h} />
      </div>
      <div className="text-caption text-text-3" style={{ fontWeight: 400 }}>
        {detail}
      </div>
    </div>
  );
}

function Card({ s, pending, gridRef }: { s: SiteInfo; pending: boolean; gridRef: React.RefObject<HTMLDivElement | null> }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState(false);
  const [place, setPlace] = useState({ right: false, up: false });

  const enter = () => {
    const el = wrap.current;
    const grid = gridRef.current;
    if (el && grid) {
      const r = el.getBoundingClientRect();
      const gr = grid.getBoundingClientRect();
      const below = window.innerHeight - r.bottom;
      setPlace({ right: r.left + POP_W > gr.right, up: below < POP_H && r.top > below });
    }
    setHover(true);
  };

  const l = s.last;
  const failed = !!l && !l.ok;
  const numColor = pending ? "var(--text-3)" : failed ? "var(--fail)" : l ? latencyColor(l.total, s.domestic) : "var(--text)";
  const dot = pending || !l ? "var(--text-3)" : failed ? "var(--fail)" : latencyColor(l.total, s.domestic);
  const trans = "color 300ms var(--ease), background-color 300ms var(--ease)";

  return (
    <div ref={wrap} className="relative" onMouseEnter={enter} onMouseLeave={() => setHover(false)}>
      <Squircle radius={14} className="bg-bg-sub p-inset">
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-2 text-body text-text">
            <SiteLogo id={s.id} />
            <span className="truncate">
              {s.name}
              {s.domestic && <span className="ml-1 text-text-3">国内</span>}
            </span>
          </span>
          <span className="inline-block h-[8px] w-[8px] shrink-0 rounded-full" style={{ background: dot, transition: trans }} />
        </div>
        <div className="mt-2 flex items-baseline gap-1" style={{ color: numColor, transition: trans }}>
          {!l ? (
            <span className="text-[24px] font-semibold leading-[28px]">—</span>
          ) : failed ? (
            <span className="text-[24px] font-semibold leading-[28px]">失败</span>
          ) : (
            <>
              <span className="text-[24px] font-semibold leading-[28px] tabular-nums">{fmtMs(l.total)}</span>
              <span className="text-body">ms</span>
            </>
          )}
        </div>
      </Squircle>
      {/* 弹层放在 Squircle 外面，避免被圆角裁切；常驻挂载，只做淡入淡出 */}
      <div
        className="pointer-events-none absolute z-20 rounded-card bg-bg p-3 shadow-[0_4px_16px_var(--glass-shadow)]"
        style={{
          width: POP_W,
          ...(place.right ? { right: 0 } : { left: 0 }),
          ...(place.up ? { bottom: "calc(100% + 8px)" } : { top: "calc(100% + 8px)" }),
          opacity: hover ? 1 : 0,
          transition: "opacity 150ms var(--ease)",
        }}
      >
        <Pop s={s} />
      </div>
    </div>
  );
}

/** 「常用网站」：卡片网格，悬停出近 1 小时曲线。pending 内的站数字置灰，等逐站结果回来再恢复。 */
export default function SiteCards({ sites, pending }: { sites: SiteInfo[]; pending: Set<string> }) {
  const grid = useRef<HTMLDivElement>(null);
  return (
    <div ref={grid} className="grid gap-grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(168px, 1fr))" }}>
      {sites.map((s) => (
        <Card key={s.id} s={s} pending={pending.has(s.id)} gridRef={grid} />
      ))}
    </div>
  );
}
