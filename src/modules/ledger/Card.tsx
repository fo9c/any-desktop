// 详情卡片：直接在卡片里改，停手 0.45 秒自动保存；点外面或按 Esc 收起（收起前先存）。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Check, ChevronDown, Copy, Eye, EyeOff, Paperclip, X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { motionTokens } from "../../lib/motion";
import Logo from "../subscriptions/Logo";
import Morph from "../subscriptions/Morph";
import { api, groupsOf, IDENT_KINDS, kindLabel, nameFromDomain, orderIdents, phoneFmt, phoneRaw, SOCIAL_PLATFORMS, TODO_COLORS, todoColor, toDomain, type LFile, type Account, type AccountInput, type Ident, type IdentInput } from "./api";
import { IdentIcon, IdentValue, identColor } from "./View";
import { BrandMark, brandOf } from "./brands";

export interface Target {
  key: number;
  k: "a" | "i";
  /** null = 新建 */
  id: number | null;
  kind?: Ident["kind"];
  anchor: HTMLElement;
}

interface Props {
  target: Target;
  accounts: Account[];
  idents: Ident[];
  onClose: () => void;
  onCreated: (id: number) => void;
  onOpen: (t: Omit<Target, "key">) => void;
}

const W = 360;
const TODO_COLOR_NAMES = ["橙色", "红色", "蓝色", "绿色", "紫色", "灰色"];

/** 卡片位置跟着锚点走：左栏账号放在行下方（不够放上方），右栏条目放在左侧，「添加账号」按钮放在按钮下方右对齐 */
function usePlacement(target: Target, ref: React.RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const a = target.anchor;
    const scroller = a.closest(".lg-col") ?? a.closest(".content-scroll");
    const place = () => {
      if (!a.isConnected) return;
      const r = a.getBoundingClientRect();
      el.style.maxHeight = `${innerHeight - 24}px`;
      const h = el.offsetHeight;
      let x: number, y: number, ox: string, oy: string;
      if (a.classList.contains("lg-new")) {
        x = r.right - W;
        y = r.bottom + 8;
        ox = "100%";
        oy = "0";
      } else if (target.k === "a") {
        const left = a.closest(".lg-left")?.getBoundingClientRect() ?? r;
        // 下方放得下放下方，否则上方；都放不下就贴着窗口边缘，盖住一部分列表也不出屏
        const below = r.bottom + 6 + h < innerHeight - 12 || r.top - 6 - h < 12 && innerHeight - r.bottom > r.top;
        x = left.left + 20;
        y = below ? r.bottom + 6 : r.top - 6 - h;
        y = Math.max(12, Math.min(y, innerHeight - h - 12));
        ox = "40px";
        oy = below ? "0" : "100%";
      } else {
        x = r.left - 16 - W;
        y = Math.max(12, Math.min(r.top - 8, innerHeight - h - 12));
        ox = "100%";
        oy = `${r.top - y + r.height / 2}px`;
      }
      // 任何锚点都不让卡片出窗口：上下各留 12px（卡片本身最高也只到窗口高减 24）
      y = Math.max(12, Math.min(y, innerHeight - h - 12));
      el.style.left = `${Math.max(12, x)}px`;
      el.style.top = `${y}px`;
      // 再按实际位置限高：之后内容变多（展开邮箱）哪怕还没重新定位，也只会在卡片里滚，不会伸出窗口
      el.style.maxHeight = `${innerHeight - y - 12}px`;
      el.style.transformOrigin = `${ox} ${oy}`;
    };
    place();
    let raf = 0;
    const tick = () => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), place()));
    };
    scroller?.addEventListener("scroll", tick, { passive: true });
    addEventListener("resize", tick);
    // 尺寸变化直接重排，不等下一帧（窗口在后台时 rAF 会停）
    const ro = new ResizeObserver(() => place());
    ro.observe(el);
    return () => {
      scroller?.removeEventListener("scroll", tick);
      removeEventListener("resize", tick);
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [target, ref]);
}

/** 自动保存：按顺序存（新建的第一次保存拿到 id 后，后面的都用这个 id），收起时把没存的立刻存掉 */
function useAutosave<T>(value: T, ready: (v: T) => boolean, save: (v: T) => Promise<void>) {
  const first = useRef(true);
  const latest = useRef(value);
  latest.current = value;
  const timer = useRef(0);
  const chain = useRef(Promise.resolve());
  const pending = useRef(false);
  const run = () => {
    pending.current = false;
    const v = latest.current;
    if (!ready(v)) return;
    chain.current = chain.current.then(() => save(v)).catch(() => {});
  };
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    pending.current = true;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(run, 450);
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      if (pending.current) run();
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );
}

