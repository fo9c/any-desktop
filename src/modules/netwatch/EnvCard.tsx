import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Squircle } from "../../ui";
import { hhmm, ms, type Overview, type SiteInfo } from "./types";

/** 窄于这个宽度时线路改竖排 */
const NARROW = 680;

type Tone = "ok" | "warn" | "fail" | "idle";

function median(v: number[]): number | null {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 海外站：最近一次的中位 ms、失败数 */
function overseas(sites: SiteInfo[]) {
  const list = sites.filter((s) => !s.domestic);
  const lasts = list.map((s) => s.last).filter((l) => l != null);
  const totals = lasts.filter((l) => l.ok && l.total != null).map((l) => l.total as number);
  const fails = lasts.filter((l) => !l.ok).length;
  const slow = list.some((s) => {
    const t = s.last?.ok ? s.last.total : null;
    return t != null && s.median_1h != null && t > Math.max(s.median_1h * 3, 1500);
  });
  return { median: median(totals), fails, count: lasts.length, slow };
}

function status(ov: Overview): { text: string; tone: Tone } {
  if (!ov.enabled) return { text: "已暂停", tone: "idle" };
  if (!ov.clash.running) return { text: "Clash 未运行", tone: "warn" };
  const o = overseas(ov.sites);
  if (o.count === 0) return { text: "等待首次测试", tone: "idle" };
  if (o.fails >= o.count) return { text: "无法访问", tone: "fail" };
  if (o.fails > 0 || o.slow) return { text: "部分变慢", tone: "warn" };
  return { text: "访问顺畅", tone: "ok" };
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(1000);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.offsetWidth);
    const ob = new ResizeObserver((es) => setW(es[0].contentRect.width));
    ob.observe(el);
    return () => ob.disconnect();
  }, []);
  return [ref, w] as const;
}

/** 运营商全称 */
const CARRIER: Record<string, string> = { 电信: "中国电信", 移动: "中国移动", 联通: "中国联通", 广电: "中国广电" };

/** 接入方式 */
const KIND_LABEL: Record<string, string> = { wifi: "Wi-Fi", ethernet: "有线", hotspot: "个人热点", other: "其他" };

/** 服务商名去掉 AS 编号和公司后缀：「AS13335 Cloudflare, Inc.」→「Cloudflare」 */
export function shortOrg(org: string | null | undefined): string {
  if (!org) return "";
  return org
    .replace(/^AS\d+\s+/, "")
    .replace(/,?\s+(Inc|LLC|Ltd|Limited|Corp|Corporation|Co)\.?$/i, "")
    .replace(/\s+(Communications|Technologies|Networks?)$/i, "")
    .trim();
}

function join(a: string | null | undefined, b: string | null | undefined): string {
  return [a, b].filter(Boolean).join(" · ");
}

interface SegData {
  label: string;
  /** 标签行右侧的补充（如节点往返延迟） */
  extra?: string;
  main: string;
  /** 点击主值复制的内容（IP） */
  copy?: string;
  /** 两行小字：服务商 / 地区，各自单行截断，悬停看全文 */
  sub: string;
  sub2?: string;
  title?: string;
}

/** 地区统一成和英文一样的「城市, 上级」格式：「中国 浙江 金华」→「金华, 浙江」 */
function shortRegion(r: string | null | undefined): string {
  const parts = (r ?? "").replace(/^中国\s*/, "").trim().split(/\s+/).filter(Boolean);
  return parts.reverse().join(", ");
}

