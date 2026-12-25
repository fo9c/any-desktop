// 账号台账：左边是各平台账号（随页面滚动），右边吸顶的是邮箱和手机号；悬停一行，用虚线连到它绑定的邮箱 / 手机号，点开是可直接编辑的详情卡片。
// 特殊摆放页面（用户 2026-12-03 指定版式），只守外框（DESIGN.md §7）。
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { AtSign, Check, KeyRound, Mail, Plus, Search, Smartphone, User, X } from "lucide-react";
import { BrandMark, brandColor, brandOf } from "./brands";
import { PageTitle, SyncBadge } from "../../ui";
import { useOnPageActivate, usePageActive } from "../../lib/pageActive";
import { smoothScrollTo } from "../../lib/motion";
import type { ModuleDef } from "../../core/types";
import Logo from "../subscriptions/Logo";
import { api, familyOf, type Account, groupsOf, IDENT_KINDS, kindLabel, orderIdents, phoneParts, reload, todoColor, UNGROUPED, useLedger, type Ident } from "./api";
import Card, { type Target } from "./Card";
import { Wires, type Spec } from "./wires";
import "./ledger.css";

type Focus = { k: "a" | "i"; id: number } | null;

/** 条目的颜色：社交账号认得出平台时用品牌色，其余用分类色 */
export const identColor = (i: Pick<Ident, "color"> & Partial<Pick<Ident, "kind" | "platform">>) => {
  const b = i.kind === "social" ? brandOf(i.platform) : undefined;
  return b ? brandColor(b) : `var(--series-${i.color})`;
};

/** 圆环图标。kind / platform 传了就以它们为准（卡片里边改边换），否则取 ident 的 */
export function IdentIcon({ ident, kind, platform }: { ident?: Ident; kind?: Ident["kind"]; platform?: string }) {
  const k = kind ?? ident?.kind ?? "email";
  const plat = platform ?? ident?.platform ?? "";
  const brand = k === "social" ? brandOf(plat) : undefined;
  const color = brand ? brandColor(brand) : ident ? identColor(ident) : "var(--text-2)";
  return (
    <span className="lg-ring" style={{ color }}>
      {k === "phone" ? (
        <Smartphone strokeWidth={1.8} />
      ) : k !== "social" ? (
        <Mail strokeWidth={1.8} />
      ) : brand ? (
        <BrandMark brand={brand} size={14} />
      ) : plat.trim() ? (
        // 认不出的平台：取平台名第一个字
        <span className="ch">{[...plat.trim()][0].toUpperCase()}</span>
      ) : (
        <AtSign strokeWidth={1.8} />
      )}
    </span>
  );
}

/** 邮箱原样；手机号按 3-4-4 分段，段间距用 CSS 留白而不是空格字符，选中复制出来是连续数字 */
export function IdentValue({ ident }: { ident: Pick<Ident, "kind" | "value"> }) {
  const parts = ident.kind === "phone" ? phoneParts(ident.value) : null;
  if (!parts) return <>{ident.value}</>;
  return (
    <span className="lg-ph">
      {parts.map((p, n) => (
        <span key={n}>{p}</span>
      ))}
    </span>
  );
}

/** 右栏第二行：备注；社交账号带上平台 */
const identSub = (i: Ident) => {
  if (i.kind === "social") return [i.platform, i.note].filter(Boolean).join(" · ") || "社交账号";
  return i.note || (i.parent_id != null ? "别名" : kindLabel(i.kind));
};

let keySeq = 0;