/** 点外面 / Esc 收起；点到行或「添加」按钮交给它们自己处理 */
function useDismiss(ref: React.RefObject<HTMLDivElement | null>, onClose: () => void) {
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Element;
      if (ref.current?.contains(t) || t.closest?.(".lg-pop, .lg-row, .lg-new, .lg-edge")) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", down);
    addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      removeEventListener("keydown", key);
    };
  }, [ref, onClose]);
}

function useConfirm() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on) return;
    const t = window.setTimeout(() => setOn(false), 3000);
    return () => window.clearTimeout(t);
  }, [on]);
  return [on, setOn] as const;
}

function AutoText({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return <textarea ref={ref} rows={1} className="lg-in" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />;
}

function Password({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <>
      <input className="lg-in font-mono" type={show ? "text" : "password"} value={value} placeholder="未记录" onChange={(e) => onChange(e.target.value)} autoComplete="off" spellCheck={false} />
      {value && (
        <>
          <button type="button" className={`lg-ib ${show ? "done" : ""}`} title={show ? "隐藏" : "显示"} onClick={() => setShow(!show)}>
            <Eye className="a" />
            <EyeOff className="b" />
          </button>
          <button
            type="button"
            className={`lg-ib ${copied ? "done ok" : ""}`}
            title={copied ? "已复制" : "复制"}
            onClick={() => navigator.clipboard.writeText(value).then(() => setCopied(true), () => {})}
          >
            <Copy className="a" />
            <Check className="b" />
          </button>
        </>
      )}
    </>
  );
}

/** 恢复码：只存一个文件。粘贴或输入文字后存成文本文件，拖入 / 选择文件则替换；有文件时文件占满这一行，点开用默认应用打开 */
type RecoverySave = { text: (t: string) => Promise<unknown>; path: (p: string) => Promise<unknown> };
/** 账号的恢复码怎么存 */
const accountRecovery = (accountId: number, name: string): RecoverySave => ({
  text: (t) => api.addText(accountId, "recovery", `${(name || "账号").trim()} 恢复码.txt`, t),
  path: (p) => api.addFile(accountId, p, "recovery"),
});
/** 右栏一条（邮箱 / 社交账号）的恢复码怎么存 */
const identRecovery = (identId: number, name: string): RecoverySave => ({
  text: (t) => api.addIdentText(identId, `${(name || "恢复码").trim()} 恢复码.txt`, t),
  path: (p) => api.addIdentFile(identId, p),
});

function RecoveryFile({ save, file, waitHint }: { save: RecoverySave | null; file?: LFile; waitHint: string }) {
  const accountId = save ? 0 : null;
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (p: Promise<unknown>) => {
    setErr("");
    setBusy(true);
    await p.then(() => setText("")).catch((e) => setErr(String(e)));
    setBusy(false);
  };
  const saveText = (t: string) => {
    if (!save || !t.trim()) return;
    run(save.text(t.trim() + "\n"));
  };
  const pick = async () => {
    if (!save) return;
    const sel = await openDialog({ multiple: false }).catch(() => null);
    if (typeof sel === "string") run(save.path(sel));
  };
  const clip = (
    <button
      type="button"
      className="lg-ib"
      title={accountId == null ? waitHint : file ? "换一个文件" : "选择文件（也可以直接拖进来）"}
      disabled={accountId == null || busy}
      onClick={pick}
    >
      <Paperclip className="a" />
    </button>
  );
  return (
    <>
      {file ? (
        <span className="lg-rfile" title={`${file.name} · ${fmtSize(file.size)}`}>
          <button type="button" className="nm" onClick={() => api.openFile(file.id).catch((e) => setErr(String(e)))}>
            <Paperclip />
            <span>{file.name}</span>
          </button>
          <button type="button" className="rm" title="删除恢复码文件" onClick={() => api.deleteFile(file).catch((e) => setErr(String(e)))}>
            <X />
          </button>
        </span>
      ) : (
        <input
          className="lg-in"
          value={text}
          disabled={accountId == null || busy}
          placeholder={accountId == null ? waitHint : "粘贴恢复码，或拖入文件"}
          onChange={(e) => setText(e.target.value)}
          // 粘贴直接存成文件；手打的回车或离开时存
          onPaste={(e) => {
            const t = e.clipboardData.getData("text/plain");
            if (!t.trim()) return;
            e.preventDefault();
            saveText(t);
          }}
          onKeyDown={(e) => e.key === "Enter" && saveText(text)}
          onBlur={() => saveText(text)}
          spellCheck={false}
        />
      )}
      {clip}
      {err && <span className="hint lg-err">{err}</span>}
    </>
  );
}

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** 把一批文件加到某个账号的「恢复码」或「备注」下；出错只给最后一条 */
export async function addFiles(accountId: number, slot: Slot, paths: string[]): Promise<string> {
  let err = "";
  // 恢复码只留一个文件：拖进多个时取第一个
  for (const p of slot === "recovery" ? paths.slice(0, 1) : paths) await api.addFile(accountId, p, slot).catch((e) => (err = String(e)));
  return err;
}

export type Slot = "recovery" | "note";

/** 回形针按钮 + 这一栏的附件：附件另起一行跟在文字下面，点名字用默认应用打开 */
function Attach({ accountId, slot, files }: { accountId: number | null; slot: Slot; files: LFile[] }) {
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const mine = files.filter((x) => x.slot === slot);
  const pick = async () => {
    if (accountId == null) return;
    setErr("");
    const sel = await openDialog({ multiple: true }).catch(() => null);
    const list = Array.isArray(sel) ? sel : sel ? [sel] : [];
    if (!list.length) return;
    setBusy(true);
    setErr(await addFiles(accountId, slot, list));
    setBusy(false);
  };
  return (
    <>
      <button
        type="button"
        className="lg-ib"
        title={accountId == null ? "填上平台名称保存后可以添加文件" : "添加文件（也可以直接把文件拖到这一栏）"}
        disabled={accountId == null || busy}
        onClick={pick}
      >
        <Paperclip className="a" />
      </button>
      {(mine.length > 0 || err) && (
        <div className="lg-files">
          {mine.map((x) => (
            <span key={x.id} className="lg-chip on lg-file" title={`${x.name} · ${fmtSize(x.size)}`}>
              <button type="button" className="nm" onClick={() => api.openFile(x.id).catch((e) => setErr(String(e)))}>
                <Paperclip />
                {x.name}
              </button>
              <button type="button" className="rm" title="删除附件" onClick={() => api.deleteFile(x).catch((e) => setErr(String(e)))}>
                <X />
              </button>
            </span>
          ))}
          {err && <span className="hint" style={{ color: "var(--fail)" }}>{err}</span>}
        </div>
      )}
    </>
  );
}

/** Tauri 的拖放坐标：macOS 上 wry 给的是逻辑点（虽然类型叫 PhysicalPosition），其他平台才是物理像素 */
const IS_MAC = /Mac/.test(navigator.platform);
const toCss = (p: { x: number; y: number }) => (IS_MAC ? p : { x: p.x / devicePixelRatio, y: p.y / devicePixelRatio });

/** 文件拖进卡片：恢复码、备注两栏都标出可放入，指到哪一栏哪一栏高亮，松手加到那一栏；落在其他地方不处理 */
/** 拖文件进卡片：onDrop 为 null 时（还没保存）不接 */
function useDropFiles(ref: React.RefObject<HTMLDivElement>, onDrop: ((slot: Slot, paths: string[]) => void) | null) {
  const [st, setSt] = useState<{ inside: boolean; over: Slot | null }>({ inside: false, over: null });
  const idRef = useRef(onDrop);
  idRef.current = onDrop;
  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    const hit = (pos: { x: number; y: number }) => {
      const { x, y } = toCss(pos);
      const el = document.elementFromPoint(x, y);
      const inside = !!el && !!ref.current?.contains(el);
      const over = inside ? ((el!.closest<HTMLElement>("[data-drop]")?.dataset.drop as Slot | undefined) ?? null) : null;
      return { inside, over };
    };
    const put = (n: { inside: boolean; over: Slot | null }) => setSt((o) => (o.inside === n.inside && o.over === n.over ? o : n));
    getCurrentWebview()
      .onDragDropEvent((e) => {
        const p = e.payload;
        if (idRef.current == null) return put({ inside: false, over: null });
        if (p.type === "enter" || p.type === "over") put(hit(p.position));
        else if (p.type === "leave") put({ inside: false, over: null });
        else if (p.type === "drop") {
          const { over } = hit(p.position);
          put({ inside: false, over: null });
          if (over && idRef.current != null) idRef.current(over, p.paths);
        }
      })
      .then((f) => (dead ? f() : (off = f)))
      .catch(() => {});
    return () => {
      dead = true;
      off?.();
    };
  }, [ref]);
  return st;
}

