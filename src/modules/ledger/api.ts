// 账号台账数据：模块级缓存（页面重新挂载先显示上次的值，再静默刷新，DESIGN.md §8.1）。
import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface Account {
  id: number;
  group: string;
  name: string;
  url: string;
  username: string;
  password: string;
  note: string;
  todo: string;
  /** 提醒颜色序号，见 TODO_COLORS */
  todo_color: number;
  /** 恢复码 / 备用验证码 */
  recovery: string;
  files: LFile[];
  /** 网站图标 data URL，填官网地址后自动抓 */
  logo: string | null;
  /** 绑定的邮箱 / 手机号 id */
  links: number[];
  /** links 里的辅助绑定（备用邮箱 / 备用手机号），其余为主要 */
  backups: number[];
  created_ts: number;
}

export interface LFile {
  id: number;
  /** 属于账号时是账号 id；属于右栏的一条时为 0，见 ident_id */
  account_id: number;
  ident_id: number | null;
  name: string;
  size: number;
  slot: "recovery" | "note";
  created_ts: number;
}

export interface Ident {
  id: number;
  kind: IdentKind;
  /** 社交账号的平台（微信、QQ…），其它类型为空 */
  platform: string;
  value: string;
  password: string;
  note: string;
  /** 分类色序号，对应 --series-N */
  color: number;
  /** 别名（改名前的地址等）挂在哪个主地址下；主地址为 null */
  parent_id: number | null;
  /** 恢复码文件（最多一个） */
  files: LFile[];
  created_ts: number;
}
export type IdentKind = "email" | "phone" | "social";
/** 右栏三栏的顺序和名称 */
export const IDENT_KINDS: { kind: IdentKind; label: string }[] = [
  { kind: "email", label: "邮箱" },
  { kind: "phone", label: "手机号" },
  { kind: "social", label: "社交账号" },
];
export const kindLabel = (k: IdentKind) => IDENT_KINDS.find((x) => x.kind === k)!.label;
/** 社交账号常用平台：新建时点选，也可以自己填 */
export const SOCIAL_PLATFORMS = ["微信", "QQ", "微博", "支付宝", "淘宝", "抖音", "小红书", "Apple", "Google"];

export type AccountInput = Omit<Account, "id" | "created_ts" | "files"> & { id: number | null };
export type IdentInput = Pick<Ident, "kind" | "platform" | "value" | "password" | "note" | "parent_id"> & { id: number | null };

interface State {
  accounts: Account[];
  idents: Ident[];
  loaded: boolean;
}
let state: State = { accounts: [], idents: [], loaded: false };
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  listeners.forEach((f) => f());
};

export async function reload() {
  const r = await invoke<{ accounts: Account[]; idents: Ident[] }>("ledger_list");
  set({ ...r, loaded: true });
}