/** 可点击复制的主值：悬停出复制图标，点击后图标变对勾、标签变「已复制」 */
function CopyValue({ text, copy, onCopied }: { text: string; copy?: string; onCopied: () => void }) {
  const [done, setDone] = useState(false);
  const timer = useRef<number>(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!copy) return <div className="mt-1 truncate text-headline tabular-nums text-text">{text}</div>;
  const click = async () => {
    try {
      await writeText(copy);
    } catch {
      await navigator.clipboard.writeText(copy);
    }
    setDone(true);
    onCopied();
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDone(false), 1400);
  };
  return (
    <button
      type="button"
      onClick={click}
      className="group -ml-1.5 mt-1 inline-flex max-w-[calc(100%+6px)] items-center gap-1.5 rounded-[7px] px-1.5 py-[1px] text-left transition-colors duration-150 hover:bg-fill-search"
      title="点击复制 IP"
    >
      <span className="truncate text-headline tabular-nums text-text">{text}</span>
      <span className="relative inline-flex h-[14px] w-[14px] shrink-0">
        <Copy
          size={12}
          className="absolute inset-0 m-auto text-text-3 opacity-45 transition-opacity duration-150 group-hover:text-text-2 group-hover:opacity-100"
          style={done ? { opacity: 0 } : undefined}
        />
        <Check
          size={13}
          strokeWidth={2.2}
          className="absolute inset-0 m-auto transition-opacity duration-150"
          style={{ color: "var(--ok)", opacity: done ? 1 : 0 }}
        />
      </span>
    </button>
  );
}

function Segment({ s }: { s: SegData }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const onCopied = () => {
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className="min-w-0 flex-1" title={s.title}>
      <div className="flex items-baseline gap-2 text-caption">
        <span className="shrink-0 transition-colors duration-150" style={{ color: copied ? "var(--ok)" : "var(--text-2)" }}>
          {copied ? "已复制" : s.label}
        </span>
        {s.extra && <span className="truncate tabular-nums text-text-3">{s.extra}</span>}
      </div>
      <CopyValue text={s.main} copy={s.copy} onCopied={onCopied} />
      <div className="mt-1 truncate text-body leading-[20px] text-text-2" title={s.sub}>{s.sub}</div>
      {s.sub2 !== undefined && <div className="truncate text-body leading-[20px] text-text-3" title={s.sub2}>{s.sub2 || "—"}</div>}
    </div>
  );
}

/** 段间箭头：上方可标延迟 */
function Link({ vertical }: { vertical: boolean }) {
  if (vertical) {
    return (
      <div className="flex h-[20px] items-center text-text-3">
        <ChevronDown size={14} />
      </div>
    );
  }
  return (
    <div className="mt-[26px] flex w-[32px] shrink-0 items-center justify-center text-text-3">
      <ChevronRight size={14} />
    </div>
  );
}

function EnvName({ ov, onRenamed }: { ov: Overview; onRenamed: () => void }) {
  const name = ov.env?.name ?? "识别中…";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);

  useEffect(() => {
    if (editing) {
      done.current = false;
      input.current?.focus();
      input.current?.select();
    }
  }, [editing]);

  const save = () => {
    done.current = true;
    const v = draft.trim();
    setEditing(false);
    if (v && ov.env && v !== ov.env.name) invoke("netwatch_rename_env", { id: ov.env.id, name: v }).then(onRenamed).catch(() => {});
  };
  const cancel = () => {
    if (!done.current) setEditing(false);
  };

  if (editing) {
    return (
      <input
        ref={input}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          else if (e.key === "Escape") {
            done.current = true;
            setEditing(false);
          }
        }}
        onBlur={cancel}
        className="mt-2 w-full min-w-0 rounded-control bg-fill-search text-large-title text-text outline-none"
      />
    );
  }
  return (
    <button
      type="button"
      disabled={!ov.env}
      onClick={() => {
        setDraft(name);
        setEditing(true);
      }}
      className="mt-2 block max-w-full truncate text-left text-large-title text-text"
    >
      {name}
    </button>
  );
}

