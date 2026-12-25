// 订阅提醒：顶部「续费地平线」+ 按分组的卡片。特殊摆放页面（用户 2026-11-21 指定），只守外框（DESIGN.md §7）。
import { useCallback, useEffect, useRef, useState } from "react";
import { PageTitle, Squircle, SyncBadge } from "../../ui";
import type { ModuleDef } from "../../core/types";
import { useOnPageActivate, usePageActive } from "../../lib/pageActive";
import Horizon from "./Horizon";
import SubCard from "./SubCard";
import EditSheet from "./EditSheet";
import ManageSheet from "./ManageSheet";
import Logo from "./Logo";
import { api, reload, useSubs } from "./api";
import { diffDays, fmt, inkOf, level, monthlyCny, price, say, toCny, todayStr, yuan } from "./logic";
import type { Sub } from "./types";
import "./subs.css";

/** 跨日时刷新「今天」：页面回到前台时重算，在前台时到零点也重算 */
function useToday() {
  const [today, setToday] = useState(todayStr);
  const active = usePageActive();
  useOnPageActivate(() => setToday(todayStr()));
  useEffect(() => {
    if (!active) return;
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    const t = window.setTimeout(() => setToday(todayStr()), next.getTime() - now.getTime());
    return () => window.clearTimeout(t);
  }, [active, today]);
  return today;
}

