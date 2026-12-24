// 简单 Markdown 渲染（不加依赖）：段落、# ~ ###、粗体、斜体、行内代码、代码块（悬停复制）、有序/无序列表、表格、链接、引用、分隔线，
// 以及搜索来源的 [n] 引用胶囊（悬停弹出来源卡片，同时通知外面高亮来源条里的对应卡片）。
// 流式时未闭合的代码块按代码块显示；caret 为真时在最后一个文字块的末尾放一个闪烁光标。
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check, Copy } from "lucide-react";
import type { Source } from "./types";
import { Favicon } from "./parts";

type Align = "left" | "center" | "right";
type Block =
  | { t: "p"; text: string }
  | { t: "h"; level: number; text: string }
  | { t: "code"; text: string }
  | { t: "quote"; text: string }
  | { t: "list"; ordered: boolean; items: string[] }
  | { t: "table"; head: string[]; align: Align[]; rows: string[][] }
  | { t: "hr" };

const RE_FENCE = /^\s*```/;
const RE_HEAD = /^(#{1,3})\s+(.*)$/;
const RE_UL = /^\s*[-*+]\s+(.*)$/;
const RE_OL = /^\s*\d+[.)]\s+(.*)$/;
const RE_HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
const RE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const isRow = (l: string) => l.includes("|") && l.trim().length > 1;
const startsBlock = (l: string) => RE_FENCE.test(l) || RE_HEAD.test(l) || RE_UL.test(l) || RE_OL.test(l) || /^\s*>/.test(l) || RE_HR.test(l);

function cells(l: string): string[] {
  let s = l.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function parse(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) {
      i++;
    } else if (RE_FENCE.test(l)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !RE_FENCE.test(lines[i])) body.push(lines[i++]);
      i++; // 跳过结束围栏（流式时可能还没有）
      out.push({ t: "code", text: body.join("\n") });
    } else if (RE_HR.test(l)) {
      out.push({ t: "hr" });
      i++;
    } else if (RE_HEAD.test(l)) {
      const m = l.match(RE_HEAD)!;
      out.push({ t: "h", level: m[1].length, text: m[2] });
      i++;
    } else if (isRow(l) && i + 1 < lines.length && RE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const head = cells(l);
      const align = cells(lines[i + 1]).map<Align>((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left"));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && isRow(lines[i])) rows.push(cells(lines[i++]));
      out.push({ t: "table", head, align, rows });
    } else if (/^\s*>/.test(l)) {
      const q: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push({ t: "quote", text: q.join("\n") });
    } else if (RE_UL.test(l) || RE_OL.test(l)) {
      const ordered = RE_OL.test(l);
      const re = ordered ? RE_OL : RE_UL;
      const items: string[] = [];
      while (i < lines.length && lines[i].trim()) {
        const m = lines[i].match(re);
        if (m) items.push(m[1]);
        else if (startsBlock(lines[i]) && !/^\s{2,}/.test(lines[i])) break;
        else if (items.length) items[items.length - 1] += "\n" + lines[i].trim(); // 缩进的续行
        i++;
      }
      out.push({ t: "list", ordered, items });
    } else {
      const p: string[] = [];
      while (i < lines.length && lines[i].trim() && (p.length === 0 || !startsBlock(lines[i]))) p.push(lines[i++]);
      out.push({ t: "p", text: p.join("\n") });
    }
  }
  return out;
}

function openLink(url: string) {
  invoke("ask_open_url", { url }).catch(() => {});
}

interface Ctx {
  sources: Map<number, Source>;
  onCite?: (n: number | null) => void;
}

/** [n] 引用胶囊：高 16、最小宽 16、10 号字；悬停变浅蓝底并弹出来源小卡片 */
function Cite({ s, onCite }: { s: Source; onCite?: (n: number | null) => void }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ dx: 0, below: false });
  const ref = useRef<HTMLSpanElement>(null);
  const reduce = useReducedMotion();
  const W = 280;
  function enter() {
    const el = ref.current;
    if (el) {
      const r = el.getBoundingClientRect();
      const sc = el.closest<HTMLElement>(".content-scroll")?.getBoundingClientRect();
      const left = sc ? sc.left + 12 : 12;
      const right = sc ? sc.right - 12 : window.innerWidth - 12;
      const want = r.left + r.width / 2 - W / 2;
      const clamped = Math.max(left, Math.min(want, right - W));
      setPos({ dx: clamped - r.left, below: r.top < 200 });
    }
    setOpen(true);
    onCite?.(s.n);
  }
  function leave() {
    setOpen(false);
    onCite?.(null);
  }
  const shift = reduce ? 0 : 4;
  return (
    <span ref={ref} className="relative mx-[1px] inline-block align-[2px]" onMouseEnter={enter} onMouseLeave={leave}>
      <button
        type="button"
        onClick={() => openLink(s.url)}
        className={`inline-flex h-[16px] min-w-[16px] items-center justify-center rounded-full px-[4px] text-[10px] font-medium leading-none tabular-nums transition-colors duration-fast ease-standard ${
          open ? "bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-accent" : "bg-fill-search text-text-2"
        }`}
      >
        {s.n}
      </button>
      <AnimatePresence>
        {open && (
          <motion.span
            initial={{ opacity: 0, y: pos.below ? -shift : shift }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: pos.below ? -shift : shift }}
            transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
            className="absolute z-30 block rounded-[12px] p-3 text-left font-sans text-[13px] font-normal leading-[18px] text-text"
            style={{
              width: W,
              left: pos.dx,
              ...(pos.below ? { top: "calc(100% + 6px)" } : { bottom: "calc(100% + 6px)" }),
              backgroundColor: "color-mix(in srgb, var(--bg) 80%, transparent)",
              backdropFilter: "blur(24px) saturate(180%)",
              WebkitBackdropFilter: "blur(24px) saturate(180%)",
              boxShadow: "0 0 0 0.5px var(--line), 0 8px 24px var(--glass-shadow)",
            }}
          >
            <span className="flex items-center gap-[6px]">
              <Favicon src={s.logo} host={s.host} size={14} />
              <span className="min-w-0 flex-1 truncate text-[12px] text-text-2">{s.host}</span>
            </span>
            <span className="mt-[6px] block font-medium">{s.title}</span>
            {s.snippet && <span className="mt-1 block text-text-2">{s.snippet.slice(0, 80)}{s.snippet.length > 80 ? "…" : ""}</span>}
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

const INLINE = /(`[^`\n]+`)|(\*\*[^*]+?\*\*)|(\*[^*\n]+?\*)|(\[[^\]\n]+\]\([^)\s]+\))|(\[\d{1,3}\])/g;

