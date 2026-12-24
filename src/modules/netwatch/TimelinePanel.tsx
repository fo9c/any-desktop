import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Squircle } from "../../ui";
import { envColor, hhmm, type LineKey, type LineState, type Range, type Timeline } from "./types";

const LINES: { key: LineKey; label: string; color: string }[] = [
  { key: "entry", label: "本地直连", color: "var(--series-2)" },
  { key: "overseas", label: "海外站点", color: "var(--series-1)" },
  { key: "domestic", label: "国内站点", color: "var(--series-4)" },
];

const CHART_H = 220;
const AXIS_W = 44;
const LABEL_H = 22;
const BAR_H = 26; // 区间条高度（胶囊形）
const BAR_PAD = 14; // 时间映射的左右留白：选区在全选时正好内缩 BAR_INSET，两端把手完整露出
const BAR_R = 10; // 外框圆角（圆角矩形，不做半圆）
const BAR_INSET = 3; // 选区四周内缩，内圆角 = BAR_R - BAR_INSET（同心）
const HANDLE_W = 6;
const TIP_W = 208;
const NARROW = 640;

const STATE_COLOR: Record<LineState, string> = {
  0: "color-mix(in srgb, var(--text) 10%, transparent)",
  1: "var(--ok)",
  2: "var(--fail)",
  3: "var(--warn)",
};

interface Sel {
  t0: number;
  t1: number;
}

function niceMax(v: number): number {
  if (v <= 0) return 100;
  const step = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / step;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * step;
}

const p2 = (n: number) => String(n).padStart(2, "0");
const md = (ts: number) => {
  const d = new Date(ts);
  return `${p2(d.getMonth() + 1)}/${p2(d.getDate())}`;
};
const mdhm = (ts: number) => `${md(ts)} ${hhmm(ts)}`;

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(800);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.offsetWidth);
    const ob = new ResizeObserver((es) => setW(es[0].contentRect.width));
    ob.observe(el);
    return () => ob.disconnect();
  }, []);
  return [ref, w] as const;
}

/** 选中区间对应的桶下标范围 [i0, i1) */
function indexRange(tl: Timeline, sel: Sel) {
  const n = tl.lines.entry.length;
  const i0 = Math.max(0, Math.floor((sel.t0 - tl.start) / tl.step));
  const i1 = Math.min(n, Math.max(i0 + 1, Math.ceil((sel.t1 - tl.start) / tl.step)));
  return [i0, i1] as const;
}

// ---------- 折线图 ----------

/** 单调三次（Fritsch–Carlson）曲线；单点画成短横线，避免孤点看不见 */
function smoothPath(p: { x: number; y: number }[]): string {
  const n = p.length;
  if (n === 0) return "";
  if (n === 1) return `M${(p[0].x - 1.5).toFixed(1)} ${p[0].y.toFixed(1)}h3`;
  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(p[i + 1].x - p[i].x || 1e-6);
    m.push((p[i + 1].y - p[i].y) / dx[i]);
  }
  const t: number[] = [m[0]];
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]));
  t.push(m[n - 2]);
  let d = `M${p[0].x.toFixed(1)} ${p[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${(p[i].x + h).toFixed(1)} ${(p[i].y + t[i] * h).toFixed(1)} ${(p[i + 1].x - h).toFixed(1)} ${(p[i + 1].y - t[i + 1] * h).toFixed(1)} ${p[i + 1].x.toFixed(1)} ${p[i + 1].y.toFixed(1)}`;
  }
  return d;
}