/** 「当前环境」摘要卡：环境名 + 本地网络 → 代理节点 → 落地出口 → 目标站点 四段线路。外形同 HeroCard（圆角 18、bg-sub）。 */
export default function EnvCard({ ov, onRenamed }: { ov: Overview; onRenamed: () => void }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const vertical = w < NARROW;
  const st = status(ov);
  const o = overseas(ov.sites);
  const toneColor = { ok: "var(--ok)", warn: "var(--warn)", fail: "var(--fail)", idle: "var(--text-2)" }[st.tone];

  const first = ov.entries[0];
  const direct = !ov.clash.running;
  const lat = !direct && first?.latency_ms != null ? `往返 ${ms(first.latency_ms)}` : undefined;
  const more = ov.entries.length > 1 ? ` · 另 ${ov.entries.length - 1} 个` : "";
  const segs: SegData[] = [
    {
      label: "本地网络",
      main: ov.local?.ip ?? "—",
      copy: ov.local?.ip ?? undefined,
      sub: CARRIER[ov.local?.isp ?? ""] ?? ov.local?.isp ?? "—",
      sub2: shortRegion(ov.local?.region),
    },
    {
      label: "代理节点",
      extra: lat,
      main: direct ? "无代理" : first ? first.ip : "—",
      copy: direct ? undefined : first?.ip,
      sub: direct ? "直接访问" : first ? shortOrg(first.org) || "—" : "—",
      sub2: direct ? undefined : first ? (first.region ?? "") + more : "",
      title: ov.entries.length > 1 ? ov.entries.map((e) => `${e.ip}:${e.port}  ${join(shortOrg(e.org), e.region)}  ${ms(e.latency_ms)}`).join("\n") : undefined,
    },
    {
      label: "落地出口",
      main: ov.exit?.ip ?? "—",
      copy: ov.exit?.ip ?? undefined,
      sub: shortOrg(ov.exit?.org) || "—",
      sub2: ov.exit?.region ?? "",
    },
    {
      label: "目标站点",
      main: o.median != null ? ms(o.median) : "—",
      sub: o.count ? "海外站点中位" : "—",
      sub2: o.count ? (o.fails ? `${o.fails} 个失败` : "无失败") : "",
    },
  ];

  const heroBg =
    st.tone === "idle"
      ? "var(--bg-sub)"
      : `radial-gradient(95% 135% at 100% 0%, color-mix(in srgb, ${toneColor} 12%, transparent) 0%, transparent 58%), radial-gradient(85% 120% at 0% 100%, color-mix(in srgb, var(--accent) 6%, transparent) 0%, transparent 55%), var(--bg-sub)`;

  return (
    <Squircle
      radius={18}
      className="w-full p-inset"
      style={{
        background: heroBg,
        boxShadow: "inset 0 0 0 0.5px var(--line)",
      }}
    >
      <div ref={ref}>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-caption text-text-2">{ov.env ? `当前网络 · ${KIND_LABEL[ov.env.kind] ?? "其他"} · ${hhmm(ov.env.since_ts)} 起` : "当前网络"}</div>
            <EnvName ov={ov} onRenamed={onRenamed} />
          </div>
          <div className="mt-1 flex shrink-0 flex-col items-end">
            <div
              className="inline-flex items-center gap-2 rounded-full px-3 py-1 text-[13px] font-semibold"
              style={{
                color: toneColor,
                background: st.tone === "idle" ? "var(--fill-search)" : `color-mix(in srgb, ${toneColor} 13%, transparent)`,
              }}
            >
              <span className="inline-block h-[7px] w-[7px] rounded-full" style={{ background: toneColor }} />
              {st.text}
            </div>
            {ov.burst && ov.enabled && <div className="mt-1 text-body text-text-2">异常，每 10 秒测一次</div>}
          </div>
        </div>

        <div className={`mt-6 flex ${vertical ? "flex-col gap-2" : "items-start"}`}>
          {segs.map((s, i) => (
            <Fragment key={s.label}>
              {i > 0 && <Link vertical={vertical} />}
              <Segment s={s} />
            </Fragment>
          ))}
        </div>
      </div>
    </Squircle>
  );
}
