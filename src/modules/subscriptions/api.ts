// 订阅数据：模块级缓存（页面重新挂载先显示上次的值，再静默刷新，DESIGN.md §8.1）。
import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Group, Payment, Rates, Snapshot, Sub } from "./types";

interface State {
  groups: Group[];
  subs: Sub[];
  rates: Record<string, number>;
  /** 订阅 id → 最近一次勾选「已续费」的时间戳 */
  lastPaid: Record<string, number>;
  loaded: boolean;
}

const FALLBACK_RATES = { CNY: 1, USD: 0.149433, EUR: 0.136198, GBP: 0.113982, JPY: 23.877343, HKD: 1.172212, CAD: 0.21409, TRY: 7.541478 };
let state: State = { groups: [], subs: [], rates: FALLBACK_RATES, lastPaid: {}, loaded: false };
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  listeners.forEach((f) => f());
};

/** 先改本地（拖动排序后立刻生效，不等后端） */
export function setGroupsLocal(groups: Group[]) {
  set({ groups });
}

export async function reload() {
  const r = await invoke<{ groups: Group[]; subs: Sub[]; last_paid: Record<string, number> }>("subs_list");
  set({ groups: r.groups, subs: r.subs, lastPaid: r.last_paid, loaded: true });
}
let ratesAsked = false;
function loadRates() {
  if (ratesAsked) return;
  ratesAsked = true;
  invoke<Rates>("subs_rates")
    .then((r) => set({ rates: { ...FALLBACK_RATES, ...r.rates } }))
    .catch(() => {});
}

export function useSubs() {
  const s = useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => state,
  );
  useEffect(() => {
    reload().catch(() => {});
    loadRates();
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

export const api = {
  saveGroup: (name: string, id?: number, color?: number) => invoke<Group>("subs_group_save", { id: id ?? null, name, color: color ?? null }),
  reorderGroups: (ids: number[]) => invoke("subs_group_reorder", { ids }),
  deleteGroup: (id: number) => invoke<Snapshot>("subs_group_delete", { id }),
  save: (sub: Omit<Sub, "id" | "created_ts" | "voided" | "voided_ts"> & { id?: number }) => invoke<Sub>("subs_save", { sub: { ...sub, id: sub.id ?? null } }),
  remove: (id: number) => invoke<Snapshot>("subs_delete", { id }),
  restore: (snap: Snapshot) => invoke("subs_restore", { snap }),
  setVoided: (id: number, voided: boolean) => invoke<Sub>("subs_set_voided", { id, voided }),
  markPaid: (id: number) => invoke<{ payment_id: number; due_date: string }>("subs_mark_paid", { id }),
  payments: (id: number) => invoke<Payment[]>("subs_payments", { id }),
  stepBack: (id: number) => invoke<string>("subs_step_back", { id }),
  fetchLogo: (url: string) => invoke<{ domain: string; site_name: string | null; logo: string | null }>("subs_fetch_logo", { url }),
};