function Shell({ target, onClose, children, popRef }: { target: Target; onClose: () => void; children: React.ReactNode; popRef?: React.RefObject<HTMLDivElement> }) {
  const own = useRef<HTMLDivElement>(null);
  const ref = popRef ?? own;
  usePlacement(target, ref);
  useDismiss(ref, onClose);
  return (
    <motion.div
      ref={ref}
      className="lg-pop"
      // 从点开的那一行 / 按钮长出来（transform-origin 由 usePlacement 指向锚点）
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1, transition: { scale: { type: "spring", stiffness: 520, damping: 36, mass: 0.8 }, opacity: { duration: 0.14 } } }}
      exit={{ opacity: 0, scale: 0.94, transition: motionTokens.fast }}
    >
      {children}
    </motion.div>
  );
}

export default function Card(p: Props) {
  return p.target.k === "a" ? <AccountCard {...p} /> : <IdentCard {...p} />;
}

function AccountCard({ target, accounts, idents, onClose, onCreated }: Props) {
  const orig = target.id != null ? accounts.find((a) => a.id === target.id) : undefined;
  const [f, setF] = useState<AccountInput>(() =>
    orig
      ? { id: orig.id, group: orig.group, name: orig.name, url: orig.url, username: orig.username, password: orig.password, note: orig.note, todo: orig.todo, todo_color: orig.todo_color, recovery: orig.recovery, logo: orig.logo, links: orig.links, backups: orig.backups }
      : { id: null, group: "", name: "", url: "", username: "", password: "", note: "", todo: "", todo_color: 0, recovery: "", logo: null, links: [], backups: [] },
  );
  // 官网地址停手 0.45 秒后识别网站：图标总是换成新网站的；名称只在用户没自己改过时才填
  const fetched = useRef(orig?.logo ? toDomain(orig.url) : null);
  const autoName = useRef("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    const d = toDomain(f.url);
    if (!d || d === fetched.current) return;
    let alive = true;
    const t = window.setTimeout(async () => {
      fetched.current = d;
      setLoading(true);
      const r = await api.fetchSite(d).catch(() => null);
      if (!alive) return;
      setLoading(false);
      const name = r?.site_name?.trim() || nameFromDomain(d);
      setF((x) => {
        const touched = x.name.trim() !== "" && x.name !== autoName.current;
        autoName.current = touched ? autoName.current : name;
        return { ...x, logo: r?.logo ?? null, name: touched ? x.name : name };
      });
    }, 450);
    return () => {
      alive = false;
      window.clearTimeout(t);
      setLoading(false);
    };
  }, [f.url]);
  const idRef = useRef(f.id);
  useAutosave(
    f,
    (v) => !!v.name.trim(),
    async (v) => {
      const a = await api.saveAccount({ ...v, id: idRef.current });
      if (idRef.current == null) {
        idRef.current = a.id;
        onCreated(a.id);
      }
    },
  );
  const put = <K extends keyof AccountInput>(k: K, v: AccountInput[K]) => setF((x) => ({ ...x, [k]: v }));

  const groups = groupsOf(accounts).filter(Boolean);
  if (f.group && !groups.includes(f.group)) groups.push(f.group);
  const [newGroup, setNewGroup] = useState<string | null>(null);
  // 分组 / 邮箱 / 手机号 / 社交账号共用互斥展开态：点开一个时，另一个已展开的自动合拢
  const [openSection, setOpenSection] = useState<"group" | Ident["kind"] | null>(null);
  const gOpen = openSection === "group";
  const gPinned = useRef("");
  const gTop = gOpen ? gPinned.current : f.group;
  const gRest = groups.filter((g) => g !== gTop);
  const toggleGroups = () => {
    if (!gOpen) gPinned.current = f.group;
    setOpenSection((cur) => (cur === "group" ? null : "group"));
    setNewGroup(null);
  };
  const pickGroup = (g: string) => {
    put("group", f.group === g ? "" : g);
    if (gOpen && g !== gTop) setOpenSection(null);
  };
  const commitGroup = () => {
    const g = newGroup?.trim();
    if (g) {
      put("group", g);
      setOpenSection(null);
    }
    setNewGroup(null);
  };
  const [confirm, setConfirm] = useConfirm();
  const pinned = useRef<Record<string, number[]>>({});
  const accId = target.id ?? idRef.current;
  const files = accounts.find((a) => a.id === accId)?.files ?? [];
  const popRef = useRef<HTMLDivElement>(null);
  const drop = useDropFiles(popRef, accId == null ? null : (slot, paths) => void addFiles(accId, slot, paths));
  // 以前直接存在账号里的恢复码文字：打开时转成文件，再清掉文字
  useEffect(() => {
    if (accId == null || !f.recovery.trim() || files.some((x) => x.slot === "recovery")) return;
    const t = f.recovery;
    api
      .addText(accId, "recovery", `${(f.name || "账号").trim()} 恢复码.txt`, t.trim() + "\n")
      .then(() => put("recovery", ""))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accId]);
  const newGroupChip =
    newGroup === null ? (
      <button type="button" className="lg-chip" onClick={() => setNewGroup("")}>
        + 新分组
      </button>
    ) : (
      <span className="lg-chip on">
        <input
          autoFocus
          value={newGroup}
          placeholder="分组名"
          onChange={(e) => setNewGroup(e.target.value)}
          onBlur={commitGroup}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitGroup();
            if (e.key === "Escape") {
              e.stopPropagation();
              setNewGroup(null);
            }
          }}
        />
      </span>
    );
  const dz = (slot: Slot) => (drop.inside ? (drop.over === slot ? "lg-drop on" : "lg-drop") : "");

  return (
    <Shell target={target} onClose={onClose} popRef={popRef}>
      <div className="ph">
        <span className="lg-logo" style={{ opacity: loading ? 0.35 : 1 }}>
          <Logo key={f.logo ? f.logo.length : f.name ? 1 : 0} src={f.logo} name={f.name || "?"} size={40} radius={10} pad={6} />
        </span>
        <div className="t">
          <input className="lg-in big" value={f.name} placeholder={orig ? "平台名称" : "填官网后自动识别"} onChange={(e) => put("name", e.target.value)} />
          <input
            className="lg-in url"
            value={f.url}
            placeholder="粘贴官网地址，自动识别名称和图标"
            autoFocus={!orig}
            onChange={(e) => put("url", e.target.value)}
            spellCheck={false}
          />
        </div>
        {f.url.trim() && (
          <button type="button" className="lg-lk self-end" onClick={() => api.openUrl(f.url.trim()).catch(() => {})}>
            <span className="a">打开 ↗</span>
          </button>
        )}
      </div>
      <div className="lg-kv">
        <div className="r">
          <div className="k">分组</div>
          <div className="v lg-bind">
            <div className="top">
              {gTop ? (
                <button type="button" className={`lg-chip ${f.group === gTop ? "on" : ""}`} onClick={() => pickGroup(gTop)}>
                  {gTop}
                </button>
              ) : groups.length ? (
                <button type="button" className="lg-pick" onClick={toggleGroups}>
                  选择分组 {groups.length}
                </button>
              ) : (
                newGroupChip
              )}
            </div>
            {groups.length > 0 && (
              <button type="button" className={`lg-ib lg-chev ${gOpen ? "on" : ""}`} title={gOpen ? "收起" : "展开全部分组"} onClick={toggleGroups}>
                <ChevronDown className="a" />
              </button>
            )}
            <AnimatePresence initial={false}>
              {gOpen && (
                <motion.div
                  key="more"
                  className="more"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.24, ease: [0.32, 0.72, 0, 1] }}
                >
                  <div className="in">
                    {gRest.map((g) => (
                      <button key={g} type="button" className={`lg-chip ${f.group === g ? "on" : ""}`} onClick={() => pickGroup(g)}>
                        {g}
                      </button>
                    ))}
                    {newGroupChip}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
        <div className="r">
          <div className="k">账号</div>
          <div className="v">
            <input className="lg-in" value={f.username} placeholder="用户名、邮箱或手机号" onChange={(e) => put("username", e.target.value)} spellCheck={false} />
          </div>
        </div>
        <div className="r">
          <div className="k">密码</div>
          <div className="v">
            <Password value={f.password} onChange={(v) => put("password", v)} />
          </div>
        </div>
        <div className={`r ${dz("recovery")}`} data-drop="recovery">
          <div className="k">恢复码</div>
          <div className="v">
            <RecoveryFile save={accId == null ? null : accountRecovery(accId, f.name)} file={files.find((x) => x.slot === "recovery")} waitHint="填上平台名称后可以添加" />
          </div>
        </div>
        {idents.length ? (
          // 社交账号只在右栏有的时候才出现这一行
          IDENT_KINDS.filter((k) => k.kind !== "social" || idents.some((i) => i.kind === "social")).map(({ kind, label }) => {
            const all = orderIdents(idents).filter((i) => i.kind === kind);
            // 上面一行：收起时绑定着的（展开期间冻结，点着切换不会跳位置）；下面展开区：其余的
            const expanded = openSection === kind;
            const top = all.filter((i) => (expanded ? (pinned.current[kind] ?? []) : f.links).includes(i.id));
            const rest = all.filter((i) => !top.includes(i));
            const toggle = () => {
              if (!expanded) pinned.current[kind] = f.links.slice();
              setNewGroup(null);
              setOpenSection((cur) => (cur === kind ? null : kind));
            };
            const chip = (i: Ident) => {
              const on = f.links.includes(i.id);
              const bk = on && f.backups.includes(i.id);
              // 点一下：未绑定 → 主要 → 辅助 → 未绑定
              const next = () =>
                setF((x) =>
                  !on
                    ? { ...x, links: [...x.links, i.id], backups: x.backups.filter((l) => l !== i.id) }
                    : !bk
                      ? { ...x, backups: [...x.backups, i.id] }
                      : { ...x, links: x.links.filter((l) => l !== i.id), backups: x.backups.filter((l) => l !== i.id) },
                );
              return (
                <button
                  key={i.id}
                  type="button"
                  className={`lg-chip ${on ? "on" : ""} ${bk ? "bk" : ""}`}
                  title={!on ? "点一下绑定为主要" : !bk ? "主要绑定 · 再点一下改为辅助" : "辅助绑定（备用 / 找回用）· 再点一下解除"}
                  onClick={next}
                >
                  <i style={on ? { color: identColor(i) } : undefined} />
                  {i.parent_id != null && <span className="tag">别名</span>}
                  <span className="val">
                    {i.kind === "social" && i.platform.trim() ? `${i.platform.trim()}: ` : null}
                    <IdentValue ident={i} />
                  </span>
                  {bk && <span className="tag">辅助</span>}
                </button>
              );
            };
            return (
              <div className="r" key={kind}>
                <div className="k">{label}</div>
                <div className="v lg-bind">
                  <div className="top">
                    {top.length ? (
                      top.map(chip)
                    ) : all.length ? (
                      <button type="button" className="lg-pick" onClick={toggle}>
                        选择{label} {all.length}
                      </button>
                    ) : (
                      <span className="hint">右侧还没有{label}</span>
                    )}
                  </div>
                  {rest.length > 0 && (
                    <button type="button" className={`lg-ib lg-chev ${expanded ? "on" : ""}`} title={expanded ? "收起" : `展开全部${label}`} onClick={toggle}>
                      <ChevronDown className="a" />
                    </button>
                  )}
                  <AnimatePresence initial={false}>
                    {expanded && rest.length > 0 && (
                      <motion.div
                        key="more"
                        className="more"
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: "auto", opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.24, ease: [0.32, 0.72, 0, 1] }}
                      >
                        <div className="in">{rest.map(chip)}</div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            );
          })
        ) : (
          <div className="r">
            <div className="k">绑定</div>
            <div className="v">
              <span className="hint">先在右侧添加邮箱或手机号</span>
            </div>
          </div>
        )}
        <div className="r">
          <div className="k">提醒</div>
          <div className="v">
            <input
              className="lg-in"
              value={f.todo}
              placeholder="比如：记得开两步验证、密码该换了"
              onChange={(e) => put("todo", e.target.value)}
              style={f.todo ? { color: todoColor(f.todo_color), fontWeight: 600 } : undefined}
            />
            {/* 提醒的颜色：列表里那行提示也用这个颜色；不想要了直接删掉文字 */}
            <span className="lg-swatch" role="radiogroup" aria-label="提醒颜色">
              {TODO_COLORS.map((c, n) => {
                const active = f.todo_color === n;
                return (
                  <button
                    key={n}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={active ? "on" : ""}
                    style={{ color: c }}
                    title={`提醒颜色 · ${TODO_COLOR_NAMES[n] ?? ""}`}
                    onClick={() => put("todo_color", n)}
                  >
                    <span className="lg-swatch-dot" />
                  </button>
                );
              })}
            </span>
          </div>
        </div>
        <div className={`r ${dz("note")}`} data-drop="note">
          <div className="k">备注</div>
          <div className="v">
            <AutoText value={f.note} placeholder="写点备注，或拖入文件" onChange={(v) => put("note", v)} />
            <Attach accountId={accId} slot="note" files={files} />
          </div>
        </div>
      </div>
      <div className="lg-pf">
        <span className="hint">{loading ? "正在识别网站…" : f.name.trim() ? "改动会自动保存" : "填官网地址或平台名称后自动保存"}</span>
        {idRef.current != null && (
          <Morph
            active={confirm}
            className="del"
            idle="删除"
            confirm="确认删除"
            onClick={() => {
              if (!confirm) return setConfirm(true);
              const id = idRef.current;
              if (id != null) api.deleteAccount(id).then(onClose, () => {});
            }}
          />
        )}
      </div>
    </Shell>
  );
}