const Chart = memo(function Chart({ tl, sel, w }: { tl: Timeline; sel: Sel; w: number }) {
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const plotW = Math.max(w - AXIS_W, 10);
  const span = sel.t1 - sel.t0;
  const x = (ts: number) => AXIS_W + ((ts - sel.t0) / span) * plotW;
  const [i0, i1] = indexRange(tl, sel);

  const model = useMemo(() => {
    // 纵轴上限按 97 分位定，偶发尖峰不把整张图压扁；超出的点贴顶画
    const vals: number[] = [];
    for (const l of LINES) for (let i = i0; i < i1; i++) {
      const v = tl.lines[l.key][i];
      if (v != null) vals.push(v);
    }
    vals.sort((a, b) => a - b);
    const mx = vals.length ? vals[vals.length - 1] : 0;
    const p97 = vals.length ? vals[Math.floor((vals.length - 1) * 0.97)] : 0;
    const max = niceMax(Math.min(mx * 1.05, p97 * 1.4));
    const y = (v: number) => CHART_H - (Math.min(v, max) / max) * CHART_H;
    // 1) 降采样：每 ~3px 一个点（按绝对桶序号分组，平移时分组不变、不闪）；组内取均值
    const g = Math.max(1, Math.ceil((i1 - i0) / (plotW / 3)));
    const paths = LINES.map((l) => {
      const arr = tl.lines[l.key];
      const pts: ({ x: number; y: number } | null)[] = [];
      for (let a = Math.floor(i0 / g) * g; a < i1; a += g) {
        let sum = 0;
        let n = 0;
        for (let i = Math.max(a, i0); i < Math.min(a + g, i1); i++) {
          const v = arr[i];
          if (v != null) {
            sum += v;
            n++;
          }
        }
        const mid = Math.min(Math.max(a + g / 2, i0), i1);
        pts.push(n ? { x: x(tl.start + mid * tl.step), y: y(sum / n) } : null);
      }
      // 2) 补短缺口：连续缺 ≤2 个点（偶发漏采）直接连上，长缺口（睡眠/关机）保持断开
      const segs: { x: number; y: number }[][] = [];
      let cur: { x: number; y: number }[] = [];
      let miss = 0;
      for (const p of pts) {
        if (!p) {
          miss++;
          continue;
        }
        if (cur.length && miss > 2) {
          segs.push(cur);
          cur = [];
        }
        cur.push(p);
        miss = 0;
      }
      if (cur.length) segs.push(cur);
      // 3) 单调三次插值成平滑曲线（不过冲、不改变峰值位置）
      return segs.map(smoothPath).join("");
    });
    return { max, y, paths };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tl, sel.t0, sel.t1, w]);

  const ticks = [0, 1, 2, 3, 4].map((k) => (model.max * (4 - k)) / 4);
  const xLabels = [0, 0.25, 0.5, 0.75, 1].map((f) => sel.t0 + f * span);
  const long = span > 24 * 3600_000;

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const ts = sel.t0 + ((mx - AXIS_W) / plotW) * span;
    const i = Math.floor((ts - tl.start) / tl.step);
    if (mx < AXIS_W || i < i0 || i >= i1) return setHover(null);
    setHover({ i, x: mx, y: e.clientY - r.top });
  };

  const hts = hover ? tl.start + hover.i * tl.step : 0;
  const hx = hover ? x(tl.start + (hover.i + 0.5) * tl.step) : 0;
  const hEnv = hover ? tl.envs.find((e) => hts + tl.step / 2 >= e.start && hts + tl.step / 2 <= e.end) : undefined;

  return (
    <div className="relative" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      <svg width={w} height={CHART_H + LABEL_H} className="block overflow-visible">
        <text x={AXIS_W - 8} y={-8} textAnchor="end" fontSize={11} fill="var(--text-3)">
          ms
        </text>
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={AXIS_W} x2={AXIS_W + plotW} y1={model.y(t)} y2={model.y(t)} stroke="var(--line)" strokeWidth={1} strokeDasharray="3 4" />
            <text x={AXIS_W - 8} y={model.y(t)} textAnchor="end" dominantBaseline={i === 4 ? "auto" : "middle"} fontSize={11} fill="var(--text-3)" className="tabular-nums">
              {Math.round(t)}
            </text>
          </g>
        ))}
        {LINES.map((l, k) => (
          <path key={l.key} d={model.paths[k]} fill="none" stroke={l.color} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {xLabels.map((t, i) => (
          <text key={i} x={x(t)} y={CHART_H + 16} textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"} fontSize={11} fill="var(--text-3)" className="tabular-nums">
            {long ? mdhm(t) : hhmm(t)}
          </text>
        ))}
        {hover && (
          <>
            <line x1={hx} x2={hx} y1={0} y2={CHART_H} stroke="var(--text-3)" strokeWidth={1} strokeDasharray="3 3" />
            {LINES.map((l) => {
              const v = tl.lines[l.key][hover.i];
              return v == null ? null : <circle key={l.key} cx={hx} cy={model.y(v)} r={3} fill={l.color} />;
            })}
          </>
        )}
      </svg>
      {hover && (
        <div
          className="pointer-events-none absolute z-10 rounded-card bg-bg p-3 text-body shadow-[0_4px_16px_var(--glass-shadow)]"
          style={{
            width: TIP_W,
            left: hover.x > w / 2 ? hover.x - TIP_W - 14 : hover.x + 14,
            top: Math.max(0, Math.min(hover.y - 16, CHART_H - 110)),
          }}
        >
          <div className="mb-1 truncate text-caption text-text-2">
            {mdhm(hts)}
            {hEnv ? ` · ${hEnv.name}` : ""}
          </div>
          {LINES.map((l) => {
            const v = tl.lines[l.key][hover.i];
            const st = tl.state[l.key][hover.i];
            return (
              <div key={l.key} className="flex items-center gap-2 py-[2px]">
                <span className="h-[3px] w-[10px] shrink-0 rounded-full" style={{ background: l.color }} />
                <span className="flex-1 text-text-2">{l.label}</span>
                <span className="tabular-nums text-text" style={{ color: st === 2 && v == null ? "var(--fail)" : st === 3 ? "var(--warn)" : undefined }}>
                  {st === 3 ? "本地网络中断" : v != null ? `${Math.round(v)} ms` : st === 2 ? "失败" : "无数据"}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});

// ---------- 区间刷选条 ----------

type Drag = { kind: "l" | "r" | "pan" | "new"; anchor: number; orig: Sel };

function RangeBar({ tl, sel, full, minSpan, w, onChange }: { tl: Timeline; sel: Sel; full: Sel; minSpan: number; w: number; onChange: (s: Sel) => void }) {
  const outerW = Math.max(w - AXIS_W, 10);
  const trackW = Math.max(outerW - BAR_PAD * 2, 10);
  const total = full.t1 - full.t0;
  const px = (ts: number) => BAR_PAD + ((ts - full.t0) / total) * trackW;
  const drag = useRef<Drag | null>(null);
  const raf = useRef(0);
  const pending = useRef<Sel | null>(null);
  const el = useRef<HTMLDivElement>(null);

  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  // 缩略折线（海外线，按整段归一化），只占条内中间部分
  const thumb = useMemo(() => {
    const arr = tl.lines.overseas;
    let mx = 0;
    for (const v of arr) mx = Math.max(mx, v ?? 0);
    mx = mx || 1;
    let d = "";
    let pen = false;
    arr.forEach((v, i) => {
      if (v == null) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${(BAR_PAD + ((i + 0.5) / arr.length) * trackW).toFixed(1)} ${(BAR_H - 6 - (v / mx) * (BAR_H - 12)).toFixed(1)}`;
      pen = true;
    });
    return d;
  }, [tl, trackW]);

  const tsAt = (e: React.PointerEvent) => {
    const r = el.current!.getBoundingClientRect();
    return full.t0 + ((e.clientX - r.left - BAR_PAD) / trackW) * total;
  };

  const push = (s: Sel) => {
    pending.current = s;
    if (!raf.current)
      raf.current = requestAnimationFrame(() => {
        raf.current = 0;
        if (pending.current) onChange(pending.current);
      });
  };

  const down = (e: React.PointerEvent) => {
    const r = el.current!.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const ts = tsAt(e);
    const l = px(sel.t0);
    const rr = px(sel.t1);
    let kind: Drag["kind"];
    if (Math.abs(mx - l) <= 8) kind = "l";
    else if (Math.abs(mx - rr) <= 8) kind = "r";
    else if (mx > l && mx < rr) kind = "pan";
    else kind = "new";
    drag.current = { kind, anchor: ts, orig: sel };
    el.current!.setPointerCapture(e.pointerId);
  };

  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const ts = Math.min(Math.max(tsAt(e), full.t0), full.t1);
    let { t0, t1 } = d.orig;
    if (d.kind === "l") t0 = Math.min(ts, t1 - minSpan);
    else if (d.kind === "r") t1 = Math.max(ts, t0 + minSpan);
    else if (d.kind === "pan") {
      const len = t1 - t0;
      t0 = Math.min(Math.max(t0 + (ts - d.anchor), full.t0), full.t1 - len);
      t1 = t0 + len;
    } else {
      const a = Math.min(Math.max(d.anchor, full.t0), full.t1);
      t0 = Math.min(a, ts);
      t1 = Math.max(a, ts);
      if (t1 - t0 < minSpan) {
        if (ts >= a) t1 = Math.min(t0 + minSpan, full.t1), (t0 = t1 - minSpan);
        else t0 = Math.max(t1 - minSpan, full.t0), (t1 = t0 + minSpan);
      }
    }
    push({ t0: Math.max(t0, full.t0), t1: Math.min(t1, full.t1) });
  };

  const up = () => {
    drag.current = null;
  };

  const l = px(sel.t0);
  const r = px(sel.t1);
  // 选区：内缩 2px 的胶囊；把手是选区内侧的竖向小胶囊
  const ext = BAR_PAD - BAR_INSET;
  const selX = l - ext;
  const selW = Math.max(r - l + ext * 2, (BAR_R - BAR_INSET) * 2 + HANDLE_W * 2);
  const handle = (xx: number) => <rect x={xx - HANDLE_W / 2} y={(BAR_H - 12) / 2} width={HANDLE_W} height={12} rx={HANDLE_W / 2} fill="var(--accent)" fillOpacity={0.9} />;

  return (
    <div style={{ marginLeft: AXIS_W }}>
      <div ref={el} className="relative touch-none select-none overflow-hidden bg-bg" style={{ height: BAR_H, width: outerW, borderRadius: BAR_R, cursor: "pointer" }} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <svg width={outerW} height={BAR_H} className="block">
          <path d={thumb} fill="none" stroke="var(--series-1)" strokeWidth={1} opacity={0.4} strokeLinejoin="round" />
          <rect x={selX} y={BAR_INSET} width={selW} height={BAR_H - BAR_INSET * 2} rx={BAR_R - BAR_INSET} fill="var(--accent)" fillOpacity={0.12} />
          {handle(selX + BAR_R - BAR_INSET + HANDLE_W / 2)}
          {handle(selX + selW - (BAR_R - BAR_INSET) - HANDLE_W / 2)}
        </svg>
      </div>
      {/* 环境色带放在条外下方，不和选区、把手叠在一起 */}
      <svg width={outerW} height={3} className="mt-[6px] block">
        {tl.envs.map((e, i) => {
          const x0 = Math.max(px(e.start), BAR_PAD);
          const x1 = Math.min(px(e.end), BAR_PAD + trackW);
          return x1 > x0 ? <rect key={i} x={x0} y={0} width={Math.max(x1 - x0 - 1, 1)} height={3} rx={1.5} fill={envColor(e.env_id)} /> : null;
        })}
      </svg>
    </div>
  );
}

// ---------- 可用性与延迟 ----------

type Run = { s: LineState; t0: number; t1: number };

/** 选区内相邻同状态的桶合并成时间段（按真实时间，不再等分重采样），首尾按选区裁切 */
function runsOf(states: LineState[], i0: number, i1: number, start: number, step: number, sel: Sel): Run[] {
  const out: Run[] = [];
  for (let i = i0; i < i1; i++) {
    const st = states[i] ?? 0;
    const a = Math.max(start + i * step, sel.t0);
    const b = Math.min(start + (i + 1) * step, sel.t1);
    if (b <= a) continue;
    const last = out[out.length - 1];
    if (last && last.s === st && Math.abs(last.t1 - a) < 1) last.t1 = b;
    else out.push({ s: st, t0: a, t1: b });
  }
  return out;
}

/** 状态条：按时间连续绘制，缩放时各段平滑伸缩、不跳动。失败/中断给最小可见宽度并画在最上层。 */
function StateBar({ runs, sel }: { runs: Run[]; sel: Sel }) {
  // 坐标归一到 0–1000：直接用毫秒（12 小时≈4300 万）会超出 WebKit 布局坐标上限，后半段被截掉、缩放时跳动
  const U = 1000;
  const span = Math.max(sel.t1 - sel.t0, 1);
  const k = U / span;
  const minW = U / 320; // 约 2–3px
  return (
    <svg width="100%" height={12} viewBox={`0 0 ${U} 1`} preserveAspectRatio="none" className="block overflow-hidden rounded-[3px]">
      <rect x={0} y={0} width={U} height={1} fill={STATE_COLOR[0]} />
      {runs.map((r, i) => (r.s === 1 ? <rect key={i} x={(r.t0 - sel.t0) * k} y={0} width={(r.t1 - r.t0) * k} height={1} fill={STATE_COLOR[1]} /> : null))}
      {runs.map((r, i) => {
        if (r.s !== 2 && r.s !== 3) return null;
        const real = (r.t1 - r.t0) * k;
        const w = Math.max(real, minW);
        const x = Math.min(Math.max((r.t0 - sel.t0) * k - (w - real) / 2, 0), U - w);
        return <rect key={"m" + i} x={x} y={0} width={w} height={1} fill={STATE_COLOR[r.s]} />;
      })}
    </svg>
  );
}

function Legend() {
  const items: [LineState, string][] = [
    [1, "正常"],
    [2, "失败"],
    [3, "中断"],
    [0, "无数据"],
  ];
  return (
    <div className="flex items-center gap-4 text-body text-text-2">
      {items.map(([s, t]) => (
        <span key={s} className="flex items-center gap-1">
          <span className="inline-block h-[8px] w-[8px] rounded-[2px]" style={{ background: STATE_COLOR[s] }} />
          {t}
        </span>
      ))}
    </div>
  );
}

function Availability({ tl, sel, range, narrow, isAll }: { tl: Timeline; sel: Sel; range: Range; narrow: boolean; isAll: boolean }) {
  const [i0, i1] = indexRange(tl, sel);
  const rows = LINES.map((l) => {
    const st = tl.state[l.key];
    const vals = tl.lines[l.key];
    let ok = 0;
    let fail = 0;
    let sum = 0;
    let nv = 0;
    for (let i = i0; i < i1; i++) {
      if (st[i] === 1) ok++;
      else if (st[i] === 2) fail++;
      const v = vals[i];
      if (v != null) (sum += v), nv++;
    }
    return { ...l, runs: runsOf(st, i0, i1, tl.start, tl.step, sel), rate: ok + fail ? fail / (ok + fail) : 0, avg: nv ? sum / nv : null };
  });
  // 中断次数：入口线上连续的中断段算一次
  let outages = 0;
  for (let i = i0; i < i1; i++) if (tl.state.entry[i] === 3 && (i === i0 || tl.state.entry[i - 1] !== 3)) outages++;

  const long = sel.t1 - sel.t0 > 24 * 3600_000;
  const f = (t: number) => (long ? mdhm(t) : hhmm(t));
  const rangeLabel = isAll ? (range === "24h" ? "近 24 小时" : "近 7 天") : md(sel.t0) === md(sel.t1) ? `${mdhm(sel.t0)} – ${hhmm(sel.t1)}` : `${mdhm(sel.t0)} – ${mdhm(sel.t1)}`;
  const env = tl.envs.length ? tl.envs[tl.envs.length - 1].name : "—";
  const cols = narrow ? "72px minmax(0,1fr) 44px 56px" : "112px minmax(0,1fr) 72px 88px";
  const head = "text-body text-text-2";

  return (
    <div className="mt-6">
      <div className="flex items-center justify-between">
        <div className="text-headline text-text">可用性与延迟</div>
        <Legend />
      </div>
      <div className="mt-3 grid items-center gap-x-4" style={{ gridTemplateColumns: cols }}>
        <div className={head}>线路</div>
        <div className={`${head} truncate whitespace-nowrap tabular-nums`}>{rangeLabel}</div>
        <div className={`${head} text-right`}>{narrow ? "失败" : "失败率"}</div>
        <div className={`${head} text-right`}>{narrow ? "延迟" : "平均延迟"}</div>
        {rows.map((r) => (
          <Row key={r.key} narrow={narrow} r={r} sel={sel} />
        ))}
        <div />
        <div className="flex justify-between text-caption text-text-3" style={{ fontWeight: 400 }}>
          <span>{f(sel.t0)}</span>
          <span>{f((sel.t0 + sel.t1) / 2)}</span>
          <span>{f(sel.t1)}</span>
        </div>
        <div />
        <div />
      </div>
      <div className="mt-4 flex justify-between text-body text-text-2">
        <span>每分钟采样 · 中断 {outages} 次</span>
        <span className="truncate pl-4">当前环境：{env}</span>
      </div>
    </div>
  );
}

function Row({ r, narrow, sel }: { r: { label: string; color: string; runs: Run[]; rate: number; avg: number | null }; narrow: boolean; sel: Sel }) {
  const cell = "border-t-hair border-line py-3";
  return (
    <>
      <div className={`${cell} flex items-center gap-2 text-body text-text`}>
        <span className="inline-block h-[8px] w-[8px] shrink-0 rounded-full" style={{ background: r.color }} />
        <span className="truncate">{narrow ? r.label : r.label}</span>
      </div>
      <div className={cell}>
        <StateBar runs={r.runs} sel={sel} />
      </div>
      <div className={`${cell} text-right text-body tabular-nums`} style={{ color: r.rate > 0.005 ? "var(--fail)" : "var(--text)" }}>
        {(r.rate * 100).toFixed(2)}%
      </div>
      <div className={`${cell} text-right text-body tabular-nums text-text`}>
        {r.avg == null ? "—" : Math.round(r.avg)}
        <span className="ml-[2px] text-text-3">ms</span>
      </div>
    </>
  );
}

// ---------- 容器 ----------

/** 时间轴：折线图 + 区间刷选条 + 可用性与延迟。选中区间同时作用于折线图和状态条。 */
export default function TimelinePanel({ tl, range }: { tl: Timeline | null; range: Range }) {
  const [ref, w] = useWidth();
  const [sel, setSel] = useState<Sel | null>(null);

  // 切换 24h / 7d 时重置为全部
  useEffect(() => setSel(null), [range]);

  const ready = tl && tl.step === (range === "7d" ? 600_000 : 60_000);
  const minSpan = range === "7d" ? 3 * 3600_000 : 30 * 60_000;
  const full: Sel | null = ready ? { t0: tl.start, t1: tl.end } : null;
  // 数据窗口随时间前移后，已选区间夹回范围内；太短就当作全部
  // 默认选区从第一条数据开始（前面空白不占画面），最短 minSpan
  let firstTs: number | null = null;
  if (full && tl) {
    const n = tl.state.overseas.length;
    for (let i = 0; i < n; i++) {
      if (tl.state.entry[i] || tl.state.overseas[i] || tl.state.domestic[i]) {
        firstTs = tl.start + i * tl.step;
        break;
      }
    }
  }
  const dataSel: Sel | null =
    full && firstTs != null ? { t0: Math.max(full.t0, Math.min(firstTs - tl!.step * 5, full.t1 - minSpan)), t1: full.t1 } : full;
  let cur = dataSel;
  if (full && sel) {
    const t0 = Math.max(sel.t0, full.t0);
    const t1 = Math.min(sel.t1, full.t1);
    if (t1 - t0 >= minSpan) cur = { t0, t1 };
  }
  const isAll = (!sel && dataSel === full) || cur === full;

  // 触控板手势：双指捏合缩放时间段（以指针位置为中心），双指左右滑动平移；上下滑动照常滚动页面
  const gestureEl = useRef<HTMLDivElement>(null);
  const live = useRef({ cur, full, minSpan, w });
  live.current = { cur, full, minSpan, w };
  useEffect(() => {
    const node = gestureEl.current;
    if (!node) return;
    const plotFrac = (clientX: number) => {
      const r = node.getBoundingClientRect();
      const pw = Math.max(live.current.w - AXIS_W, 10);
      return Math.min(Math.max((clientX - r.left - AXIS_W) / pw, 0), 1);
    };
    const apply = (t0: number, t1: number) => {
      const { full: f, minSpan: ms } = live.current;
      if (!f) return;
      let len = Math.min(Math.max(t1 - t0, ms), f.t1 - f.t0);
      t0 = Math.min(Math.max(t0, f.t0), f.t1 - len);
      setSel({ t0, t1: t0 + len });
    };
    const zoom = (factor: number, frac: number) => {
      const c = live.current.cur;
      if (!c) return;
      const span = c.t1 - c.t0;
      const anchor = c.t0 + span * frac;
      const ns = span * factor;
      apply(anchor - ns * frac, anchor - ns * frac + ns);
    };
    const onWheel = (e: WheelEvent) => {
      const c = live.current.cur;
      if (!c) return;
      if (e.ctrlKey) {
        // 捏合（WebKit/Chromium 以 ctrl+wheel 上报）
        e.preventDefault();
        zoom(Math.exp(e.deltaY * 0.01), plotFrac(e.clientX));
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        const pw = Math.max(live.current.w - AXIS_W, 10);
        const dt = (e.deltaX / pw) * (c.t1 - c.t0);
        apply(c.t0 + dt, c.t1 + dt);
      }
    };
    // Safari/WKWebView 的捏合手势事件
    let start: { span: number; frac: number; c: Sel } | null = null;
    const onGStart = (e: Event) => {
      e.preventDefault();
      const c = live.current.cur;
      const ge = e as unknown as { clientX: number };
      if (c) start = { span: c.t1 - c.t0, frac: plotFrac(ge.clientX), c };
    };
    const onGChange = (e: Event) => {
      e.preventDefault();
      const ge = e as unknown as { scale: number };
      if (!start || !ge.scale) return;
      const ns = start.span / ge.scale;
      const anchor = start.c.t0 + start.span * start.frac;
      apply(anchor - ns * start.frac, anchor - ns * start.frac + ns);
    };
    const onGEnd = (e: Event) => {
      e.preventDefault();
      start = null;
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    node.addEventListener("gesturestart", onGStart);
    node.addEventListener("gesturechange", onGChange);
    node.addEventListener("gestureend", onGEnd);
    return () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("gesturestart", onGStart);
      node.removeEventListener("gesturechange", onGChange);
      node.removeEventListener("gestureend", onGEnd);
    };
  }, [ready]);

  return (
    <Squircle radius={14} className="bg-bg-sub p-inset">
      <div ref={ref}>
        <div className="flex items-center justify-end gap-4 text-body text-text-2">
          {LINES.map((l) => (
            <span key={l.key} className="flex items-center gap-2">
              <span className="h-[3px] w-[12px] rounded-full" style={{ background: l.color }} />
              {l.label}
            </span>
          ))}
        </div>
        {ready && cur && full ? (
          <>
            <div ref={gestureEl}>
              <div className="mt-6">
                <Chart tl={tl} sel={cur} w={w} />
              </div>
              <div className="mt-3">
                <RangeBar tl={tl} sel={cur} full={full} minSpan={minSpan} w={w} onChange={setSel} />
              </div>
            </div>
            <Availability tl={tl} sel={cur} range={range} narrow={w < NARROW} isAll={isAll} />
          </>
        ) : (
          <div className="flex items-center justify-center text-body text-text-3" style={{ height: CHART_H }}>
            加载中…
          </div>
        )}
      </div>
    </Squircle>
  );
}
