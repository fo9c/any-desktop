// 订阅卡片：剩余天数是主体。按钮平时是「已续费」，点一次：对勾画出 → 数字上滚换成下一期 → 按钮淡出换成「管理」；
// 当天点过就一直是「管理」（防止重复记账），第二天恢复「已续费」。「管理」打开这个订阅的详情。
import { forwardRef, useEffect, useRef, useState } from "react";
import Squircle from "../../ui/Squircle";
import Logo from "./Logo";
import { WEEK, cycleWord, cyclePct, diffDays, level, md, parse, price, toCny, yuan } from "./logic";
import type { Sub } from "./types";

interface Props {
  sub: Sub;
  today: string;
  rates: Record<string, number>;
  onPaid: (s: Sub) => Promise<void>;
  onManage: (s: Sub) => void;
  /** 今天已经勾选过「已续费」 */
  paidToday: boolean;
}

const SubCard = forwardRef<HTMLDivElement, Props>(function SubCard({ sub: s, today, rates, onPaid, onManage, paidToday }, ref) {
  const d = diffDays(s.due_date, today);
  const lv = level(d);
  const due = parse(s.due_date);
  const [paying, setPaying] = useState(false);
  const showPay = !paidToday || paying;
  const [shown, setShown] = useState(d);
  const [roll, setRoll] = useState<{ y: string; anim: boolean }>({ y: "0", anim: true });
  const prev = useRef(d);

  // 天数变了：旧数字向上滚出，新数字从下方滚入
  useEffect(() => {
    if (prev.current === d) return;
    prev.current = d;
    setRoll({ y: "-100%", anim: true });
    const t1 = window.setTimeout(() => {
      setShown(d);
      setRoll({ y: "100%", anim: false });
      requestAnimationFrame(() => requestAnimationFrame(() => setRoll({ y: "0", anim: true })));
    }, 280);
    return () => window.clearTimeout(t1);
  }, [d]);

  const unit = shown < 0 ? "天逾期" : shown === 0 ? "到期" : "天后";
  return (
    <div ref={ref} data-sub={s.id}>
    <Squircle radius={14} className={`sb-card ${lv}`} border borderColor="var(--sb-stroke)" borderWidth={lv === "overdue" ? 3 : 2}>
      <div className="row1">
        <Logo src={s.logo} name={s.name} size={40} radius={10} pad={6} />
        <div className="meta">
          <b>{s.name}</b>
          <span className="tabular-nums">
            {cycleWord(s.cycle)} {price(s.amount, s.currency)}
            {s.currency !== "CNY" && <small>约 {yuan(toCny(s.amount, s.currency, rates))}</small>}
          </span>
        </div>
        <div className="sb-count tabular-nums">
          <i className="sb-pulse" />
          <span className="roll">
            <span style={{ transform: `translateY(${roll.y})`, transition: roll.anim ? undefined : "none" }}>
              <span className="n">{shown === 0 ? "今天" : Math.abs(shown)}</span>
            </span>
          </span>
          <span className="u">{unit}</span>
        </div>
      </div>
      <div className="sb-bar">
        <i style={{ width: `${cyclePct(s, today)}%` }} />
      </div>
      <div className="row3">
        <span className="d tabular-nums">
          <em>{md(due)}</em> {WEEK[due.getDay()]} {d < 0 ? "应续费" : "续费"}
        </span>
        <button
          type="button"
          className={`sb-check ${showPay ? "pay" : ""} ${paying ? "done" : ""}`}
          onClick={async () => {
            if (!showPay) return onManage(s);
            if (paying) return;
            setPaying(true);
            await new Promise((r) => setTimeout(r, 450));
            await onPaid(s).catch(() => {});
            window.setTimeout(() => setPaying(false), 900);
          }}
        >
          <span className="lbl" style={{ opacity: showPay ? 1 : 0 }}>
            <svg viewBox="0 0 16 16" className="tick">
              <circle cx="8" cy="8" r="6.5" />
              <path d="M5 8.2l2 2 4-4.2" />
            </svg>
            已续费
          </span>
          <span className="lbl" style={{ opacity: showPay ? 0 : 1 }}>
            <svg viewBox="0 0 16 16" className="gear">
              <path d="M3 4.5h10M3 8h10M3 11.5h10" />
            </svg>
            管理
          </span>
        </button>
      </div>
    </Squircle>
    </div>
  );
});

export default SubCard;
