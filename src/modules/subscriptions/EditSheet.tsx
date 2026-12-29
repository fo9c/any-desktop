// 添加 / 编辑订阅（单条订阅管理详情）：粘贴网址自动抓图标与名称；支持查看周期进度与续费历史、回退一期、提前续费、一键作废/恢复与删除。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Ban, RotateCcw, Trash2, X } from "lucide-react";
import Sheet from "./Sheet";
import Logo from "./Logo";
import Morph from "./Morph";
import { api, reload } from "./api";
import { CURRENCIES, CYCLES, WEEK, addCycle, cyclePct, diffDays, firstDue, md, parse, periodIndex, price, say, toCny, toDomain, yuan } from "./logic";
import type { Group, Payment, Sub } from "./types";

const KNOWN: Record<string, string> = {
  "cursor.com": "Cursor Pro", "claude.ai": "Claude Pro", "anthropic.com": "Claude Pro", "openai.com": "ChatGPT Plus", "chatgpt.com": "ChatGPT Plus",
  "x.com": "X Premium", "github.com": "GitHub Copilot", "midjourney.com": "Midjourney", "notion.so": "Notion", "figma.com": "Figma",
  "raycast.com": "Raycast Pro", "perplexity.ai": "Perplexity Pro", "gemini.google.com": "Gemini Advanced", "icloud.com": "iCloud+",
  "vultr.com": "Vultr", "digitalocean.com": "DigitalOcean", "spotify.com": "Spotify", "1password.com": "1Password", "setapp.com": "Setapp",
};

interface Props {
  open: boolean;
  editing: Sub | null;
  defaultGroup: number | null;
  groups: Group[];
  rates: Record<string, number>;
  today: string;
  onClose: () => void;
  onSaved: () => void;
}

