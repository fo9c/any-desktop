// 日期、金额的纯函数。到期日按开始日期的「几号」走，月底不够取当月最后一天（和 Rust 的 add_cycle 一致）。
import type { Sub } from "./types";

export const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const CURRENCIES: Record<string, string> = { CNY: "¥", USD: "$", EUR: "€", GBP: "£", JPY: "JP¥", HKD: "HK$", CAD: "C$", TRY: "₺" };
export const CYCLES = [
  { v: 1, label: "每月" },
  { v: 3, label: "每季" },
  { v: 12, label: "每年" },
];
export const cycleWord = (c: number) => CYCLES.find((x) => x.v === c)?.label ?? `每 ${c} 个月`;

const DAY = 864e5;

export function parse(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}
export const fmt = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** 日期一律「2026/11/20」：年月日补零，配合 tabular-nums 每个日期等宽 */
export const md = (d: Date) => `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
export const todayStr = () => fmt(new Date());

export const diffDays = (a: string, b: string) => Math.round((parse(a).getTime() - parse(b).getTime()) / DAY);
export const addDays = (s: string, n: number) => {
  const d = parse(s);
  d.setDate(d.getDate() + n);
  return fmt(d);
};

function daysInMonth(y: number, m0: number) {
  return new Date(y, m0 + 1, 0).getDate();
}
/** due 往后推 months 个月，日子取 anchorDay */
export function addCycle(due: string, months: number, anchorDay: number): string {
  const d = parse(due);
  const total = d.getFullYear() * 12 + d.getMonth() + months;
  const y = Math.floor(total / 12);
  const m0 = ((total % 12) + 12) % 12;
  return fmt(new Date(y, m0, Math.max(1, Math.min(anchorDay, daysInMonth(y, m0)))));
}
/** 从开始日期起，第一个晚于今天的到期日 */
export function firstDue(start: string, cycle: number, today: string): string {
  const anchor = parse(start).getDate();
  let due = start;
  for (let i = 0; i < 1200 && diffDays(due, today) <= 0; i++) due = addCycle(due, cycle, anchor);
  return due;
}
/** 当前是第几期：从开始日期数到当前到期日一共几个周期 */
export function periodIndex(s: Sub): number {
  const anchor = parse(s.start_date).getDate();
  let d = s.start_date;
  let n = 0;
  while (n < 1200 && d < s.due_date) {
    d = addCycle(d, s.cycle, anchor);
    n++;
  }
  return Math.max(1, n);
}
export const prevDue = (s: Sub) => addCycle(s.due_date, -s.cycle, parse(s.start_date).getDate());

export type Level = "" | "soon" | "urgent" | "overdue";
export const level = (n: number): Level => (n < 0 ? "overdue" : n <= 3 ? "urgent" : n <= 10 ? "soon" : "");
export const say = (n: number) => (n < 0 ? `逾期 ${-n} 天` : n === 0 ? "今天" : n === 1 ? "明天" : `${n} 天后`);
export const inkOf = (lv: Level) => (lv === "soon" ? "var(--sb-warn-ink)" : lv ? "var(--sb-fail-ink)" : undefined);

export const price = (amount: number, cur: string) => `${CURRENCIES[cur] ?? cur + " "}${+amount.toFixed(2)}`;
export const yuan = (v: number) => `¥${Math.round(v).toLocaleString("en-US")}`;
export const toCny = (amount: number, cur: string, rates: Record<string, number>) => amount / (rates[cur] || 1);
export const monthlyCny = (s: Sub, rates: Record<string, number>) => toCny(s.amount, s.currency, rates) / s.cycle;

/** 进度条：这一期已经过去多少 */
export function cyclePct(s: Sub, today: string) {
  const prev = prevDue(s);
  const total = diffDays(s.due_date, prev) || 1;
  return Math.min(100, Math.max(0, (diffDays(today, prev) / total) * 100));
}

/** 网址 → 域名；不像网址返回 null */
export function toDomain(input: string): string | null {
  const host = input.trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0].split("@").pop()!.split(":")[0].replace(/^www\./, "");
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : null;
}