function IdentCard({ target, accounts, idents, onClose, onCreated, onOpen }: Props) {
  const orig = target.id != null ? idents.find((i) => i.id === target.id) : undefined;
  const [f, setF] = useState<IdentInput>(() =>
    orig
      ? { id: orig.id, kind: orig.kind, platform: orig.platform, value: orig.value, password: orig.password, note: orig.note, parent_id: orig.parent_id }
      : { id: null, kind: target.kind ?? "email", platform: target.kind === "social" ? SOCIAL_PLATFORMS[0] : "", value: "", password: "", note: "", parent_id: null },
  );
  const idRef = useRef(f.id);
  useAutosave(
    f,
    (v) => !!v.value.trim(),
    async (v) => {
      const i = await api.saveIdent({ ...v, id: idRef.current });
      if (idRef.current == null) {
        idRef.current = i.id;
        onCreated(i.id);
      }
    },
  );
  const put = <K extends keyof IdentInput>(k: K, v: IdentInput[K]) => setF((x) => ({ ...x, [k]: v }));
  const current = idents.find((i) => i.id === idRef.current);
  const isAlias = f.parent_id != null;
  const parent = isAlias ? idents.find((i) => i.id === f.parent_id) : undefined;
  const aliases = idRef.current != null && !isAlias ? idents.filter((i) => i.parent_id === idRef.current) : [];
  const used = idRef.current != null ? accounts.filter((a) => a.links.includes(idRef.current!)) : [];
  const [confirm, setConfirm] = useConfirm();
  const openIdent = (id: number) => {
    const row = document.querySelector<HTMLElement>(`[data-i="${id}"]`);
    if (row) onOpen({ k: "i", id, anchor: row });
  };

  // 添加别名：在卡片里直接输入，回车就建好，不另开卡片
  const [alias, setAlias] = useState<string | null>(null);
  const addAlias = () => {
    const v = f.kind === "phone" ? phoneRaw(alias ?? "") : alias?.trim();
    setAlias(null);
    if (!v || idRef.current == null) return;
    api.saveIdent({ id: null, kind: f.kind, platform: "", value: v, password: "", note: "", parent_id: idRef.current }).catch(() => {});
  };

  // 恢复码：邮箱和社交账号的主条目才有（拖文件进卡片也行）
  const popRef = useRef<HTMLDivElement>(null);
  const hasRecovery = !isAlias && f.kind !== "phone";
  const iid = idRef.current;
  const drop = useDropFiles(popRef, iid == null || !hasRecovery ? null : (slot, paths) => slot === "recovery" && paths[0] && void api.addIdentFile(iid, paths[0]).catch(() => {}));
  const social = f.kind === "social";

  return (
    <Shell target={target} onClose={onClose} popRef={popRef}>
      <div className="ph">
        <IdentIcon ident={current} kind={f.kind} platform={f.platform} />
        <div className="t">
          <input
            className={`lg-in big ${f.kind === "phone" ? "lg-num" : ""}`}
            value={f.kind === "phone" ? phoneFmt(f.value) : f.value}
            placeholder={f.kind === "phone" ? "138 0000 0000" : social ? "微信号 / QQ 号 / 用户名" : "name@example.com"}
            autoFocus={!orig}
            onChange={(e) => put("value", f.kind === "phone" ? phoneRaw(e.target.value) : e.target.value)}
            // 手机号框里显示带空格，复制出去不带
            onCopy={(e) => {
              if (f.kind !== "phone") return;
              const el = e.currentTarget;
              e.preventDefault();
              e.clipboardData.setData("text/plain", phoneRaw(el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)));
            }}
            spellCheck={false}
          />
          {isAlias ? (
            <div className="lg-of">
              别名，属于
              {parent && (
                <button type="button" className="lg-chip on" onClick={() => openIdent(parent.id)}>
                  <i style={{ background: identColor(parent) }} />
                  <IdentValue ident={parent} />
                </button>
              )}
            </div>
          ) : (
            <div className="lg-seg">
              {IDENT_KINDS.map(({ kind: k, label }) => (
                <button
                  key={k}
                  type="button"
                  className={f.kind === k ? "on" : ""}
                  onClick={() => setF((x) => ({ ...x, kind: k, platform: k === "social" ? x.platform || SOCIAL_PLATFORMS[0] : "" }))}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="lg-kv">
        {social && (
          <div className="r">
            <div className="k">平台</div>
            <div className="v">
              {SOCIAL_PLATFORMS.map((p) => (
                <button key={p} type="button" className={`lg-chip lg-plat-chip ${f.platform === p ? "on" : ""}`} onClick={() => put("platform", p)}>
                  {brandOf(p) && <BrandMark brand={brandOf(p)!} size={12} />}
                  {p}
                </button>
              ))}
              <input
                className="lg-in lg-plat"
                value={SOCIAL_PLATFORMS.includes(f.platform) ? "" : f.platform}
                placeholder="其他平台"
                onChange={(e) => put("platform", e.target.value)}
                spellCheck={false}
              />
            </div>
          </div>
        )}
        {f.kind !== "phone" && !isAlias && (
          <div className="r">
            <div className="k">密码</div>
            <div className="v">
              <Password value={f.password} onChange={(v) => put("password", v)} />
            </div>
          </div>
        )}
        {hasRecovery && (
          <div className={`r ${drop.inside ? (drop.over === "recovery" ? "lg-drop on" : "lg-drop") : ""}`} data-drop="recovery">
            <div className="k">恢复码</div>
            <div className="v">
              <RecoveryFile save={iid == null ? null : identRecovery(iid, f.value)} file={current?.files[0]} waitHint={`填上${kindLabel(f.kind)}后可以添加`} />
            </div>
          </div>
        )}
        {!isAlias && !social && idRef.current != null && (
          <div className="r">
            <div className="k">别名</div>
            <div className="v">
              {aliases.map((a) => (
                <button key={a.id} type="button" className="lg-chip on" onClick={() => openIdent(a.id)}>
                  <IdentValue ident={a} />
                </button>
              ))}
              {alias === null ? (
                <button type="button" className="lg-chip" onClick={() => setAlias("")}>
                  + {f.kind === "phone" ? "旧号码" : "改名前的地址"}
                </button>
              ) : (
                <span className="lg-chip on">
                  <input
                    autoFocus
                    className="wide"
                    value={alias}
                    placeholder={f.kind === "phone" ? "旧号码" : "old@example.com"}
                    onChange={(e) => setAlias(e.target.value)}
                    onBlur={addAlias}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") addAlias();
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setAlias(null);
                      }
                    }}
                    spellCheck={false}
                  />
                </span>
              )}
            </div>
          </div>
        )}
        <div className="r">
          <div className="k">备注</div>
          <div className="v">
            <AutoText
              value={f.note}
              placeholder={isAlias ? "比如：改名前的地址，某些平台只认它" : f.kind === "phone" ? "比如：主力卡、运营商" : social ? "比如：大号、工作用" : "比如：主力邮箱、找回邮箱"}
              onChange={(v) => put("note", v)}
            />
          </div>
        </div>
        <div className="r">
          <div className="k">绑定在</div>
          <div className="v">
            {used.length ? (
              used.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="lg-chip on"
                  onClick={() => {
                    const row = document.querySelector<HTMLElement>(`[data-a="${a.id}"]`);
                    if (row) onOpen({ k: "a", id: a.id, anchor: row });
                  }}
                >
                  {a.name}
                </button>
              ))
            ) : (
              <span className="hint">还没有账号绑定{social ? "这个账号" : "这个地址"}</span>
            )}
          </div>
        </div>
      </div>
      <div className="lg-pf">
        <span className="hint tabular-nums">{used.length ? `${used.length} 个账号绑定` : f.value.trim() ? "改动会自动保存" : "填上之后自动保存"}</span>
        {idRef.current != null && (
          <Morph
            active={confirm}
            className="del"
            idle="删除"
            confirm={aliases.length ? `连同 ${aliases.length} 个别名删除` : used.length ? `删除并解除 ${used.length} 个绑定` : "确认删除"}
            onClick={() => {
              if (!confirm) return setConfirm(true);
              const id = idRef.current;
              if (id != null) api.deleteIdent(id).then(onClose, () => {});
            }}
          />
        )}
      </div>
    </Shell>
  );
}
