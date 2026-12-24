// 回答的「过程」：一条细时间线（思考、搜索、模型调用工具前说的话）+ 来源卡片条。
// 过程退在回答后面：回答完成后自动收起成一行摘要，点击展开。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "motion/react";
import { AlertCircle, Brain, ChevronDown, ChevronRight, FilePlus2, Globe, Loader2, MessageSquare, Wrench } from "lucide-react";
import { Strip } from "../collector/FileRow";
import { motionTokens } from "../../lib/motion";
import { Favicon } from "./parts";
import { fmtSize } from "./Files";
import type { Source, Step, Turn } from "./types";

const isSearch = (name: string) => /search/i.test(name);
const secs = (ms: number) => (ms / 1000).toFixed(1);

/** 时间线上的一步：图标落在竖线上（16 的图标位，底色盖住竖线），竖线串到下一步的图标 */
function Row({ icon, last, children }: { icon: ReactNode; last: boolean; children: ReactNode }) {
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={motionTokens.mid} className="relative">
      <span className="absolute left-[-28px] top-[2px] z-[1] flex h-[16px] w-[16px] items-center justify-center bg-bg text-text-3">{icon}</span>
      {/* 从本步图标中心连到下一步图标中心：行高之外还有步间距 8 + 下一步图标中心 10 */}
      {!last && <span className="absolute left-[-20.5px] top-[10px] w-px bg-line" style={{ bottom: -18 }} />}
      {children}
    </motion.div>
  );
}

const text13 = "text-[13px] leading-[20px]";

