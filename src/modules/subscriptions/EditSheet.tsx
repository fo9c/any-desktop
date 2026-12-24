// 添加 / 编辑订阅（编辑时就是订阅详情：还能看第几期、续费记录、回退一期）：粘贴网址 → 抓图标、识别名称；分组下拉和金额同一行；外币实时换算人民币；下方算出第一次续费日。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Sheet from "./Sheet";
import Logo from "./Logo";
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
  // 详情里「回退一期 / 提前续费」立刻生效，这里跟着记当前到期日
  const [baseDue, setBaseDue] = useState("");
  const [payments, setPayments] = useState<Payment[]>([]);
  const [busy, setBusy] = useState(false);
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
    // 编辑一个还没有图标的订阅时重新抓一次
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
  const live = editing ? { ...editing, due_date: baseDue || editing.due_date } : null;
  const period = live ? periodIndex(live) : 0;
  const canBack = !!live && addCycle(live.due_date, -live.cycle, parse(live.start_date).getDate()) > live.start_date;

  return (
    <Sheet open={open} onClose={onClose} className="sb-edit" layer={70}>
      <div className="sb-urlbox">
        <div className={`sb-slot ${loading ? "loading" : ""}`}>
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
        <div className="sb-period">
          <div className="top">
            <div>
              <b className="tabular-nums">第 {period} 期</b>
              <span className="tabular-nums">
                {md(parse(addCycle(live.due_date, -live.cycle, parse(live.start_date).getDate())))} – {md(parse(live.due_date))}
              </span>
            </div>
            <div className="acts">
              <button type="button" className="sb-btn" disabled={!canBack || busy} style={{ color: canBack ? undefined : "var(--text-3)" }} onClick={() => act(() => api.stepBack(live.id))}>
                回退一期
              </button>
              <button type="button" className="sb-btn" disabled={busy} onClick={() => act(() => api.markPaid(live.id))}>
                提前续费
              </button>
            </div>
          </div>
          <div className="sb-bar">
            <i style={{ width: `${cyclePct(live, today)}%` }} />
          </div>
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

      <div className="sb-form">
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
          {editing ? "这一期" : "第一次续费在"} <em className="tabular-nums">{md(parse(due))}</em> {WEEK[parse(due).getDay()]}{editing ? " 到期" : ""}，{say(dd)}
        </div>
      </div>

      <div className="sb-foot">
        <button type="button" className="sb-btn" onClick={onClose}>
          取消
        </button>
        <button type="button" className="sb-btn primary" disabled={!canSave} style={{ opacity: 1, color: canSave ? undefined : "var(--text-3)" }} onClick={save}>
          {editing ? "保存" : "添加"}
        </button>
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