export default function SubscriptionsView({ module }: { module: ModuleDef }) {
  const { groups, subs, rates, lastPaid, loaded } = useSubs();
  const today = useToday();
  const [manageOpen, setManageOpen] = useState(false);
  const [edit, setEdit] = useState<{ open: boolean; sub: Sub | null; group: number | null }>({ open: false, sub: null, group: null });
  const cardRefs = useRef(new Map<number, HTMLDivElement>());
  useOnPageActivate(() => {
    reload().catch(() => {});
    orderRef.current = new Map();
  });

  // 卡片顺序：按到期日排，但勾选续费后不立刻换位（避免卡片跳走），成员变化或回到页面时才重排
  const orderRef = useRef(new Map<number, number>());
  const known = orderRef.current;
  if (subs.some((s) => !known.has(s.id)) || known.size !== subs.length) {
    const sorted = subs.slice().sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
    orderRef.current = new Map(sorted.map((s, i) => [s.id, i]));
  }
  const ordered = (list: Sub[]) => list.slice().sort((a, b) => (orderRef.current.get(a.id) ?? 0) - (orderRef.current.get(b.id) ?? 0));

  const onPaid = useCallback(async (s: Sub) => {
    await api.markPaid(s.id);
    await reload();
  }, []);

  const openEdit = useCallback((sub: Sub | null, group: number | null) => setEdit({ open: true, sub, group }), []);
  const pick = (id: number) => {
    const el = cardRefs.current.get(id);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("sb-flash");
    void el.offsetWidth; // 重新触发动画
    el.classList.add("sb-flash");
    window.setTimeout(() => el.classList.remove("sb-flash"), 1900);
  };

  const next = subs.slice().sort((a, b) => a.due_date.localeCompare(b.due_date))[0];
  const total = subs.reduce((a, s) => a + monthlyCny(s, rates), 0);
  const byGroup = groups
    .map((g) => ({ g, v: subs.filter((s) => s.group_id === g.id).reduce((a, s) => a + monthlyCny(s, rates), 0) }))
    .filter((x) => x.v > 0);

  return (
    <div className="px-gutter pb-page-bottom pt-page-header">
      <div className="flex max-w-page flex-col gap-page-title">
        <div className="sb-head">
          <div className="flex items-center gap-3">
            <PageTitle>{module.title}</PageTitle>
            <SyncBadge />
          </div>
          <div className="flex gap-2">
            <button type="button" className="sb-btn" onClick={() => setManageOpen(true)}>
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
                <path d="M2 3.5h10M2 7h10M2 10.5h10" />
                <circle cx="5" cy="3.5" r="1.4" fill="var(--bg)" />
                <circle cx="9.5" cy="7" r="1.4" fill="var(--bg)" />
                <circle cx="4" cy="10.5" r="1.4" fill="var(--bg)" />
              </svg>
              管理
            </button>
            <button type="button" className="sb-btn primary" onClick={() => openEdit(null, null)}>
              <svg viewBox="0 0 12 12">
                <path d="M6 1v10M1 6h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              添加订阅
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-section" style={loaded ? undefined : { visibility: "hidden" }}>
          <Squircle radius={18} className="sb-hero">
            <div className="sb-hero-top">
              <div>
                <div className="sb-eyebrow">下一笔续费</div>
                <div className="sb-next">
                  {next ? <NextLine s={next} today={today} rates={rates} /> : (
                    <div>
                      <b>还没有订阅</b>
                      <p>点右上角「添加订阅」，粘贴网址就能开始</p>
                    </div>
                  )}
                </div>
              </div>
              <div className="sb-spend">
                <div className="big tabular-nums">
                  <small className="year">一年约 {yuan(total * 12)}</small>
                  {yuan(total)}
                  <small className="per">/月</small>
                </div>
                <div className="sb-split">
                  {byGroup.map(({ g, v }) => (
                    <i key={g.id} style={{ flexGrow: v, background: `var(--series-${g.color})` }} />
                  ))}
                </div>
                <div className="sb-legend">
                  {byGroup.map(({ g, v }) => (
                    <span key={g.id} className="tabular-nums">
                      <i style={{ background: `var(--series-${g.color})` }} />
                      {g.name} {yuan(v)}
                    </span>
                  ))}
                </div>
              </div>
            </div>
            <Horizon subs={subs} today={today} rates={rates} onPick={pick} />
          </Squircle>

          {groups.map((g) => {
            const list = ordered(subs.filter((s) => s.group_id === g.id));
            const sum = list.reduce((a, s) => a + monthlyCny(s, rates), 0);
            return (
              <div key={g.id}>
                <div className="sb-sec-h">
                  <span className="dot" style={{ background: `var(--series-${g.color})` }} />
                  <div className="text-title text-text">{g.name}</div>
                  <span className="tabular-nums">{list.length ? `${list.length} 项，每月约 ${yuan(sum)}` : "空分组"}</span>
                </div>
                {list.length ? (
                  <div className="sb-grid">
                    {list.map((s) => (
                      <SubCard
                        key={s.id}
                        ref={(el) => (el ? cardRefs.current.set(s.id, el) : cardRefs.current.delete(s.id))}
                        sub={s}
                        today={today}
                        rates={rates}
                        onPaid={onPaid}
                        onManage={(sub) => openEdit(sub, null)}
                        paidToday={!!lastPaid[s.id] && fmt(new Date(lastPaid[s.id])) === today}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="sb-empty">这个分组还没有订阅</div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <ManageSheet open={manageOpen} groups={groups} subs={subs} rates={rates} today={today} onClose={() => setManageOpen(false)} onEdit={openEdit} />
      <EditSheet
        open={edit.open}
        editing={edit.sub}
        defaultGroup={edit.group}
        groups={groups}
        rates={rates}
        today={today}
        onClose={() => setEdit((e) => ({ ...e, open: false }))}
        onSaved={() => reload().catch(() => {})}
      />
    </div>
  );
}

function NextLine({ s, today, rates }: { s: Sub; today: string; rates: Record<string, number> }) {
  const d = diffDays(s.due_date, today);
  const ink = inkOf(level(d));
  const cny = s.currency === "CNY" ? "" : `，约合 ${yuan(toCny(s.amount, s.currency, rates))}`;
  return (
    <>
      <Logo src={s.logo} name={s.name} size={52} radius={13} pad={8} />
      <div>
        <b>{s.name}</b>
        <p className="tabular-nums">
          {d < 0 ? (
            <>
              <em style={{ color: ink }}>已逾期 {-d} 天</em>，应付 {price(s.amount, s.currency)}
              {cny}
            </>
          ) : (
            <>
              <em style={{ color: ink }}>{say(d)}</em>续费 {price(s.amount, s.currency)}
              {cny}
            </>
          )}
        </p>
      </div>
    </>
  );
}
