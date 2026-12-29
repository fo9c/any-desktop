// 管理订阅设置弹窗：双栏分屏（左侧微沉侧栏 + 滑动选中态 + 分组拖拽排序；右侧丝滑切换过渡 + 卡片式列表 + 一键作废/恢复/编辑/删除）。
import { useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Ban, Pencil, Plus, RotateCcw, Search, Trash2, X } from "lucide-react";
import Sheet from "./Sheet";
import Logo from "./Logo";
import { api, reload, setGroupsLocal } from "./api";
import { Disclosure } from "../../core/AccountsSection";
import Morph from "./Morph";
import { cycleWord, diffDays, inkOf, level, md, monthlyCny, parse, price, say, toCny, yuan } from "./logic";
import type { Group, Sub } from "./types";

interface Props {
  open: boolean;
  groups: Group[];
  subs: Sub[];
  rates: Record<string, number>;
  today: string;
  onClose: () => void;
  onEdit: (s: Sub | null, groupId: number | null) => void;
}

type Sel = number | "all" | "voided";

export default function ManageSheet({ open, groups, subs, rates, today, onClose, onEdit }: Props) {
  const reduced = !!useReducedMotion();
  const [sel, setSel] = useState<Sel>("all");
  const [q, setQ] = useState("");
  const [editingGroup, setEditingGroup] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirmGroup, setConfirmGroup] = useState<number | null>(null);
  const [confirmItem, setConfirmItem] = useState<number | null>(null);
  const [leaving, setLeaving] = useState<{ group?: number; sub?: number }>({});

  useEffect(() => {
    if (open) {
      setQ("");
      setEditingGroup(null);
      setAdding(false);
      setConfirmGroup(null);
      setConfirmItem(null);
    }
  }, [open]);
  useEffect(() => {
    if (typeof sel === "number" && !groups.some((g) => g.id === sel)) setSel("all");
  }, [groups, sel]);

  const activeSubs = subs.filter((s) => !s.voided);
  const voidedSubs = subs.filter((s) => !!s.voided);
  const totalMonthly = activeSubs.reduce((a, s) => a + monthlyCny(s, rates), 0);

  const query = q.trim().toLowerCase();
  const list = (query
    ? subs.filter((s) => `${s.name} ${s.domain}`.toLowerCase().includes(query))
    : sel === "all"
      ? activeSubs
      : sel === "voided"
        ? voidedSubs
        : activeSubs.filter((s) => s.group_id === sel)
  )
    .slice()
    .sort((a, b) => Number(!!a.voided) - Number(!!b.voided) || a.due_date.localeCompare(b.due_date) || a.id - b.id);

  const selGroup = typeof sel === "number" ? groups.find((g) => g.id === sel) : null;
  const showGroupName = !!query || sel === "all" || sel === "voided";
  const activeSum = list.filter((s) => !s.voided).reduce((a, s) => a + monthlyCny(s, rates), 0);
  const viewKey = query ? `q:${query}` : `sel:${sel}`;

  const hl = (t: string): ReactNode => {
    if (!query) return t;
    const i = t.toLowerCase().indexOf(query);
    if (i < 0) return t;
    return (
      <>
        {t.slice(0, i)}
        <mark>{t.slice(i, i + query.length)}</mark>
        {t.slice(i + query.length)}
      </>
    );
  };

  async function deleteGroup(g: Group) {
    setEditingGroup(null);
    setConfirmGroup(null);
    setLeaving({ group: g.id });
    await new Promise((r) => setTimeout(r, 280));
    await api.deleteGroup(g.id).catch(() => {});
    await reload();
    setLeaving({});
  }
  async function deleteSub(s: Sub) {
    setLeaving({ sub: s.id });
    await new Promise((r) => setTimeout(r, 280));
    await api.remove(s.id).catch(() => {});
    setConfirmItem(null);
    await reload();
    setLeaving({});
  }
  async function toggleVoidSub(s: Sub) {
    setConfirmItem(null);
    await api.setVoided(s.id, !s.voided).catch(() => {});
    await reload();
  }

  return (
    <Sheet open={open} onClose={onClose} className="sb-manage" layer={60}>
      {/* 顶栏：标题汇总 + 胶囊搜索框 + 完成按钮 */}
      <div className="sb-m-head">
        <div className="sb-m-head-title">
          <h3>管理订阅</h3>
          <span className="sb-m-head-sub tabular-nums">
            {activeSubs.length} 项生效 · 每月约 {yuan(totalMonthly)}
            {voidedSubs.length > 0 ? ` · ${voidedSubs.length} 项已作废` : ""}
          </span>
        </div>
        <div className="sb-search">
          <Search size={13} className="sb-search-ico" />
          <input
            className="sb-field"
            placeholder="搜索名称或网址…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            spellCheck={false}
          />
          {q && (
            <button type="button" className="sb-search-clear" aria-label="清除搜索" onClick={() => setQ("")}>
              <X size={12} />
            </button>
          )}
        </div>
        <button type="button" className="sb-btn primary" onClick={onClose}>
          完成
        </button>
      </div>

      <div className="sb-m-body" onClick={() => confirmItem !== null && setConfirmItem(null)}>
        {/* 左栏：系统设置风微沉侧栏 */}
        <aside className="sb-m-groups">
          <div className="sb-m-sec-lbl">总览</div>
          <div
            className={`sb-g-row ${sel === "all" && !query ? "on" : ""}`}
            onClick={() => (setSel("all"), setQ(""))}
          >
            {sel === "all" && !query && (
              <motion.span
                layoutId="sb-manage-nav-pill"
                className="sb-g-pill"
                transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 38 }}
              />
            )}
            <span className="dot" style={{ background: "var(--accent)" }} />
            <span className="nm">生效中</span>
            <span className="ct tabular-nums">{activeSubs.length}</span>
          </div>

          <div className="sb-m-sec-lbl mt-[10px]">分组（可拖动排序）</div>
          <GroupList
            groups={groups}
            subs={activeSubs}
            sel={query ? null : typeof sel === "number" ? sel : null}
            editing={editingGroup}
            confirm={confirmGroup}
            leaving={leaving.group ?? null}
            reduced={reduced}
            onSelect={(id) => (setSel(id), setQ(""))}
            onEdit={(id) => (setEditingGroup((cur) => (cur === id ? null : id)), setConfirmGroup(null))}
            onConfirm={setConfirmGroup}
            onDelete={deleteGroup}
          />

          {adding ? (
            <div className="sb-g-row on">
              <span className="dot" style={{ background: `var(--series-${(groups.length % 6) + 1})` }} />
              <NameInput
                initial=""
                placeholder="输入新分组名…"
                onDone={async (v) => {
                  setAdding(false);
                  if (v) {
                    const g = await api.saveGroup(v).catch(() => null);
                    await reload();
                    if (g) setSel(g.id);
                  }
                }}
              />
            </div>
          ) : (
            <button type="button" className="sb-g-add" onClick={() => setAdding(true)}>
              <Plus size={13} />
              新建分组
            </button>
          )}

          <div className="sb-m-sec-lbl mt-auto pt-[14px]">归档</div>
          <div
            className={`sb-g-row voided-nav ${sel === "voided" && !query ? "on" : ""}`}
            onClick={() => (setSel("voided"), setQ(""))}
          >
            {sel === "voided" && !query && (
              <motion.span
                layoutId="sb-manage-nav-pill"
                className="sb-g-pill"
                transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 38 }}
              />
            )}
            <Ban size={12} className="relative z-[1] shrink-0 text-text-3" />
            <span className="nm">已作废</span>
            <span className="ct tabular-nums">{voidedSubs.length}</span>
          </div>
        </aside>

        {/* 右栏：带平滑过渡动画的订阅列表卡片 */}
        <div className="sb-m-items">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={viewKey}
              initial={reduced ? { opacity: 1 } : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
              transition={{ duration: reduced ? 0 : 0.16, ease: [0.2, 0, 0, 1] }}
              className="sb-m-pane"
            >
              <div className="sb-m-title-bar">
                <div className="sb-m-title-left">
                  {selGroup && <span className="dot" style={{ background: `var(--series-${selGroup.color})` }} />}
                  {sel === "voided" && !query && <Ban size={14} className="text-text-3" />}
                  <b>{query ? `搜索「${q.trim()}」` : sel === "voided" ? "已作废订阅" : (selGroup?.name ?? "生效中的订阅")}</b>
                  <span className="sb-m-count-pill tabular-nums">
                    {sel === "voided" && !query
                      ? `${list.length} 项 · 不计费`
                      : `${list.length} 项${activeSum > 0 ? ` · 每月约 ${yuan(activeSum)}` : ""}`}
                  </span>
                </div>
                {!query && sel !== "voided" && (
                  <button
                    type="button"
                    className="sb-btn"
                    onClick={() => onEdit(null, selGroup?.id ?? null)}
                  >
                    <Plus size={13} />
                    添加订阅
                  </button>
                )}
              </div>

              {list.length > 0 ? (
                <div className="sb-m-list-card">
                  {list.map((s) => {
                    const isVoided = !!s.voided;
                    const d = diffDays(s.due_date, today);
                    const lv = isVoided ? "" : level(d);
                    const g = groups.find((x) => x.id === s.group_id);
                    const confirming = confirmItem === s.id;
                    return (
                      <div
                        key={s.id}
                        className={`sb-i-row ${isVoided ? "voided" : ""} ${confirming ? "confirm" : ""} ${leaving.sub === s.id ? "leaving" : ""}`}
                        onClick={() => !confirming && onEdit(s, null)}
                      >
                        <div className="sb-i-logo">
                          <Logo src={s.logo} name={s.name} size={32} radius={8} pad={5} />
                        </div>
                        <div className="nm">
                          <div className="nm-top">
                            <b>{hl(s.name)}</b>
                            {showGroupName && g && (
                              <span className="sb-i-grp">
                                <i style={{ background: `var(--series-${g.color})` }} />
                                {g.name}
                              </span>
                            )}
                          </div>
                          <span className="dom">{hl(s.domain)}</span>
                        </div>
                        <div className="amt tabular-nums">
                          <span>
                            {cycleWord(s.cycle)} {price(s.amount, s.currency)}
                          </span>
                          {s.currency !== "CNY" && <small>约 {yuan(toCny(s.amount, s.currency, rates))}</small>}
                        </div>
                        <div className="dt tabular-nums">
                          {isVoided ? (
                            <span className="sb-void-pill">已作废</span>
                          ) : (
                            <>
                              <span style={{ color: inkOf(lv) }}>{md(parse(s.due_date))}</span>
                              <small style={{ color: inkOf(lv) }}>{say(d)}</small>
                            </>
                          )}
                        </div>
                        <div className="tools" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="sb-icon-btn edit"
                            title={isVoided ? "恢复启用" : "作废（不计费）"}
                            onClick={() => void toggleVoidSub(s)}
                          >
                            {isVoided ? <RotateCcw size={13} /> : <Ban size={13} />}
                          </button>
                          <button type="button" className="sb-icon-btn edit" title="编辑详情" onClick={() => onEdit(s, null)}>
                            <Pencil size={13} />
                          </button>
                          <Morph
                            active={confirming}
                            className="trash"
                            title="删除"
                            padIdle={6}
                            padActive={10}
                            idle={<Trash2 size={13} />}
                            confirm="删除"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (confirming) void deleteSub(s);
                              else setConfirmItem(s.id);
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="sb-m-empty-card">
                  <div className="t">
                    {query ? "没有找到匹配的订阅" : sel === "voided" ? "还没有作废的订阅" : "这个分组还没有生效中的订阅"}
                  </div>
                  <div className="s">
                    {query
                      ? "试试更换关键词，或清空搜索查看全部订阅"
                      : sel === "voided"
                        ? "封号或不再续约的订阅，可以在管理详情里点「作废订阅」移入此处"
                        : "点击右上角「添加订阅」即可快速录入并自动识别图标"}
                  </div>
                </div>
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </Sheet>
  );
}

function NameInput({ initial, placeholder, onDone }: { initial: string; placeholder?: string; onDone: (v: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const done = (ok: boolean) => {
    if (finished.current) return;
    finished.current = true;
    onDone(ok ? (ref.current?.value.trim() ?? "") : "");
  };
  return (
    <input
      ref={ref}
      defaultValue={initial}
      placeholder={placeholder}
      onKeyDown={(e) => {
        if (e.key === "Enter") done(true);
        if (e.key === "Escape") {
          e.stopPropagation();
          done(false);
        }
      }}
      onBlur={() => done(true)}
    />
  );
}

const STEP = 36;
const COLORS = [1, 2, 3, 4, 5, 6];

interface GLProps {
  leaving: number | null;
  groups: Group[];
  subs: Sub[];
  sel: number | null;
  editing: number | null;
  confirm: number | null;
  reduced: boolean;
  onSelect: (id: number) => void;
  onEdit: (id: number) => void;
  onConfirm: (id: number | null) => void;
  onDelete: (g: Group) => void;
}

function GroupList({ groups, subs, sel, editing, confirm, leaving, reduced, onSelect, onEdit, onConfirm, onDelete }: GLProps) {
  const [drag, setDrag] = useState<{ id: number; from: number; dy: number; settle: boolean } | null>(null);
  const start = useRef<{ id: number; from: number; y: number; moved: boolean } | null>(null);
  const to = drag ? Math.max(0, Math.min(groups.length - 1, drag.from + Math.round(drag.dy / STEP))) : -1;

  const down = (e: RPointerEvent, id: number, i: number) => {
    if (editing !== null || (e.target as HTMLElement).closest("button")) return;
    start.current = { id, from: i, y: e.clientY, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const move = (e: RPointerEvent) => {
    const st = start.current;
    if (!st) return;
    const dy = e.clientY - st.y;
    if (!st.moved && Math.abs(dy) < 4) return;
    st.moved = true;
    const min = -st.from * STEP - 8;
    const max = (groups.length - 1 - st.from) * STEP + 8;
    setDrag({ id: st.id, from: st.from, dy: Math.max(min, Math.min(max, dy)), settle: false });
  };
  const up = () => {
    const st = start.current;
    start.current = null;
    if (!st) return;
    if (!st.moved) return onSelect(st.id);
    if (!drag) return;
    const target = to;
    setDrag({ ...drag, dy: (target - drag.from) * STEP, settle: true });
    window.setTimeout(() => {
      const ids = groups.map((g) => g.id);
      ids.splice(target, 0, ids.splice(drag.from, 1)[0]);
      const byId = new Map(groups.map((g) => [g.id, g]));
      setGroupsLocal(ids.map((id, i) => ({ ...byId.get(id)!, sort: i })));
      setDrag(null);
      api.reorderGroups(ids).then(reload).catch(() => reload());
    }, 200);
  };

  const offset = (i: number, id: number) => {
    if (!drag) return 0;
    if (id === drag.id) return drag.dy;
    if (drag.from < i && i <= to) return -STEP;
    if (to <= i && i < drag.from) return STEP;
    return 0;
  };

  return (
    <>
      {groups.map((g, i) => {
        const n = subs.filter((s) => s.group_id === g.id).length;
        const dragging = drag?.id === g.id;
        const open = editing === g.id;
        const active = sel === g.id;
        return (
          <div key={g.id} data-gid={g.id}>
            <div
              className={`sb-g-row ${active ? "on" : ""} ${dragging ? "dragging" : ""} ${open ? "editing" : ""} ${leaving === g.id ? "leaving" : ""}`}
              style={{
                transform: `translateY(${offset(i, g.id)}px)`,
                transition: drag && (!dragging || drag.settle) ? "transform 0.2s var(--sb-ease), background 0.2s, box-shadow 0.2s" : drag ? "none" : undefined,
              }}
              onPointerDown={(e) => down(e, g.id, i)}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={() => ((start.current = null), setDrag(null))}
            >
              {active && !dragging && (
                <motion.span
                  layoutId="sb-manage-nav-pill"
                  className="sb-g-pill"
                  transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 38 }}
                />
              )}
              <span className="dot" style={{ background: `var(--series-${g.color})` }} />
              <span className="nm">{g.name}</span>
              <span className="end">
                <span className="ct tabular-nums">{n}</span>
                <button type="button" className="sb-icon-btn edit" title="编辑分组" onClick={() => onEdit(g.id)}>
                  <Pencil size={12} />
                </button>
              </span>
            </div>
            <Disclosure open={open}>
              <GroupEditor
                open={open}
                g={g}
                count={n}
                confirming={confirm === g.id}
                onConfirm={(v) => onConfirm(v ? g.id : null)}
                onDelete={() => onDelete(g)}
                onDone={() => onEdit(g.id)}
              />
            </Disclosure>
          </div>
        );
      })}
    </>
  );
}

function GroupEditor({
  open,
  g,
  count,
  confirming,
  onConfirm,
  onDelete,
  onDone,
}: {
  open: boolean;
  g: Group;
  count: number;
  confirming: boolean;
  onConfirm: (v: boolean) => void;
  onDelete: () => void;
  onDone: () => void;
}) {
  const [name, setName] = useState(g.name);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    setName(g.name);
    const t = window.setTimeout(() => ref.current?.focus(), 60);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const save = (patch: { name?: string; color?: number }) => {
    const nm = (patch.name ?? name).trim();
    if (!nm) return;
    api.saveGroup(nm, g.id, patch.color).then(reload).catch(() => {});
  };
  const latest = useRef({ name, g, onDone });
  latest.current = { name, g, onDone };
  useEffect(() => {
    if (!open) return;
    const h = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest(`[data-gid="${g.id}"]`)) return;
      const { name: nm, g: cur, onDone: done } = latest.current;
      if (nm.trim() && nm.trim() !== cur.name) api.saveGroup(nm.trim(), cur.id).then(reload).catch(() => {});
      done();
    };
    document.addEventListener("pointerdown", h, true);
    return () => document.removeEventListener("pointerdown", h, true);
  }, [open, g.id]);
  return (
    <div className="sb-g-edit">
      <input
        ref={ref}
        className="sb-field"
        value={name}
        placeholder="分组名称"
        onChange={(e) => setName(e.target.value)}
        onBlur={() => name.trim() !== g.name && save({})}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (name.trim() !== g.name) save({});
            onDone();
          }
        }}
      />
      <div className="swatches">
        {COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className={`sw ${g.color === c ? "on" : ""}`}
            style={{ background: `var(--series-${c})` }}
            title="分组颜色"
            onClick={() => save({ color: c })}
          />
        ))}
      </div>
      <div className="foot">
        <Morph
          active={confirming}
          className="del"
          padIdle={2}
          padActive={10}
          idle="删除分组"
          confirm={count ? `连同 ${count} 项删除` : "确认删除"}
          onClick={() => (confirming ? onDelete() : onConfirm(true))}
        />
        <Morph
          active={confirming}
          className="done"
          padIdle={10}
          padActive={10}
          idle="完成"
          confirm="取消"
          onClick={() => (confirming ? onConfirm(false) : onDone())}
        />
      </div>
    </div>
  );
}