function ThinkStep({ s, live }: { s: Extract<Step, { kind: "think" }>; live: boolean }) {
  const [open, setOpen] = useState(false);
  const show = live || open;
  const done = s.t1 !== undefined;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // 展开看全文：从头看；实时窗口靠 justify-end 贴着底，不用滚
    if (open && box.current) box.current.scrollTop = 0;
  }, [open]);
  return (
    <div>
      {live ? (
        <div className={`${text13} ask-breathe text-text-2`}>正在思考</div>
      ) : (
        <button
          type="button"
          disabled={!s.text}
          onClick={() => setOpen((v) => !v)}
          className={`${text13} flex items-center gap-[2px] text-text-2 transition-colors duration-fast ease-standard enabled:hover:text-text`}
        >
          思考了 {secs((s.t1 ?? s.t0) - s.t0)} 秒
          {s.text && <ChevronRight size={12} className="transition-transform duration-fast ease-standard" style={{ transform: open ? "rotate(90deg)" : "none" }} />}
        </button>
      )}
      <AnimatePresence initial={false}>
        {show && (
          <motion.div
            key="win"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={motionTokens.mid}
            className="overflow-hidden"
          >
            {live && !done ? (
              // 字幕式窗口：最多 3 行，贴着底，新字出现时旧的往上走，上缘渐隐
              <div
                className={`${text13} mt-1 flex max-h-[60px] flex-col justify-end overflow-hidden whitespace-pre-wrap break-words text-text-3`}
                style={{ WebkitMaskImage: "linear-gradient(to bottom, transparent 0, #000 22px)", maskImage: "linear-gradient(to bottom, transparent 0, #000 22px)" }}
              >
                <div className="shrink-0">{s.text}</div>
              </div>
            ) : (
              <div ref={box} className={`${text13} xc-noscroll mt-1 max-h-[240px] select-text overflow-y-auto whitespace-pre-wrap break-words text-text-3`}>
                {s.text}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function ToolStep({ s }: { s: Extract<Step, { kind: "tool" }> }) {
  const search = isSearch(s.name);
  const isFile = s.name === "create_file";
  const hosts: Source[] = [];
  for (const x of s.sources) if (!hosts.some((h) => h.host === x.host)) hosts.push(x);
  const stack = hosts.slice(0, 5);
  const fail = s.state === "fail";
  const ok = s.state === "ok";
  const layer = "transition-opacity duration-fast ease-standard";
  return (
    <div className={`${text13} flex min-h-[20px] items-center gap-3`}>
      <span className={`min-w-0 flex-1 truncate ${fail ? "text-fail" : "text-text-2"}`}>
        {fail ? (isFile ? "生成文件失败" : search ? "搜索失败" : `${s.name} 失败`) : isFile ? `生成 ${s.file?.name ?? s.query}` : search ? `搜索 “${s.query}”` : `调用 ${s.name}`}
        {fail && s.summary && <span className="ml-2 text-text-3">{s.summary}</span>}
      </span>
      <span className="grid shrink-0 items-center justify-items-end">
        <Loader2 size={12} className={`animate-spin text-text-3 ${layer}`} style={{ gridArea: "1 / 1", opacity: s.state === "running" ? 1 : 0 }} />
        <span className={`flex items-center gap-2 text-text-3 ${layer}`} style={{ gridArea: "1 / 1", opacity: ok ? 1 : 0 }}>
          {stack.length > 0 ? (
            <>
              <span className="flex items-center">
                {stack.map((h, i) => (
                  <span key={h.host} style={{ marginLeft: i ? -6 : 0 }}>
                    <Favicon src={h.logo} host={h.host} size={16} ring />
                  </span>
                ))}
              </span>
              <span className="tabular-nums">{s.sources.length} 个结果</span>
            </>
          ) : (
            <span className="max-w-[160px] truncate tabular-nums">{s.file ? fmtSize(s.file.bytes) : s.summary}</span>
          )}
        </span>
      </span>
    </div>
  );
}

function summaryOf(turn: Turn): string[] {
  const think = turn.steps.reduce((a, s) => (s.kind === "think" ? a + ((s.t1 ?? s.t0) - s.t0) : a), 0);
  const tools = turn.steps.filter((s) => s.kind === "tool");
  const searches = tools.filter((s) => s.kind === "tool" && isSearch(s.name)).length;
  const files = tools.filter((s) => s.kind === "tool" && s.name === "create_file").length;
  const others = tools.length - searches - files;
  const parts: string[] = [];
  if (turn.steps.some((s) => s.kind === "think")) parts.push(`思考 ${secs(think)} 秒`);
  if (searches) parts.push(`搜索 ${searches} 次`);
  if (files) parts.push(`生成文件 ${files} 个`);
  if (others) parts.push(`调用工具 ${others} 次`);
  if (turn.sources.length) parts.push(`${turn.sources.length} 个来源`);
  return parts.length ? parts : [`${turn.steps.length} 个步骤`];
}

export function Timeline({ turn }: { turn: Turn }) {
  const streaming = turn.status === "streaming";
  const [open, setOpen] = useState(true);
  // 只有一步思考时不要摘要行（摘要和那一步说的是同一件事），思考步自己可以展开收起
  const solo = turn.steps.length === 1 && turn.steps[0].kind === "think";
  // 回答中展开，完成后自动收起；重新回答时再展开
  useEffect(() => setOpen(streaming || solo), [streaming, solo]);

  const last = turn.steps[turn.steps.length - 1];
  const liveThink = streaming && last?.kind === "think" && last.t1 === undefined;
  const running = turn.steps.some((s) => s.kind === "tool" && s.state === "running");
  // 还没有任何文字、也没有正在进行的步骤：补一行「正在思考」，时间线本身就是进度
  const pending = streaming && !turn.text && !running && !liveThink;
  if (!turn.steps.length && !pending) return null;

  return (
    <div className="mt-4">
      <motion.div initial={false} animate={{ height: streaming || solo ? 0 : 20, opacity: streaming || solo ? 0 : 1 }} transition={motionTokens.mid} className="overflow-hidden">
        <button
          type="button"
          tabIndex={streaming || solo ? -1 : 0}
          onClick={() => setOpen((v) => !v)}
          className={`${text13} flex items-center gap-1 text-text-3 transition-colors duration-fast ease-standard hover:text-text-2`}
        >
          {/* 各项之间只用留白分隔，不用「·」 */}
          <span className="flex items-center gap-3">
            {summaryOf(turn).map((p) => (
              <span key={p}>{p}</span>
            ))}
          </span>
          <ChevronDown size={14} className="transition-transform duration-mid ease-standard" style={{ transform: open ? "rotate(180deg)" : "none" }} />
        </button>
      </motion.div>
      <motion.div initial={false} animate={{ height: open ? "auto" : 0, opacity: open ? 1 : 0 }} transition={motionTokens.mid} className="overflow-hidden">
        <div className={`flex flex-col gap-2 pl-[28px] ${streaming || solo ? "" : "pt-2"}`}>
          {turn.steps.map((s, i) => {
            const isLast = i === turn.steps.length - 1 && !pending;
            if (s.kind === "think")
              return (
                <Row key={s.id} icon={<Brain size={14} />} last={isLast}>
                  <ThinkStep s={s} live={streaming && s.t1 === undefined} />
                </Row>
              );
            if (s.kind === "tool")
              return (
                <Row key={s.id} icon={s.name === "create_file" ? <FilePlus2 size={14} /> : isSearch(s.name) ? <Globe size={14} /> : <Wrench size={14} />} last={isLast}>
                  <ToolStep s={s} />
                </Row>
              );
            return (
              <Row key={s.id} icon={s.warn ? <AlertCircle size={14} /> : <MessageSquare size={14} />} last={isLast}>
                <div className={`${text13} select-text whitespace-pre-wrap break-words text-text-2`}>{s.text}</div>
              </Row>
            );
          })}
          <AnimatePresence initial={false}>
            {pending && (
              <motion.div key="pending" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={motionTokens.fast} className="relative">
                <span className="absolute left-[-28px] top-[2px] z-[1] flex h-[16px] w-[16px] items-center justify-center bg-bg text-text-3">
                  <Brain size={14} />
                </span>
                <div className={`${text13} ask-breathe text-text-2`}>正在思考</div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </motion.div>
    </div>
  );
}

/** 来源条：横向滑动卡片（沿用采集页文件行的 Strip：两端渐隐、竖向滚轮也能横滑），按编号排；搜索返回时逐张淡入 */
export function SourceStrip({ sources, highlight }: { sources: Source[]; highlight: number | null }) {
  if (!sources.length) return null;
  return (
    <div className="mt-4">
      {/* 上下各留 2px：悬停时卡片抬起 1px、高亮描边不被滑动容器裁掉 */}
      <Strip className="xc-noscroll -my-[2px] flex gap-[10px] overflow-x-auto overscroll-x-contain py-[2px]">
        {sources.map((s) => (
          <motion.div
            key={s.n}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ ...motionTokens.mid, delay: (s.order ?? 0) * 0.04 }}
            className="shrink-0"
          >
            <button
              type="button"
              onClick={() => invoke("ask_open_url", { url: s.url }).catch(() => {})}
              className="flex h-[72px] w-[200px] flex-col justify-between rounded-[12px] bg-bg-sub px-3 py-[10px] text-left transition-[background-color,transform,box-shadow] duration-fast ease-standard hover:-translate-y-px hover:bg-[color-mix(in_srgb,var(--bg-sub),var(--text)_5%)]"
              style={{ boxShadow: `inset 0 0 0 1.5px ${highlight === s.n ? "var(--accent)" : "transparent"}` }}
            >
              <span className="flex items-center gap-[6px]">
                <Favicon src={s.logo} host={s.host} size={14} />
                <span className="min-w-0 flex-1 truncate text-[12px] leading-[16px] text-text-2">{s.host}</span>
                <span className="text-[12px] leading-[16px] tabular-nums text-text-3">{s.n}</span>
              </span>
              <span className="line-clamp-2 text-[13px] leading-[18px] text-text">{s.title}</span>
            </button>
          </motion.div>
        ))}
      </Strip>
    </div>
  );
}