export default function LedgerView({ module }: { module: ModuleDef }) {
  const { accounts, idents, loaded } = useLedger();
  const active = usePageActive();
  useOnPageActivate(() => reload().catch(() => {}));

  const [hover, setHover] = useState<Focus>(null);
  const [pin, setPin] = useState<Target | null>(null);
  const [query, setQuery] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);
  const focus: Focus = pin ? (pin.id != null ? { k: pin.k, id: pin.id } : null) : hover;

  const quickCopy = useCallback((key: string, text: string) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedKey(null), 1500);
  }, []);
  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  // 页面切走时收起卡片和连线（卡片挂在 body 上，不收会盖到别的页面）
  useEffect(() => {
    if (!active) {
      setPin(null);
      setHover(null);
    }
  }, [active]);

  const rel = useMemo(() => {
    const acc = new Set<number>();
    const ids = new Set<number>();
    const parentOf = (id: number) => idents.find((i) => i.id === id)?.parent_id;
    if (focus?.k === "a")
      accounts.find((a) => a.id === focus.id)?.links.forEach((i) => {
        ids.add(i);
        const p = parentOf(i);
        if (p != null) ids.add(p);
      });
    if (focus?.k === "i") {
      // 主地址：连同别名一起算；别名：只算自己，主地址跟着亮
      const fam = familyOf(idents, focus.id);
      fam.forEach((i) => ids.add(i));
      const p = parentOf(focus.id);
      if (p != null) ids.add(p);
      accounts.forEach((a) => a.links.some((l) => fam.includes(l)) && acc.add(a.id));
    }
    return { acc, ids };
  }, [focus?.k, focus?.id, accounts, idents]);

  const identById = useMemo(() => new Map(idents.map((i) => [i.id, i])), [idents]);
  /** 主地址的数字含别名上的账号 */
  const useCount = useMemo(() => {
    const m = new Map<number, number>();
    for (const i of idents) {
      const fam = familyOf(idents, i.id);
      m.set(i.id, accounts.filter((a) => a.links.some((l) => fam.includes(l))).length);
    }
    return m;
  }, [accounts, idents]);

  // ---------- 连线 ----------
  const stageRef = useRef<HTMLDivElement>(null);
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const edgeTop = useRef<HTMLDivElement>(null);
  const edgeBottom = useRef<HTMLDivElement>(null);
  const wires = useRef<Wires | null>(null);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const dataRef = useRef({ accounts, identById, idents });
  dataRef.current = { accounts, identById, idents };

  const draw = useCallback(() => {
    const stage = stageRef.current;
    const svg = svgRef.current;
    const left = leftRef.current;
    if (!stage || !svg || !left) return;
    wires.current ??= new Wires(svg);
    const f = focusRef.current;
    const { accounts, identById, idents } = dataRef.current;
    const s = stage.getBoundingClientRect();
    const lr = left.getBoundingClientRect();
    // 左右两栏各自滚动：左栏可见范围决定哪些账号算「上方 / 下方」，右栏把滚出去的条目钉在栏边上
    const top = lr.top + 8;
    const bottom = lr.bottom - 8;
    const rr = rightRef.current?.getBoundingClientRect();
    const rowA = (id: number) => stage.querySelector<HTMLElement>(`[data-a="${id}"]`);
    const rowI = (id: number) => stage.querySelector<HTMLElement>(`[data-i="${id}"]`);
    const cy = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.top + r.height / 2;
    };
    const L = (el: Element): [number, number] => [lr.right - s.left - 6, cy(el) - s.top];
    const R = (el: Element): [number, number] => {
      const y = rr ? Math.max(rr.top + 8, Math.min(cy(el), rr.bottom - 8)) : cy(el);
      // 别名行：线直接接到别名自己的小圆环上（见 toRing），不在行边缘再画一个点
      const br = el.querySelector(".lg-branch")?.getBoundingClientRect();
      return [(br ? br.left + 14 : el.getBoundingClientRect().left + 6) - s.left, y - s.top];
    };
    const next = new Map<string, Spec>();
    const above: number[] = [];
    const below: number[] = [];
    let color = "";

    if (f?.k === "a") {
      const a = accounts.find((x) => x.id === f.id);
      const el = rowA(f.id);
      if (a && el)
        for (const i of a.links) {
          const t = rowI(i);
          const ident = identById.get(i);
          if (t && ident) next.set(`i${i}`, { color: identColor(ident), backup: a.backups.includes(i), from: L(el), to: R(t), toRing: ident.parent_id != null });
        }
    } else if (f?.k === "i") {
      const t = rowI(f.id);
      const ident = identById.get(f.id);
      if (t && ident) {
        color = identColor(ident);
        const fam = familyOf(idents, f.id);
        for (const a of accounts) {
          // 连到这个账号实际绑的那个地址（主地址或某个别名）
          const hit = a.links.find((l) => fam.includes(l));
          if (hit == null) continue;
          const el = rowA(a.id);
          const to = rowI(hit) ?? t;
          if (!el) continue;
          const y = cy(el);
          if (y < top) above.push(a.id);
          else if (y > bottom) below.push(a.id);
          else next.set(`a${a.id}`, { color, backup: a.backups.includes(hit), reverse: true, from: L(el), to: R(to), toRing: identById.get(hit)?.parent_id != null });
        }
        const pill = (el: HTMLDivElement | null, ids: number[], label: string, y: number, key: string) => {
          if (!el) return;
          el.classList.toggle("on", ids.length > 0);
          if (!ids.length) return;
          el.textContent = `${label} ${ids.length} 个`;
          el.dataset.target = String(label.startsWith("↑") ? ids[ids.length - 1] : ids[0]);
          el.style.top = `${y}px`;
          el.style.left = `${lr.right - el.offsetWidth - 12}px`;
          const pr = el.getBoundingClientRect();
          next.set(key, { color, weak: true, reverse: true, from: [pr.right - s.left, pr.top + pr.height / 2 - s.top], to: R(t) });
        };
        pill(edgeTop.current, above, "↑ 上方", top, "edge-top");
        pill(edgeBottom.current, below, "↓ 下方", bottom - 24, "edge-bottom");
      }
    }
    if (!above.length) edgeTop.current?.classList.remove("on");
    if (!below.length) edgeBottom.current?.classList.remove("on");
    wires.current.sync(next);
  }, []);

  useLayoutEffect(draw, [draw, focus?.k, focus?.id, accounts, idents]);
  useEffect(() => {
    const stage = stageRef.current;
    const cols = [leftRef.current, rightRef.current].filter((c): c is HTMLDivElement => !!c);
    if (!stage) return;
    let raf = 0;
    const tick = () => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), draw()));
    };
    cols.forEach((c) => c.addEventListener("scroll", tick, { passive: true }));
    const ro = new ResizeObserver(tick);
    ro.observe(stage);
    return () => {
      cols.forEach((c) => c.removeEventListener("scroll", tick));
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [draw]);

  // ---------- 悬停与点击 ----------
  const leaveT = useRef(0);
  const enter = (f: NonNullable<Focus>) => {
    window.clearTimeout(leaveT.current);
    if (hover?.k !== f.k || hover.id !== f.id) setHover(f);
  };
  const leave = () => {
    window.clearTimeout(leaveT.current);
    leaveT.current = window.setTimeout(() => setHover(null), 80);
  };
  const open = (t: Omit<Target, "key">) => {
    if (pin && t.id != null && pin.k === t.k && pin.id === t.id) return setPin(null);
    setPin({ ...t, key: ++keySeq });
  };
  const jump = (el: HTMLElement | null) => {
    const id = el?.dataset.target;
    const row = id && stageRef.current?.querySelector<HTMLElement>(`[data-a="${id}"]`);
    const scroller = leftRef.current;
    if (!row || !scroller) return;
    const r = row.getBoundingClientRect();
    const v = scroller.getBoundingClientRect();
    smoothScrollTo(scroller, scroller.scrollTop + r.top - v.top - v.height / 2);
  };

  // ---------- 拖动排序（实时让位） ----------
  // 拖动中：副本跟手（DOM），列表按落点实时重排（只在落点变化时重渲染，行用 layout 动画让位）；松手写回。
  // 左栏可跨分组；右栏邮箱、手机号各自排，别名跟着主地址一起走。
  type AItem = { id: number; group: string };
  const [prevA, setPrevA] = useState<AItem[] | null>(null);
  const [prevI, setPrevI] = useState<number[] | null>(null);
  const prevARef = useRef(prevA);
  prevARef.current = prevA;
  const prevIRef = useRef(prevI);
  prevIRef.current = prevI;
  const [dragId, setDragId] = useState<string | null>(null); // "a12" / "i5"（右栏为主地址 id）
  const dragged = useRef(false);

  const accById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const viewAccounts = useMemo(
    () => (prevA ? prevA.flatMap((it) => (accById.has(it.id) ? [{ ...accById.get(it.id)!, group: it.group }] : [])) : accounts),
    [prevA, accounts, accById],
  );
  const viewIdents = useMemo(() => (prevI ? prevI.flatMap((id) => (identById.has(id) ? [identById.get(id)!] : [])) : idents), [prevI, idents, identById]);
  const flatA = (list: { id: number; group: string }[]): AItem[] =>
    groupsOf(list as Account[]).flatMap((g) => list.filter((a) => a.group === g).map((a) => ({ id: a.id, group: a.group })));
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);

  /** 行在不含 transform 的排版里的纵向位置（让位动画进行中也稳定，避免来回跳） */
  const layoutBox = (row: HTMLElement) => {
    const col = row.closest<HTMLElement>(".lg-col")!;
    const top = col.getBoundingClientRect().top + row.offsetTop - col.scrollTop;
    return { top, mid: top + row.offsetHeight / 2, left: col.getBoundingClientRect().left + row.offsetLeft };
  };

  const runDrag = (
    e: React.PointerEvent<HTMLElement>,
    o: { key: string; rows: () => HTMLElement[]; col: HTMLElement; locate: (y: number) => void; commit: () => void; ghostClass?: string },
  ) => {
    if (e.button !== 0) return;
    const sx = e.clientX;
    const sy = e.clientY;
    let y = sy;
    let ghost: HTMLElement | null = null;
    let raf = 0;
    let vy = 0;
    const col = o.col;
    const tick = () => {
      raf = 0;
      if (!vy) return;
      col.scrollTop += vy;
      o.locate(y);
      raf = requestAnimationFrame(tick);
    };
    const move = (ev: PointerEvent) => {
      y = ev.clientY;
      if (!ghost) {
        if (Math.hypot(ev.clientX - sx, y - sy) < 5) return;
        const rows = o.rows();
        if (!rows.length) return;
        const r = rows[0].getBoundingClientRect();
        ghost = document.createElement("div");
        ghost.className = o.ghostClass ? `lg-ghost ${o.ghostClass}` : "lg-ghost";
        for (const row of rows) {
          const c = row.cloneNode(true) as HTMLElement;
          c.classList.remove("self", "rel", "lg-dragging");
          c.style.transform = "";
          ghost.appendChild(c);
        }
        Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px` });
        document.body.appendChild(ghost);
        document.body.classList.add("lg-grabbing");
        dragged.current = true;
        setPin(null);
        setHover(null);
        setDragId(o.key);
      }
      ghost.style.transform = `translate(${ev.clientX - sx}px, ${y - sy}px)`;
      const v = col.getBoundingClientRect();
      vy = y < v.top + 48 ? -Math.ceil((v.top + 48 - y) / 6) : y > v.bottom - 48 ? Math.ceil((y - v.bottom + 48) / 6) : 0;
      if (vy && !raf) raf = requestAnimationFrame(tick);
      o.locate(y);
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      cancelAnimationFrame(raf);
      if (!ghost) return;
      const g = ghost;
      document.body.classList.remove("lg-grabbing");
      window.setTimeout(() => (dragged.current = false), 0);
      o.commit();
      // 副本落回占位的位置再撤掉（首尾帧和静止状态一致，不跳）；用定时器不用 rAF，窗口在后台时 rAF 会停，副本会卡住
      window.setTimeout(() => {
        const first = o.rows()[0];
        // 占位行淡回不透明要 --dur-mid，副本等它淡完再撤，中间没有空帧
        const finish = () => {
          setDragId(null);
          window.setTimeout(() => g.remove(), 260);
        };
        if (!first) return finish();
        const b = layoutBox(first);
        g.classList.add("land");
        g.style.transform = `translate(${b.left - parseFloat(g.style.left)}px, ${b.top - parseFloat(g.style.top)}px)`;
        window.setTimeout(finish, 230);
      }, 16);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  const dragAccount = (e: React.PointerEvent<HTMLElement>, id: number) => {
    const col = leftRef.current;
    if (!col) return;
    const base = flatA(accounts);
    runDrag(e, {
      key: `a${id}`,
      col,
      rows: () => [...col.querySelectorAll<HTMLElement>(`[data-a="${id}"]`)],
      locate: (y) => {
        let best: HTMLElement | null = null;
        let bestD = Infinity;
        for (const l of col.querySelectorAll<HTMLElement>("[data-g]")) {
          const r = l.getBoundingClientRect();
          const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
          if (d < bestD) [best, bestD] = [l, d];
        }
        if (!best) return;
        const group = best.dataset.g ?? "";
        let before: number | null = null;
        for (const r of best.querySelectorAll<HTMLElement>("[data-a]")) {
          if (r.dataset.a === String(id)) continue;
          if (y < layoutBox(r).mid) {
            before = Number(r.dataset.a);
            break;
          }
        }
        const cur = prevARef.current ?? base;
        const rest = cur.filter((a) => a.id !== id);
        let at = before != null ? rest.findIndex((a) => a.id === before) : -1;
        if (at < 0) {
          const last = rest.map((a) => a.group).lastIndexOf(group);
          at = last < 0 ? rest.length : last + 1;
        }
        const next = [...rest];
        next.splice(at, 0, { id, group });
        if (!same(next, cur)) setPrevA(next);
      },
      commit: () => {
        const p = prevARef.current;
        if (p && !same(p, base)) api.order(p).catch(() => {});
        setPrevA(null);
      },
    });
  };

  /** 拖分组标题：整组一起移动，「未分组」固定在最后 */
  const dragGroup = (e: React.PointerEvent<HTMLElement>, g: string) => {
    const col = leftRef.current;
    if (!col) return;
    const base = flatA(accounts);
    runDrag(e, {
      key: `g:${g}`,
      col,
      ghostClass: "grp",
      rows: () => [...col.querySelectorAll<HTMLElement>("[data-grp]")].filter((el) => el.dataset.grp === g),
      locate: (y) => {
        const cur = prevARef.current ?? base;
        const names = groupsOf(cur as Account[]).filter((n) => n && n !== g);
        let at = names.length;
        for (const el of col.querySelectorAll<HTMLElement>("[data-grp]")) {
          const n = el.dataset.grp ?? "";
          if (!n || n === g) continue;
          if (y < layoutBox(el).mid) {
            at = names.indexOf(n);
            break;
          }
        }
        names.splice(at, 0, g);
        if (cur.some((a) => !a.group)) names.push("");
        const next = names.flatMap((n) => cur.filter((a) => a.group === n));
        if (!same(next, cur)) setPrevA(next);
      },
      commit: () => {
        const p = prevARef.current;
        if (p && !same(p, base)) api.order(p).catch(() => {});
        setPrevA(null);
      },
    });
  };

  // 点分组标题改名：改的就是这组账号的分组字段，和已有分组重名即合并
  const [editG, setEditG] = useState<string | null>(null);
  const renameGroup = (old: string, raw: string | null) => {
    setEditG(null);
    const name = raw?.trim();
    if (!name || name === old) return;
    api.order(flatA(accounts).map((it) => (it.group === old ? { ...it, group: name } : it))).catch(() => {});
  };

  const dragIdent = (e: React.PointerEvent<HTMLElement>, ident: Ident) => {
    const col = rightRef.current;
    if (!col) return;
    const root = ident.parent_id ?? ident.id;
    const kind = ident.kind;
    const base = orderIdents(idents).map((i) => i.id);
    const fam = new Set([root, ...idents.filter((i) => i.parent_id === root).map((i) => i.id)]);
    runDrag(e, {
      key: `i${root}`,
      col,
      rows: () => [...col.querySelectorAll<HTMLElement>("[data-i]")].filter((r) => fam.has(Number(r.dataset.i))),
      locate: (y) => {
        const cur = prevIRef.current ?? base;
        // 同类的其他主地址，按位置找第一个在指针下方的，整组插到它前面
        let before: number | null = null;
        for (const r of col.querySelectorAll<HTMLElement>(`[data-k="${kind}"] [data-root]`)) {
          const id = Number(r.dataset.i);
          if (fam.has(id)) continue;
          if (y < layoutBox(r).mid) {
            before = id;
            break;
          }
        }
        const famIds = cur.filter((id) => fam.has(id));
        const rest = cur.filter((id) => !fam.has(id));
        let at = before != null ? rest.indexOf(before) : -1;
        if (at < 0) {
          // 放到同类最后一个之后
          const lastSame = rest.map((id) => identById.get(id)?.kind).lastIndexOf(kind);
          at = lastSame < 0 ? rest.length : lastSame + 1;
        }
        const next = [...rest];
        next.splice(at, 0, ...famIds);
        if (!same(next, cur)) setPrevI(next);
      },
      commit: () => {
        const p = prevIRef.current;
        if (p && !same(p, base)) api.orderIdents(p).catch(() => {});
        setPrevI(null);
      },
    });
  };

  // 行尾小圆点的顺序：邮箱、社交账号、手机号（手机号总在最后）；同类里主要在前、辅助在后；再按右栏的先后
  const rank = new Map(orderIdents(idents).map((i, n) => [i.id, n]));
  const KIND_DOT: Record<string, number> = { email: 0, social: 1, phone: 2 };
  const dotOrder = (links: number[], backups: number[]) =>
    [...links].sort((x, y) => {
      const k = (id: number) => [KIND_DOT[identById.get(id)?.kind ?? "email"] ?? 0, backups.includes(id) ? 1 : 0, rank.get(id) ?? 1e9];
      const [a, b] = [k(x), k(y)];
      return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    });

  const qNorm = query.trim().toLowerCase();
  const shownAccounts = useMemo(() => {
    if (!qNorm) return viewAccounts;
    return viewAccounts.filter((a) => {
      if (
        a.name.toLowerCase().includes(qNorm) ||
        a.username.toLowerCase().includes(qNorm) ||
        a.url.toLowerCase().includes(qNorm) ||
        a.group.toLowerCase().includes(qNorm) ||
        a.note.toLowerCase().includes(qNorm) ||
        a.todo.toLowerCase().includes(qNorm)
      ) {
        return true;
      }
      return a.links.some((id) => {
        const ident = identById.get(id);
        return (
          ident &&
          (ident.value.toLowerCase().includes(qNorm) ||
            ident.platform.toLowerCase().includes(qNorm) ||
            ident.note.toLowerCase().includes(qNorm))
        );
      });
    });
  }, [viewAccounts, qNorm, identById]);

  const groups = groupsOf(shownAccounts);
  const todos = accounts.filter((a) => a.todo).length;
  const ordered = orderIdents(viewIdents);

  const identSection = (title: string, list: Ident[], kind: Ident["kind"]) => (
    <section>
      <div className="lg-cap">{title}</div>
      <div className="lg-list" data-k={kind}>
        {list.map((i) => (
          <motion.div
            key={i.id}
            layout="position"
            transition={{ duration: 0.24, ease: [0.25, 0.1, 0.25, 1] }}
            data-i={i.id}
            data-root={i.parent_id == null ? "" : undefined}
            className={`lg-row ${i.parent_id != null ? "lg-sub" : ""} ${focus?.k === "i" && focus.id === i.id ? "self" : ""} ${rel.ids.has(i.id) ? "rel" : ""} ${dragId === `i${i.parent_id ?? i.id}` ? "lg-dragging" : ""}`}
            onMouseEnter={() => dragId == null && enter({ k: "i", id: i.id })}
            onMouseLeave={leave}
            onPointerDown={(e) => dragIdent(e, i)}
            onClick={(e) => !dragged.current && open({ k: "i", id: i.id, kind, anchor: e.currentTarget })}
          >
            {i.parent_id != null ? <span className="lg-branch" style={{ color: identColor(i) }} /> : <IdentIcon ident={i} />}
            <div className="tx">
              <div className="n">
                <IdentValue ident={i} />
              </div>
              <div className="s">{identSub(i)}</div>
            </div>
            <div className="meta">
              <span className="cnt tabular-nums">{useCount.get(i.id) ?? 0}</span>
            </div>
          </motion.div>
        ))}
        <button type="button" className="lg-row lg-add w-full text-left" onClick={(e) => open({ k: "i", id: null, kind, anchor: e.currentTarget })}>
          <span className="lg-ring">
            <Plus strokeWidth={2} />
          </span>
          <div className="tx">
            <div className="n">添加{kindLabel(kind)}</div>
          </div>
        </button>
      </div>
    </section>
  );

  return (
    // 整页不滚：标题固定，下面左右两栏各自滚动（用户 2026-12-03 定）
    <div className="absolute inset-0 flex flex-col px-gutter pt-page-header">
      <div className="flex min-h-0 max-w-page flex-1 flex-col gap-page-title">
        <div className="lg-head">
          <PageTitle>{module.title}</PageTitle>
          <SyncBadge />
          <span className="sum tabular-nums">
            {accounts.length} 个账号{todos ? <> · <b>{todos} 条提醒</b></> : null}
          </span>
          <button type="button" className="lg-btn lg-new" onClick={(e) => open({ k: "a", id: null, anchor: e.currentTarget })}>
            <svg viewBox="0 0 12 12">
              <path d="M6 1v10M1 6h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            添加账号
          </button>
        </div>

        <div ref={stageRef} className={`lg-stage ${focus ? "lg-focus" : ""}`} style={loaded ? undefined : { visibility: "hidden" }}>
          <div ref={leftRef} className="lg-left lg-col">
            {accounts.length > 0 && (
              <div className="lg-search">
                <Search size={14} className="shrink-0 text-text-3" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && query) setQuery("");
                  }}
                  placeholder="搜索网站、账号、备注或绑定的邮箱 / 手机号…"
                  spellCheck={false}
                />
                {qNorm && (
                  <>
                    <span className="lg-search-cnt tabular-nums">
                      {shownAccounts.length}/{accounts.length}
                    </span>
                    <button
                      type="button"
                      className="lg-search-clr"
                      title="清空搜索"
                      aria-label="清空搜索"
                      onClick={() => setQuery("")}
                    >
                      <X size={12} />
                    </button>
                  </>
                )}
              </div>
            )}
            {accounts.length === 0 && (
              <div className="lg-list">
                <div className="lg-empty">还没有记录账号。点右上角「添加账号」，记下平台、账号密码和它绑定的邮箱或手机号。</div>
              </div>
            )}
            {accounts.length > 0 && groups.length === 0 && (
              <div className="lg-list">
                <div className="lg-empty" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <span>没有找到匹配「{query.trim()}」的账号</span>
                  <button type="button" className="text-body font-medium text-accent" onClick={() => setQuery("")}>
                    清空搜索
                  </button>
                </div>
              </div>
            )}
            {groups.map((g) => {
              const list = shownAccounts.filter((a) => a.group === g);
              return (
                <motion.div
                  key={g || "-"}
                  layout="position"
                  transition={{ duration: 0.24, ease: [0.25, 0.1, 0.25, 1] }}
                  data-grp={g}
                  className={`lg-grp ${dragId === `g:${g}` ? "lg-dragging" : ""}`}
                >
                  <div
                    className={`lg-cap tabular-nums ${g ? "lg-gcap" : ""}`}
                    title={g && editG !== g && !qNorm ? "点击改名，按住拖动排序" : undefined}
                    onPointerDown={g && editG !== g && !qNorm ? (e) => dragGroup(e, g) : undefined}
                    onClick={
                      g
                        ? () => {
                            if (dragged.current || editG === g) return;
                            setPin(null);
                            setEditG(g);
                          }
                        : undefined
                    }
                  >
                    {editG === g ? <GroupName initial={g} onDone={(v) => renameGroup(g, v)} /> : <span className="nm">{g || UNGROUPED}</span>}
                    <span className="n">{list.length}</span>
                  </div>
                  <div className="lg-list" data-g={g}>
                    {list.map((a) => {
                      const uKey = `u:${a.id}`;
                      const pKey = `p:${a.id}`;
                      const hasQuick = Boolean(a.username || a.password);
                      const rowCopied = copiedKey === uKey || copiedKey === pKey;
                      return (
                      <motion.div
                        key={a.id}
                        layout="position"
                        transition={{ duration: 0.24, ease: [0.25, 0.1, 0.25, 1] }}
                        data-a={a.id}
                        className={`lg-row ${focus?.k === "a" && focus.id === a.id ? "self" : ""} ${rel.acc.has(a.id) ? "rel" : ""} ${dragId === `a${a.id}` ? "lg-dragging" : ""}`}
                        onMouseEnter={() => dragId == null && enter({ k: "a", id: a.id })}
                        onMouseLeave={leave}
                        onPointerDown={!qNorm ? (e) => dragAccount(e, a.id) : undefined}
                        onClick={(e) => !dragged.current && open({ k: "a", id: a.id, anchor: e.currentTarget })}
                      >
                        <Logo key={a.logo ? a.logo.length : 0} src={a.logo} name={a.name} size={28} radius={8} pad={4} />
                        <div className="tx">
                          <div className="n">{a.name}</div>
                          <div className="s">{a.username || a.url || " "}</div>
                        </div>
                        <div className="meta">
                          {a.todo && <span className="todo" style={{ color: todoColor(a.todo_color) }}>{a.todo}</span>}
                          {hasQuick && (
                            <span
                              className={`lg-quick ${rowCopied ? "copied" : ""}`}
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => e.stopPropagation()}
                            >
                              {a.username && (
                                <button
                                  type="button"
                                  className={`lg-qbtn ${copiedKey === uKey ? "ok" : ""}`}
                                  title={copiedKey === uKey ? "已复制账号" : "复制账号"}
                                  aria-label="复制账号"
                                  onClick={() => quickCopy(uKey, a.username)}
                                >
                                  {copiedKey === uKey ? <Check size={13} strokeWidth={2.2} /> : <User size={13} strokeWidth={1.8} />}
                                </button>
                              )}
                              {a.password && (
                                <button
                                  type="button"
                                  className={`lg-qbtn ${copiedKey === pKey ? "ok" : ""}`}
                                  title={copiedKey === pKey ? "已复制密码" : "复制密码"}
                                  aria-label="复制密码"
                                  onClick={() => quickCopy(pKey, a.password)}
                                >
                                  {copiedKey === pKey ? <Check size={13} strokeWidth={2.2} /> : <KeyRound size={13} strokeWidth={1.8} />}
                                </button>
                              )}
                            </span>
                          )}
                          <span className="dots">
                            {dotOrder(a.links, a.backups).map((l) => {
                              const i = identById.get(l);
                              // 辅助绑定画成空心圈
                              return i ? <i key={l} className={a.backups.includes(l) ? "bk" : ""} style={{ color: identColor(i) }} /> : null;
                            })}
                          </span>
                        </div>
                      </motion.div>
                    );})}
                  </div>
                </motion.div>
              );
            })}
            {/* 拖动时如果没有「未分组」，临时给一个空的放置区，好把账号移出分组 */}
            <AnimatePresence>
              {dragId?.startsWith("a") && !groups.includes("") && (
                <motion.div key="ungrouped-drop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.16 }}>
                  <div className="lg-cap tabular-nums">
                    {UNGROUPED}
                    <span className="n">0</span>
                  </div>
                  <div className="lg-list lg-drop-zone" data-g="">
                    <div className="lg-empty">拖到这里，移出分组</div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          <aside ref={rightRef} className="lg-right lg-col">
            {IDENT_KINDS.map((k) => (
              <Fragment key={k.kind}>{identSection(k.label, ordered.filter((i) => i.kind === k.kind), k.kind)}</Fragment>
            ))}
          </aside>
          <svg ref={svgRef} className="lg-wires" />
        </div>
      </div>

      {active &&
        createPortal(
          <>
            <div ref={edgeTop} className="lg-edge" onClick={() => jump(edgeTop.current)} />
            <div ref={edgeBottom} className="lg-edge" onClick={() => jump(edgeBottom.current)} />
            <AnimatePresence>
              {pin && (
                <Card
                  key={pin.key}
                  target={pin}
                  accounts={accounts}
                  idents={idents}
                  onClose={() => setPin((p) => (p?.key === pin.key ? null : p))}
                  onCreated={(id) => setPin((p) => (p?.key === pin.key ? { ...p, id } : p))}
                  onOpen={(t) => open(t)}
                />
              )}
            </AnimatePresence>
          </>,
          document.body,
        )}
    </div>
  );
}

/** 分组标题里的改名输入框：宽度跟着文字走（隐藏的同内容 span 撑开），回车或点别处保存，Esc 放弃 */
function GroupName({ initial, onDone }: { initial: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial);
  const done = useRef(false);
  const finish = (val: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(val);
  };
  return (
    <span className="lg-gname">
      <span aria-hidden>{v || " "}</span>
      <input
        autoFocus
        value={v}
        maxLength={40}
        size={1}
        spellCheck={false}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setV(e.target.value)}
        // 切到别的应用时窗口失焦也会触发 blur：那不算改完，回来接着改
        onBlur={() => document.hasFocus() && finish(v)}
        onKeyDown={(e) => {
          if (e.key === "Enter") finish(v);
          if (e.key === "Escape") {
            e.stopPropagation();
            finish(null);
          }
        }}
      />
    </span>
  );
}
