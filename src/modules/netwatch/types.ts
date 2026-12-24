// netwatch 命令的返回结构（对应 src-tauri/src/services/netwatch.rs）

export interface SitePoint {
  ts: number;
  value: number | null;
}

export interface SiteLast {
  ts: number;
  ok: boolean;
  total: number | null;
  tunnel: number | null;
  tls: number | null;
  ttfb: number | null;
  entry: string | null;
  err: string | null;
}

export interface SiteInfo {
  id: string;
  name: string;
  domestic: boolean;
  last: SiteLast | null;
  median_1h: number | null;
  min_1h: number | null;
  max_1h: number | null;
  fails_1h: number;
  series_1h: SitePoint[];
}

export interface EntryInfo {
  ip: string;
  port: number;
  org: string | null;
  region: string | null;
  latency_ms: number | null;
}

export interface Overview {
  enabled: boolean;
  clash: { running: boolean; mode: string | null; tun: boolean };
  burst: boolean;
  env: { id: number; name: string; kind: string; since_ts: number } | null;
  local: { ip: string | null; isp: string | null; region: string | null } | null;
  entries: EntryInfo[];
  exit: { ip: string | null; org: string | null; region: string | null } | null;
  sites: SiteInfo[];
  last_round_ts: number | null;
}

export interface TimelineEnv {
  start: number;
  end: number;
  env_id: number;
  name: string;
  kind: string;
}

/** 三条线路 */
export type LineKey = "entry" | "overseas" | "domestic";

/** 状态：0 无数据 1 正常 2 失败 3 本机中断 */
export type LineState = 0 | 1 | 2 | 3;

export interface LineSummary {
  fail_rate: number;
  avg: number | null;
}

export interface Timeline {
  start: number;
  end: number;
  step: number;
  lines: Record<LineKey, (number | null)[]>;
  state: Record<LineKey, LineState[]>;
  envs: TimelineEnv[];
  summary: Record<LineKey, LineSummary>;
}

/** netwatch-site 事件的载荷（与 SiteLast 同结构，多一个 id） */
export interface SiteEvent extends SiteLast {
  id: string;
}

export type Range = "24h" | "7d";

export function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function ms(v: number | null | undefined): string {
  return v == null ? "—" : `${Math.round(v)} ms`;
}

/** 环境色：按环境 id 固定取 --series-1..6 */
export function envColor(id: number): string {
  return `var(--series-${(Math.abs(id) % 6) + 1})`;
}