function inline(text: string, ctx: Ctx): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let k = 0;
  const pushText = (s: string) => {
    s.split("\n").forEach((part, j) => {
      if (j > 0) nodes.push(<br key={`br${k++}`} />);
      if (part) nodes.push(part);
    });
  };
  for (const m of text.matchAll(INLINE)) {
    const idx = m.index ?? 0;
    if (idx > last) pushText(text.slice(last, idx));
    const tok = m[0];
    if (m[1]) {
      nodes.push(
        <code key={k++} className="mx-[1px] rounded-[4px] bg-bg-sub px-[4px] font-mono text-[14px]">
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (m[2]) {
      nodes.push(<strong key={k++} className="font-semibold">{inline(tok.slice(2, -2), ctx)}</strong>);
    } else if (m[3]) {
      nodes.push(<em key={k++}>{inline(tok.slice(1, -1), ctx)}</em>);
    } else if (m[5]) {
      const src = ctx.sources.get(Number(tok.slice(1, -1)));
      if (src) nodes.push(<Cite key={k++} s={src} onCite={ctx.onCite} />);
      else pushText(tok);
    } else {
      const mm = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)!;
      const url = mm[2];
      nodes.push(
        /^https?:\/\//i.test(url) ? (
          <a
            key={k++}
            href={url}
            onClick={(e) => {
              e.preventDefault();
              openLink(url);
            }}
            className="cursor-pointer text-accent hover:underline"
          >
            {mm[1]}
          </a>
        ) : (
          <span key={k++} className="text-accent">{mm[1]}</span>
        ),
      );
    }
    last = idx + tok.length;
  }
  if (last < text.length) pushText(text.slice(last));
  return nodes;
}

export function Caret() {
  return <span className="ask-caret ml-[2px] inline-block h-[17px] w-[2px] translate-y-[3px] rounded-[1px] bg-text" />;
}

