// 订阅卡片：点击头像、名称或卡片任意处直接打开单条订阅的管理详情；右下角「已续费」独立触发续费记账。
// 已作废的订阅呈现灰色静默状态（不计费、无倒计时催促），可一键「恢复启用」或点击卡片查看历史/删除。
import { forwardRef, useEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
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
  onToggleVoid?: (s: Sub, voided: boolean) => Promise<void>;
  /** 今天已经勾选过「已续费」 */
  paidToday: boolean;
}

const SubCard = forwardRef<HTMLDivElement, Props>(function SubCard(
  { sub: s, today, rates, onPaid, onManage, onToggleVoid, paidToday },
  ref,
) {
  const isVoided = !!s.voided;
  const d = diffDays(s.due_date, today);
  const lv = isVoided ? "" : level(d);
  const due = parse(s.due_date);
  const [paying, setPaying] = useState(false);
  const [restoring, setRestoring] = useState(false);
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
  const voidDate = s.voided_ts ? md(new Date(s.voided_ts)) : null;

  return (
    <div ref={ref} data-sub={s.id}>
      <Squircle
        radius={14}
        className={`sb-card ${lv} ${isVoided ? "voided" : ""}`}
        border
        borderColor="var(--sb-stroke)"
        borderWidth={lv === "overdue" ? 3 : lv === "urgent" ? 2 : 1}
        onClick={() => onManage(s)}
        role="button"
        tabIndex={0}
        title="点击管理此订阅"
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onManage(s);
          }
        }}
      >
        <div className="row1">
          <div className="sb-card-logo">
            <Logo src={s.logo} name={s.name} size={40} radius={10} pad={6} />
          </div>
          <div className="meta">
            <b>{s.name}</b>
            <span className="tabular-nums">
              {cycleWord(s.cycle)} {price(s.amount, s.currency)}
              {s.currency !== "CNY" && <small>约 {yuan(toCny(s.amount, s.currency, rates))}</small>}
            </span>
          </div>
          {isVoided ? (
            <span className="sb-void-tag">已作废</span>
          ) : (
            <div className="sb-count tabular-nums">
              <i className="sb-pulse" />
              <span className="roll">
                <span style={{ transform: `translateY(${roll.y})`, transition: roll.anim ? undefined : "none" }}>
                  <span className="n">{shown === 0 ? "今天" : Math.abs(shown)}</span>
                </span>
              </span>
              <span className="u">{unit}</span>
            </div>
          )}
        </div>

        <div className="sb-bar">
          <i style={{ width: isVoided ? "100%" : `${cyclePct(s, today)}%` }} />
        </div>

        <div className="row3">
          {isVoided ? (
            <>
              <span className="d tabular-nums">
                {voidDate ? `${voidDate} 已作废 · 不计费` : "已作废 · 不计入费用"}
              </span>
              <button
                type="button"
                className="sb-check restore"
                disabled={restoring}
                onClick={async (e) => {
                  e.stopPropagation();
                  if (!onToggleVoid || restoring) return;
                  setRestoring(true);
                  await onToggleVoid(s, false).catch(() => {});
                  setRestoring(false);
                }}
              >
                <RotateCcw size={13} />
                恢复
              </button>
            </>
          ) : (
            <>
              <span className="d tabular-nums">
                <em>{md(due)}</em> {WEEK[due.getDay()]} {d < 0 ? "应续费" : "续费"}
              </span>
              <button
                type="button"
                className={`sb-check ${showPay ? "pay" : ""} ${paying ? "done" : ""}`}
                onClick={async (e) => {
                  e.stopPropagation();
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
            </>
          )}
        </div>
      </Squircle>
    </div>
  );
});

export default SubCard;
