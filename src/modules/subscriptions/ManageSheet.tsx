// 管理：左栏分组（拖动排序；点铅笔展开改名称、颜色、删除；新建；底部独立「已作废」归档），右栏条目（单击名称或头像即编辑、一键作废/恢复、删除、添加）。
import { useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from "react";
import { Ban, RotateCcw } from "lucide-react";
import Sheet from "./Sheet";
import Logo from "./Logo";
import { api, reload, setGroupsLocal } from "./api";
import { Disclosure } from "../../core/AccountsSection";
import Morph from "./Morph";
import { cycleWord, diffDays, inkOf, level, md, monthlyCny, parse, price, toCny, yuan } from "./logic";
import type { Group, Sub } from "./types";

const I = {
  edit: (
    <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M9.5 2.5l2 2L5 11H3V9z" />
    </svg>
  ),
  del: (
    <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <path d="M2.5 4h9M5.5 4V2.5h3V4M3.5 4l.6 7.5h5.8l.6-7.5" />
    </svg>
  ),
  plus: (
    <svg viewBox="0 0 12 12">
      <path d="M6 1v10M1 6h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  ),
};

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
  const [sel, setSel] = useState<Sel>("all");
  const [q, setQ] = useState("");
  const [editingGroup, setEditingGroup] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirmGroup, setConfirmGroup] = useState<number | null>(null);
  const [confirmItem, setConfirmItem] = useState<number | null>(null);
  // 正在收起消失的行（动画结束后才真正删除）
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
    await new Promise((r) => setTimeout(r, 320));
    await api.deleteGroup(g.id).catch(() => {});
    await reload();
    setLeaving({});
  }
  async function deleteSub(s: Sub) {
    setLeaving({ sub: s.id });
    await new Promise((r) => setTimeout(r, 320));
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
      <div className="sb-m-head">
        <h3>管理订阅</h3>
        <div className="sb-search">
          <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <circle cx="6" cy="6" r="4.5" />
            <path d="M9.5 9.5L13 13" />
          </svg>
          <input className="sb-field" placeholder="搜索名称或网址" value={q} onChange={(e) => setQ(e.target.value)} spellCheck={false} />
        </div>
        <button type="button" className="sb-btn" onClick={onClose}>
          完成
        </button>
      </div>

      <div className="sb-m-body" onClick={() => confirmItem !== null && setConfirmItem(null)}>
        <div className="sb-m-groups">
          <div className={`sb-g-row ${sel === "all" && !query ? "on" : ""}`} onClick={() => (setSel("all"), setQ(""))}>
            <span className="dot" style={{ background: "var(--accent)" }} />
            <span className="nm">生效中</span>
            <span className="ct tabular-nums">{activeSubs.length}</span>
          </div>
          <div className="sb-g-sep" />
          <GroupList
            groups={groups}
            subs={activeSubs}
            sel={query ? null : typeof sel === "number" ? sel : null}
            editing={editingGroup}
            confirm={confirmGroup}
            leaving={leaving.group ?? null}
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
                placeholder="分组名称"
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
              {I.plus}新建分组
            </button>
          )}
          <div className="sb-g-sep" />
          <div className={`sb-g-row voided-nav ${sel === "voided" && !query ? "on" : ""}`} onClick={() => (setSel("voided"), setQ(""))}>
            <Ban size={12} className="shrink-0 text-text-3" />
            <span className="nm">已作废</span>
            <span className="ct tabular-nums">{voidedSubs.length}</span>
          </div>
        </div>

        <div className="sb-m-items">
          <div className="sb-m-title">
            <b>{query ? `搜索「${q.trim()}」` : sel === "voided" ? "已作废订阅" : (selGroup?.name ?? "生效中的订阅")}</b>
            <span className="tabular-nums">
              {sel === "voided"
                ? `${list.length} 项 · 不计费`
                : `${list.length} 项${activeSum > 0 ? ` · 每月约 ${yuan(activeSum)}` : ""}`}
            </span>
          </div>
          {list.map((s) => {
            const isVoided = !!s.voided;
            const d = diffDays(s.due_date, today);
            const g = groups.find((x) => x.id === s.group_id);
            const confirming = confirmItem === s.id;
            return (
              <div
                key={s.id}
                className={`sb-i-row ${isVoided ? "voided" : ""} ${confirming ? "confirm" : ""} ${leaving.sub === s.id ? "leaving" : ""}`}
                onClick={() => !confirming && onEdit(s, null)}
              >
                <div className="sb-i-logo">
                  <Logo src={s.logo} name={s.name} size={28} radius={7} pad={4} />
                </div>
                <div className="nm">
                  <b>{hl(s.name)}</b>
                  <span>
                    {showGroupName && g ? `${g.name}　` : ""}
                    {hl(s.domain)}
                  </span>
                </div>
                <div className="amt tabular-nums">
                  {cycleWord(s.cycle)} {price(s.amount, s.currency)}
                  {s.currency !== "CNY" && <small>约 {yuan(toCny(s.amount, s.currency, rates))}</small>}
                </div>
                <div className="dt tabular-nums" style={{ color: isVoided ? undefined : inkOf(level(d)) }}>
                  {isVoided ? <span className="sb-void-pill">已作废</span> : md(parse(s.due_date))}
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
                  <button type="button" className="sb-icon-btn edit" title="编辑" onClick={() => onEdit(s, null)}>
                    {I.edit}
                  </button>
                  <Morph
                    active={confirming}
                    className="trash"
                    title="删除"
                    padIdle={6}
                    padActive={10}
                    idle={I.del}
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
          {!list.length && (
            <div className="sb-m-empty">
              {query ? "没有找到匹配的订阅" : sel === "voided" ? "还没有作废的订阅" : "这个分组还没有生效中的订阅"}
            </div>
          )}
          {!query && sel !== "voided" && (
            <button type="button" className="sb-i-add" onClick={() => onEdit(null, selGroup?.id ?? null)}>
              <i>
                <svg viewBox="0 0 12 12" width="12" height="12">
                  <path d="M6 1.5v9M1.5 6h9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </i>
              添加订阅{selGroup ? `到「${selGroup.name}」` : ""}
            </button>
          )}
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

const STEP = 36; // 分组行高 34 + 间距 2
const COLORS = [1, 2, 3, 4, 5, 6];

interface GLProps {
  leaving: number | null;
  groups: Group[];
  subs: Sub[];
  sel: number | null;
  editing: number | null;
  confirm: number | null;
  onSelect: (id: number) => void;
  onEdit: (id: number) => void;
  onConfirm: (id: number | null) => void;
  onDelete: (g: Group) => void;
}

/** 分组列表：按住拖动排序（松手前先滑到目标位置，再换顺序，首尾帧一致）；铅笔展开编辑面板 */
function GroupList({ groups, subs, sel, editing, confirm, leaving, onSelect, onEdit, onConfirm, onDelete }: GLProps) {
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
        return (
          <div key={g.id} data-gid={g.id}>
            <div
              className={`sb-g-row ${sel === g.id ? "on" : ""} ${dragging ? "dragging" : ""} ${open ? "editing" : ""} ${leaving === g.id ? "leaving" : ""}`}
              style={{
                transform: `translateY(${offset(i, g.id)}px)`,
                transition: drag && (!dragging || drag.settle) ? "transform 0.2s var(--sb-ease), background 0.2s, box-shadow 0.2s" : drag ? "none" : undefined,
              }}
              onPointerDown={(e) => down(e, g.id, i)}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={() => ((start.current = null), setDrag(null))}
            >
              <span className="dot" style={{ background: `var(--series-${g.color})` }} />
              <span className="nm">{g.name}</span>
              <span className="end">
                <span className="ct tabular-nums">{n}</span>
                <button type="button" className="sb-icon-btn edit" title="编辑分组" onClick={() => onEdit(g.id)}>
                  {I.edit}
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

function GroupEditor({ open, g, count, confirming, onConfirm, onDelete, onDone }: {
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
  // 点面板以外的地方 = 保存并收起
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
        <Morph active={confirming} className="done" padIdle={10} padActive={10} idle="完成" confirm="取消" onClick={() => (confirming ? onConfirm(false) : onDone())} />
      </div>
    </div>
  );
}