function CodeBlock({ text, caret }: { text: string; caret: ReactNode }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 2500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <div className="group/code relative">
      <pre className="m-0 overflow-x-auto whitespace-pre rounded-[10px] bg-bg-sub p-3 font-mono text-[13px] leading-[20px]">
        <code>{text}</code>
        {caret}
      </pre>
      <button
        type="button"
        aria-label="复制代码"
        onClick={() => writeText(text).then(() => setDone(true), () => {})}
        className="absolute right-2 top-2 flex h-[24px] w-[24px] items-center justify-center rounded-[6px] bg-bg text-text-2 opacity-0 shadow-[0_0_0_0.5px_var(--line)] transition-opacity duration-fast ease-standard hover:text-text group-hover/code:opacity-100"
      >
        <span className="grid place-items-center">
          <Copy size={13} className="transition-opacity duration-fast ease-standard" style={{ gridArea: "1 / 1", opacity: done ? 0 : 1 }} />
          <Check size={13} className="transition-opacity duration-fast ease-standard" style={{ gridArea: "1 / 1", opacity: done ? 1 : 0 }} />
        </span>
      </button>
    </div>
  );
}

function render(b: Block, caret: boolean, ctx: Ctx): ReactNode {
  const c = caret ? <Caret /> : null;
  switch (b.t) {
    case "p":
      return <p className="m-0">{inline(b.text, ctx)}{c}</p>;
    case "h": {
      // 标题上 20 下 8：容器 gap 是 12，所以上边距 +8、下边距 −4
      const size = b.level === 1 ? "text-[20px] leading-[28px]" : b.level === 2 ? "text-[18px] leading-[26px]" : "text-[16px] leading-[24px]";
      return <div className={`${size} mb-[-4px] mt-[8px] font-semibold first:mt-0`}>{inline(b.text, ctx)}{c}</div>;
    }
    case "code":
      return <CodeBlock text={b.text} caret={c} />;
    case "quote":
      return <blockquote className="m-0 border-l-2 border-line pl-3 text-text-2">{inline(b.text, ctx)}{c}</blockquote>;
    case "list":
      return (
        <ul className="m-0 flex list-none flex-col gap-[6px] p-0">
          {b.items.map((it, i) => (
            <li key={i} className="relative pl-[20px]">
              {b.ordered ? (
                <span className="absolute left-0 top-0 w-[16px] text-right text-[14px] tabular-nums text-text-3">{i + 1}.</span>
              ) : (
                <span className="absolute left-[6px] top-[11px] h-[5px] w-[5px] rounded-full bg-text-3" />
              )}
              {inline(it, ctx)}
              {caret && i === b.items.length - 1 ? <Caret /> : null}
            </li>
          ))}
        </ul>
      );
    case "table":
      return (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px] leading-[20px]">
            <thead>
              <tr>
                {b.head.map((h, i) => (
                  <th key={i} className="border-b-hair border-line px-3 py-2 font-semibold first:pl-0" style={{ textAlign: b.align[i] ?? "left" }}>
                    {inline(h, ctx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, ri) => (
                <tr key={ri}>
                  {b.head.map((_, i) => (
                    <td key={i} className="border-b-hair border-line px-3 py-2 align-top first:pl-0" style={{ textAlign: b.align[i] ?? "left" }}>
                      {inline(r[i] ?? "", ctx)}
                      {caret && ri === b.rows.length - 1 && i === b.head.length - 1 ? <Caret /> : null}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "hr":
      return <div className="h-[0.5px] bg-line" />;
  }
}

export default function Markdown({ text, caret = false, sources, onCite }: { text: string; caret?: boolean; sources?: Source[]; onCite?: (n: number | null) => void }) {
  const blocks = parse(text);
  const ctx: Ctx = { sources: new Map((sources ?? []).map((s) => [s.n, s])), onCite };
  // 还没有文字时，光标单独占一行
  if (!blocks.length) return caret ? <p className="m-0"><Caret /></p> : null;
  return (
    <div className="flex select-text flex-col gap-3 text-[16px] leading-[27px] text-text">
      {blocks.map((b, i) => (
        <Fragment key={i}>{render(b, caret && i === blocks.length - 1, ctx)}</Fragment>
      ))}
    </div>
  );
}