export default function EditSheet({ open, editing, defaultGroup, groups, rates, today, onClose, onSaved }: Props) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [domain, setDomain] = useState("");
  const [logo, setLogo] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [group, setGroup] = useState<string>("");
  const [newGroup, setNewGroup] = useState("");
  const [cur, setCur] = useState("CNY");
  const [amt, setAmt] = useState("");
  const [cycle, setCycle] = useState(1);
  const [start, setStart] = useState(today);
  const [saving, setSaving] = useState(false);
  // 详情里「回退一期 / 提前续费 / 作废」立刻生效
  const [baseDue, setBaseDue] = useState("");
  const [voided, setVoided] = useState(false);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const urlRef = useRef<HTMLInputElement>(null);
  const newGroupRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  // 每次打开按编辑对象重置
  useEffect(() => {
    if (!open) return;
    const e = editing;
    setUrl(e ? e.domain : "");
    setName(e ? e.name : "");
    setNameTouched(!!e);
    setDomain(e && e.logo ? e.domain : "");
    setLogo(e ? e.logo : null);
    setLoading(false);
    setGroup(String(e ? e.group_id : (defaultGroup ?? groups[0]?.id ?? "__new")));
    setNewGroup("");
    setCur(e ? e.currency : "CNY");
    setAmt(e ? String(e.amount) : "");
    setCycle(e ? e.cycle : 1);
    setStart(e ? e.start_date : today);
    setSaving(false);
    setBaseDue(e ? e.due_date : "");
    setVoided(!!e?.voided);
    setConfirmDel(false);
    setPayments([]);
    if (e) api.payments(e.id).then(setPayments).catch(() => {});
    seq.current++;
    if (!e) window.setTimeout(() => urlRef.current?.focus(), 200);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing]);

  useEffect(() => {
    if (group === "__new") window.setTimeout(() => newGroupRef.current?.focus(), 50);
  }, [group]);

  // 输入网址：停顿 450ms 后抓图标
  useEffect(() => {
    if (!open) return;
    const d = toDomain(url);
    if (!d) {
      if (!editing) {
        setDomain("");
        setLogo(null);
      }
      setLoading(false);
      return;
    }
    if (d === domain) return;
    const my = ++seq.current;
    const t = window.setTimeout(async () => {
      setDomain(d);
      setLogo(null);
      setLoading(true);
      const r = await api.fetchLogo(d).catch(() => null);
      if (my !== seq.current) return;
      setLoading(false);
      setLogo(r?.logo ?? null);
      if (!nameTouched) setName(KNOWN[d] ?? r?.site_name ?? d.split(".")[0].replace(/^./, (c) => c.toUpperCase()));
    }, 450);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, open]);

  const amount = parseFloat(amt);
  const keepDue = editing && editing.cycle === cycle && editing.start_date === start;
  const due = keepDue ? baseDue : firstDue(start || today, cycle, today);
  const dd = diffDays(due, today);
  const canSave = !!domain && !loading && amount > 0 && (group !== "__new" || newGroup.trim()) && !saving;

  async function save() {
    if (!canSave) return;
    setSaving(true);
    try {
      let gid = Number(group);
      if (group === "__new") gid = (await api.saveGroup(newGroup.trim())).id;
      await api.save({
        id: editing?.id,
        group_id: gid,
        name: name.trim() || domain,
        domain,
        logo,
        amount,
        currency: cur,
        cycle,
        start_date: start,
        due_date: due,
      });
      onSaved();
      onClose();
    } catch {
      setSaving(false);
    }
  }

  async function act(fn: () => Promise<unknown>) {
    if (!editing || busy) return;
    setBusy(true);
    try {
      const r = await fn();
      const nd = typeof r === "string" ? r : (r as { due_date?: string })?.due_date;
      if (nd) setBaseDue(nd);
      setPayments(await api.payments(editing.id));
      await reload();
    } catch {
      /* 已经是第一期等：按钮本身已置灰，不再提示 */
    }
    setBusy(false);
  }

  async function toggleVoid() {
    if (!editing || busy) return;
    setBusy(true);
    setConfirmDel(false);
    try {
      const next = !voided;
      await api.setVoided(editing.id, next);
      setVoided(next);
      await reload();
    } catch {
      /* ignore */
    }
    setBusy(false);
  }

  async function removeThis() {
    if (!editing || busy) return;
    setBusy(true);
    try {
      await api.remove(editing.id);
      await reload();
      onClose();
    } catch {
      setBusy(false);
    }
  }

  const live = editing ? { ...editing, due_date: baseDue || editing.due_date, voided } : null;
  const period = live ? periodIndex(live) : 0;
  const canBack = !!live && !voided && addCycle(live.due_date, -live.cycle, parse(live.start_date).getDate()) > live.start_date;

  return (
    <Sheet open={open} onClose={onClose} className="sb-edit" layer={70}>
      <div className="sb-e-head" onClick={() => confirmDel && setConfirmDel(false)}>
        <div className="sb-e-title">
          <h3>{editing ? "管理订阅" : "添加订阅"}</h3>
          {editing && (
            <span className={`sb-status-chip ${voided ? "voided" : "active"}`}>
              {voided ? "已作废" : "生效中"}
            </span>
          )}
        </div>
        <button type="button" className="sb-icon-btn" title="关闭" aria-label="关闭" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      <AnimatePresence initial={false}>
        {editing && voided && (
          <motion.div
            key="voided-banner"
            initial={{ opacity: 0, height: 0, marginBottom: 0 }}
            animate={{ opacity: 1, height: "auto", marginBottom: 14 }}
            exit={{ opacity: 0, height: 0, marginBottom: 0 }}
            transition={{ duration: 0.2, ease: [0.2, 0, 0, 1] }}
            style={{ overflow: "hidden" }}
          >
            <div className="sb-voided-banner" style={{ marginBottom: 0 }}>
              <div className="txt">
                <Ban size={14} />
                <span>已作废，不计入月/年费用，也不会触发续费提醒</span>
              </div>
              <button type="button" className="sb-btn" disabled={busy} onClick={() => void toggleVoid()}>
                <RotateCcw size={12} />
                恢复启用
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="sb-urlbox" onClick={() => confirmDel && setConfirmDel(false)}>
        <div className={`sb-slot ${loading ? "loading" : ""} ${voided ? "voided" : ""}`}>
          <div className="spin" />
          <div className={`layer ${domain && !loading ? "in" : ""}`}>
            {domain && !loading && <Logo key={logo ?? domain} src={logo} name={name || domain} size={56} radius={14} pad={10} />}
          </div>
        </div>
        <div className="fields">
          <input ref={urlRef} className="sb-in-url" placeholder="粘贴网址，如 cursor.com" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
          <input
            className="sb-in-name"
            placeholder="名称会自动识别"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameTouched(true);
            }}
          />
        </div>
      </div>

      {live && keepDue && (
        <div className={`sb-period ${voided ? "voided" : ""}`}>
          <div className="top">
            <div>
              <b className="tabular-nums">{voided ? `历史记录（曾至第 ${period} 期）` : `第 ${period} 期`}</b>
              <span className="tabular-nums">
                {md(parse(addCycle(live.due_date, -live.cycle, parse(live.start_date).getDate())))} – {md(parse(live.due_date))}
              </span>
            </div>
            {!voided && (
              <div className="acts">
                <button type="button" className="sb-btn" disabled={!canBack || busy} style={{ color: canBack ? undefined : "var(--text-3)" }} onClick={() => act(() => api.stepBack(live.id))}>
                  回退一期
                </button>
                <button type="button" className="sb-btn" disabled={busy} onClick={() => act(() => api.markPaid(live.id))}>
                  提前续费
                </button>
              </div>
            )}
          </div>
          {!voided && (
            <div className="sb-bar">
              <i style={{ width: `${cyclePct(live, today)}%` }} />
            </div>
          )}
          <div className="hist">
            {payments.length === 0 ? (
              <span className="none">还没有续费记录</span>
            ) : (
              payments.map((p) => (
                <div key={p.id} className="row tabular-nums">
                  <span>{md(new Date(p.paid_ts))} 记了一笔</span>
                  <span className="amt">{price(p.amount, p.currency)}</span>
                  <span className="for">付的是 {md(parse(p.due_date))} 到期的那一期</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      <div className="sb-form" onClick={() => confirmDel && setConfirmDel(false)}>
        <label>分组</label>
        <div className="sb-pair">
          {group === "__new" ? (
            <input
              ref={newGroupRef}
              className="sb-field"
              placeholder="新分组名称"
              value={newGroup}
              onChange={(e) => setNewGroup(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && groups.length) {
                  e.stopPropagation();
                  setGroup(String(groups[0].id));
                }
              }}
            />
          ) : (
            <select className="sb-field" value={group} onChange={(e) => setGroup(e.target.value)}>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
              <option value="__new">新建分组…</option>
            </select>
          )}
          <label>金额</label>
          <div className="sb-money">
            <select className="sb-field" value={cur} onChange={(e) => setCur(e.target.value)}>
              {Object.entries(CURRENCIES).map(([k, v]) => (
                <option key={k} value={k}>
                  {k} {v}
                </option>
              ))}
            </select>
            <input className="sb-field amt tabular-nums" inputMode="decimal" placeholder="0" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^\d.]/g, ""))} />
            <span className="cny tabular-nums">{cur !== "CNY" && amount > 0 ? `约 ${yuan(toCny(amount, cur, rates))}` : ""}</span>
          </div>
        </div>

        <label>周期</label>
        <Segmented value={cycle} onChange={setCycle} />

        <label>开始日期</label>
        <input className="sb-field tabular-nums" type="date" value={start} max="2100-12-31" onChange={(e) => setStart(e.target.value)} />
        <div className="sb-hint">
          {voided ? (
            "恢复启用后将继续按以上周期提醒续费"
          ) : (
            <>
              {editing ? "这一期" : "第一次续费在"} <em className="tabular-nums">{md(parse(due))}</em> {WEEK[parse(due).getDay()]}
              {editing ? " 到期" : ""}，{say(dd)}
            </>
          )}
        </div>
      </div>

      <div className="sb-foot">
        {editing ? (
          <div className="sb-foot-left">
            <button
              type="button"
              className={`sb-btn ${voided ? "" : "void-act"}`}
              disabled={busy}
              onClick={() => void toggleVoid()}
              title={voided ? "恢复计费与提醒" : "封号或不再续约时作废，不计费但保留历史记录"}
            >
              {voided ? <RotateCcw size={13} /> : <Ban size={13} />}
              {voided ? "恢复启用" : "作废订阅"}
            </button>
            <Morph
              active={confirmDel}
              className="trash"
              title="彻底删除"
              padIdle={7}
              padActive={12}
              idle={<Trash2 size={14} />}
              confirm="确认删除"
              onClick={(e) => {
                e.stopPropagation();
                if (confirmDel) void removeThis();
                else setConfirmDel(true);
              }}
            />
          </div>
        ) : (
          <span />
        )}
        <div className="sb-foot-right">
          <button type="button" className="sb-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="sb-btn primary" disabled={!canSave} style={{ opacity: 1, color: canSave ? undefined : "var(--text-3)" }} onClick={save}>
            {editing ? "保存" : "添加"}
          </button>
        </div>
      </div>
    </Sheet>
  );
}

function Segmented({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const on = ref.current?.querySelector<HTMLButtonElement>("button.on");
    if (on) setThumb({ left: on.offsetLeft, width: on.offsetWidth });
  }, [value]);
  return (
    <div ref={ref} className="sb-seg">
      {thumb && <span className="thumb" style={thumb} />}
      {CYCLES.map((c) => (
        <button key={c.v} type="button" className={value === c.v ? "on" : ""} onClick={() => onChange(c.v)}>
          {c.label}
        </button>
      ))}
    </div>
  );
}
