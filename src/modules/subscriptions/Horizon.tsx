// 续费地平线：过去 3 天到未来 30 天。刻度跟着日历走：每月 1 日加粗写月份，5/10/15/20/25 日写日期，周末底部淡淡加深。
// 悬停：名片贴在图标旁，日期和星期落到坐标轴上。
import { useState } from "react";
import Logo from "./Logo";
import { WEEK, addDays, diffDays, inkOf, level, md, parse, price, say, toCny, yuan } from "./logic";
import type { Sub } from "./types";

const H_MIN = -3;
const H_MAX = 30;
const pos = (d: number) => ((d - H_MIN) / (H_MAX - H_MIN)) * 100;
const DAY_W = 100 / (H_MAX - H_MIN);
const LANE = 36;
/** 第一层图标底边到时间线的竖线长度：图标底 34 − 时间线 24 − 留白 2 */
const STEM0 = 8;

interface Props {
  subs: Sub[];
  today: string;
  rates: Record<string, number>;
  onPick: (id: number) => void;
}

export default function Horizon({ subs, today, rates, onPick }: Props) {
  const [hover, setHover] = useState<number | null>(null);

  const ticks = [];
  for (let d = H_MIN; d <= H_MAX; d++) {
    const date = parse(addDays(today, d));
    const dom = date.getDate();
    const left = `${pos(d)}%`;
    if (date.getDay() === 6 && d < H_MAX)
      ticks.push(<div key={`w${d}`} className="sb-wkend" style={{ left, width: `${DAY_W * Math.min(2, H_MAX - d)}%` }} />);
    if (dom === 1) {
      ticks.push(<div key={`t${d}`} className="sb-tick month" style={{ left }} />);
      ticks.push(<div key={`l${d}`} className="sb-tlabel month" style={{ left }}>{date.getMonth() + 1}月</div>);
    } else if (dom % 5 === 0) {
      ticks.push(<div key={`t${d}`} className="sb-tick five" style={{ left }} />);
      if (dom !== 30 && d > H_MIN) ticks.push(<div key={`l${d}`} className="sb-tlabel tabular-nums" style={{ left }}>{dom}日</div>);
    } else ticks.push(<div key={`t${d}`} className="sb-tick" style={{ left }} />);
  }

  // 同一天附近的图标向上叠放
  const lanes: number[] = [];
  const pins = subs
    .map((s) => ({ s, d: diffDays(s.due_date, today) }))
    .filter((x) => x.d <= H_MAX)
    .sort((a, b) => a.d - b.d || a.s.id - b.s.id)
    .map(({ s, d }) => {
      // 逾期的订阅一直放在「今天」上，直到勾选已续费
      const at = Math.max(d, 0);
      let lane = 0;
      while (lanes[lane] !== undefined && at - lanes[lane] < 1.6) lane++;
      lanes[lane] = at;
      return { s, d, lane, x: pos(at) };
    });
  const hp = pins.find((p) => p.s.id === hover);
  // 叠放层数多时把时间轴加高：最上层图标上方留出「今天 / 日期」那一行
  const lanesUsed = pins.reduce((m, p) => Math.max(m, p.lane + 1), 1);
  const height = Math.max(124, 34 + lanesUsed * LANE + 26);

  return (
    <div className={`sb-hz ${hp ? "hovering" : ""}`} style={{ height }}>
      <div className="sb-zone past" style={{ left: 0, width: `${pos(0)}%` }} />
      <div className="sb-zone red" style={{ left: `${pos(0)}%`, width: `${pos(3) - pos(0)}%` }} />
      <div className="sb-zone amber" style={{ left: `${pos(3)}%`, width: `${pos(10) - pos(3)}%` }} />
      {ticks}
      <div className="sb-axis" />
      <div className="sb-today" style={{ left: `${pos(0)}%` }}>
        <span className="date tabular-nums">{md(parse(today))} {WEEK[parse(today).getDay()]}</span>
      </div>
      {pins.map(({ s, lane, x }) => (
        <span
          key={`st${s.id}`}
          className={`sb-stem ${hover === s.id ? "on" : ""}`}
          style={{ left: `${x}%`, height: STEM0 + lane * LANE - (hover === s.id ? 2 : 0) }}
        />
      ))}
      {pins.map(({ s, d, lane, x }) => (
        <div
          key={s.id}
          className={`sb-pin ${level(d)} ${hover === s.id ? "on" : ""}`}
          style={{ left: `${x}%`, bottom: 34 + lane * LANE }}
          onMouseEnter={() => setHover(s.id)}
          onMouseLeave={() => setHover(null)}
          onClick={() => onPick(s.id)}
        >
          <span className="face">
            <Logo src={s.logo} name={s.name} size={28} radius={8} pad={4} />
          </span>
        </div>
      ))}
      <Peek p={hp} rates={rates} />
      <DayChip p={hp} />
    </div>
  );
}

// 日期标签淡出时停在原处、保留原文字（之前卸掉内容会退回左下角闪一下）
let lastChip: { s: Sub; x: number } | undefined;
function DayChip({ p }: { p?: { s: Sub; x: number } }) {
  if (p) lastChip = p;
  const q = p ?? lastChip;
  const due = q ? parse(q.s.due_date) : null;
  return (
    <div className={`sb-daychip tabular-nums ${p ? "show" : ""}`} style={{ left: `${q?.x ?? 0}%`, visibility: q ? undefined : "hidden" }}>
      {due && `${md(due)} ${WEEK[due.getDay()]}`}
    </div>
  );
}

// 名片在消失时保留最后的内容，淡出过程中不换字
let lastPeek: { s: Sub; d: number; lane: number; x: number } | undefined;
function Peek({ p, rates }: { p?: { s: Sub; d: number; lane: number; x: number }; rates: Record<string, number> }) {
  if (p) lastPeek = p;
  const q = p ?? lastPeek;
  if (!q) return <div className="sb-peek" />;
  const { s, d, lane, x } = q;
  const left = x > 62;
  const ink = inkOf(level(d)) ?? "var(--text-2)";
  return (
    <div
      className={`sb-peek ${left ? "left" : ""} ${p ? "show" : ""}`}
      style={{ bottom: 34 + lane * LANE - 8, ...(left ? { right: `calc(${100 - x}% + 24px)` } : { left: `calc(${x}% + 24px)` }) }}
    >
      <div className="l1">
        <b>{s.name}</b>
        <span className="tabular-nums">{price(s.amount, s.currency)}</span>
      </div>
      <div className="l2 tabular-nums">
        <span style={{ color: ink }}>{d < 0 ? `已逾期 ${-d} 天` : `${say(d)}续费`}</span>
        {s.currency !== "CNY" && <i>约 {yuan(toCny(s.amount, s.currency, rates))}</i>}
      </div>
    </div>
  );
}