export function useLedger() {
  const s = useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => state,
  );
  useEffect(() => {
    reload().catch(() => {});
    let alive = true;
    let off: (() => void) | undefined;
    listen("lan-sync-completed", () => {
      if (alive) reload().catch(() => {});
    })
      .then((f) => (alive ? (off = f) : f()))
      .catch(() => {});
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  return s;
}

/** 新附件放进缓存；恢复码只留一个，后端已删掉旧的，这里同步拿掉 */
function putFile(f: LFile) {
  if (f.ident_id != null) {
    // 右栏的条目只有一个恢复码文件
    set({ idents: state.idents.map((i) => (i.id === f.ident_id ? { ...i, files: [f] } : i)) });
    return;
  }
  set({
    accounts: state.accounts.map((a) =>
      a.id === f.account_id ? { ...a, files: [...a.files.filter((x) => !(f.slot === "recovery" && x.slot === "recovery")), f] } : a,
    ),
  });
}

/** 保存后就地替换缓存里的那一条，不整表重拉 */
export const api = {
  async saveAccount(input: AccountInput) {
    const { id, group, name, url, username, password, note, todo, todo_color, recovery, logo, links, backups } = input;
    const a = await invoke<Account>("ledger_account_save", { acc: { id, group, name, url, username, password, note, todo, todo_color, recovery, logo, links, backups } });
    const has = state.accounts.some((x) => x.id === a.id);
    set({ accounts: has ? state.accounts.map((x) => (x.id === a.id ? a : x)) : [...state.accounts, a] });
    return a;
  },
  /** 拖动排序：先就地换好顺序（不等后端，避免跳一下），再整体写回 */
  async order(items: { id: number; group: string }[]) {
    const byId = new Map(state.accounts.map((a) => [a.id, a]));
    set({ accounts: items.flatMap((it) => (byId.has(it.id) ? [{ ...byId.get(it.id)!, group: it.group }] : [])) });
    try {
      set({ accounts: await invoke<Account[]>("ledger_account_order", { items }) });
    } catch (e) {
      await reload();
      throw e;
    }
  },
  /** 右栏拖动排序：ids 为显示顺序（别名紧跟主地址） */
  async orderIdents(ids: number[]) {
    const byId = new Map(state.idents.map((i) => [i.id, i]));
    set({ idents: ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])) });
    try {
      set({ idents: await invoke<Ident[]>("ledger_ident_order", { ids }) });
    } catch (e) {
      await reload();
      throw e;
    }
  },
  async deleteAccount(id: number) {
    await invoke("ledger_account_delete", { id });
    set({ accounts: state.accounts.filter((x) => x.id !== id) });
  },
  async saveIdent(ident: IdentInput) {
    const i = await invoke<Ident>("ledger_ident_save", { ident });
    const has = state.idents.some((x) => x.id === i.id);
    set({ idents: has ? state.idents.map((x) => (x.id === i.id ? i : x)) : [...state.idents, i] });
    return i;
  },
  async deleteIdent(id: number) {
    await invoke("ledger_ident_delete", { id });
    // 删主地址时别名一起删
    const gone = new Set(state.idents.filter((x) => x.id === id || x.parent_id === id).map((x) => x.id));
    set({
      idents: state.idents.filter((x) => !gone.has(x.id)),
      accounts: state.accounts.map((a) => (a.links.some((l) => gone.has(l)) ? { ...a, links: a.links.filter((l) => !gone.has(l)), backups: a.backups.filter((l) => !gone.has(l)) } : a)),
    });
  },
  async addFile(accountId: number, path: string, slot: "recovery" | "note" = "note") {
    const f = await invoke<LFile>("ledger_file_add", { accountId, path, slot });
    putFile(f);
    return f;
  },
  /** 粘贴的文字存成文本文件 */
  async addText(accountId: number, slot: "recovery" | "note", name: string, text: string) {
    const f = await invoke<LFile>("ledger_file_add_text", { accountId, slot, name, text });
    putFile(f);
    return f;
  },
  /** 右栏条目的恢复码：选择 / 拖入的文件，或粘贴的文字 */
  async addIdentFile(identId: number, path: string) {
    const f = await invoke<LFile>("ledger_file_add", { accountId: 0, identId, path, slot: "recovery" });
    putFile(f);
    return f;
  },
  async addIdentText(identId: number, name: string, text: string) {
    const f = await invoke<LFile>("ledger_file_add_text", { accountId: 0, identId, slot: "recovery", name, text });
    putFile(f);
    return f;
  },
  async deleteFile(f: LFile) {
    await invoke("ledger_file_delete", { id: f.id });
    if (f.ident_id != null) {
      set({ idents: state.idents.map((i) => (i.id === f.ident_id ? { ...i, files: i.files.filter((x) => x.id !== f.id) } : i)) });
      return;
    }
    set({ accounts: state.accounts.map((a) => (a.id === f.account_id ? { ...a, files: a.files.filter((x) => x.id !== f.id) } : a)) });
  },
  openFile: (id: number) => invoke("ledger_file_open", { id }),
  /** 和订阅共用：网址 → 规范域名、网站名、图标 */
  fetchSite: (url: string) => invoke<{ domain: string; site_name: string | null; logo: string | null }>("subs_fetch_logo", { url }),
  openUrl: (url: string) => invoke("ask_open_url", { url: /^https?:\/\//.test(url) ? url : `https://${url}` }),
};

export const UNGROUPED = "未分组";

/** 分组按第一个账号的添加顺序排，未分组放最后 */
/** 手机号去掉显示用的空格和横线 */
export const phoneRaw = (v: string) => v.replace(/[\s-]/g, "");

/** 手机号按 3-4-4 分段（可带 +86）；认不出的格式返回 null，原样显示 */
export function phoneParts(v: string): string[] | null {
  const d = phoneRaw(v);
  let m = /^(\+86)?(1\d{2})(\d{4})(\d{4})$/.exec(d);
  if (m) return m.slice(m[1] ? 1 : 2).filter(Boolean);
  m = /^(\+\d{1,3})(\d{4,})$/.exec(d);
  return m ? [m[1], m[2]] : null;
}

/** 输入框里用的：边输边按 3-4-4 加空格（国内号码），其他认得出的格式整段分好 */
export function phoneFmt(v: string): string {
  const d = phoneRaw(v);
  const m = /^(\+86)?(1\d{0,10})$/.exec(d);
  if (m) {
    const n = m[2];
    const segs = [n.slice(0, 3), n.slice(3, 7), n.slice(7)].filter(Boolean);
    return (m[1] ? [m[1], ...segs] : segs).join(" ");
  }
  return phoneParts(v)?.join(" ") ?? v;
}

/** 提醒的颜色：橙 红 蓝 绿 紫 灰 */
export const TODO_COLORS = ["var(--warn)", "var(--fail)", "var(--accent)", "var(--ok)", "var(--series-2)", "var(--text-2)"];
export const todoColor = (n: number) => TODO_COLORS[n] ?? TODO_COLORS[0];

export function groupsOf(accounts: Account[]): string[] {
  const seen: string[] = [];
  for (const a of accounts) if (a.group && !seen.includes(a.group)) seen.push(a.group);
  if (accounts.some((a) => !a.group)) seen.push("");
  return seen;
}

/** 输入里看得出网站就给出域名（和后端 normalize_domain 同规则），否则 null */
export function toDomain(input: string): string | null {
  const s = input.trim().toLowerCase().replace(/^https?:\/\//, "");
  const host = (s.split(/[/?#]/)[0] ?? "").split("@").pop()!.split(":")[0].replace(/^www\./, "");
  const tld = host.split(".").pop() ?? "";
  return host.includes(".") && /^[a-z]{2,}$/.test(tld) && /^[a-z0-9.-]+$/.test(host) ? host : null;
}

/** 识别不到网站名时用域名主体，首字母大写 */
export const nameFromDomain = (d: string) => {
  const parts = d.split(".");
  const main = parts.length > 2 && parts[parts.length - 2].length <= 3 ? parts[parts.length - 3] : parts[parts.length - 2];
  return main.replace(/^./, (c) => c.toUpperCase());
};

/** 主地址后面紧跟它的别名 */
export function orderIdents(idents: Ident[]): Ident[] {
  const out: Ident[] = [];
  for (const p of idents) if (p.parent_id == null) out.push(p, ...idents.filter((c) => c.parent_id === p.id));
  return out;
}

/** 一个地址及它的别名（别名只算自己） */
export const familyOf = (idents: Ident[], id: number) => {
  const me = idents.find((i) => i.id === id);
  return me && me.parent_id == null ? [id, ...idents.filter((c) => c.parent_id === id).map((c) => c.id)] : [id];
};
