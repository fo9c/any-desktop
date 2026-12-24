// 智能体循环：pi-agent-core（循环、工具、状态）+ pi-ai（openai-completions 适配，各家兼容差异由它处理）。
// 跑在 webview 里，但网络和 Key 都在 Rust：
// - 模型请求经 rustFetch → Rust 的 llm_fetch 发出。Rust 只放行设置里的接口地址，并换上真 Key；前端只有占位串。
// - 系统提示词、工具清单来自 ask_prepare；工具执行（MCP、生成文件）走 ask_tool_call。
// 对 View 的约定和原来的 ask_send 一样：传入历史 + 新问题，按顺序吐出 AskEvent（形状见 types.ts）。
import { Channel, invoke } from "@tauri-apps/api/core";
import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { AssistantMessage, Message, Model, UserMessage } from "@earendil-works/pi-ai";
import type { AskEvent, ContextParts, FileInfo, Source, Usage } from "./types";

const MAX_ROUNDS = 8;
/** 搜索结果交给模型的精简文本总长上限 */
const MAX_SOURCES_TEXT_CHARS = 6000;
/** 前端只有这个占位串；Rust 收到请求后丢掉它，换成真 Key */
const KEY_PLACEHOLDER = "held-by-rust";

// ---------- 经 Rust 发请求的 fetch ----------

type FetchMsg = { t: "head"; status: number; headers: [string, string][] } | { t: "data"; s: string } | { t: "end" } | { t: "err"; m: string };
let fetchSeq = Math.floor(Math.random() * 1e9);

const rustFetch: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const headers: [string, string][] = [];
  new Headers(init?.headers).forEach((v, k) => headers.push([k, v]));
  const body = typeof init?.body === "string" ? init.body : null;
  const signal = init?.signal ?? undefined;
  const id = ++fetchSeq;
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    let head = false;
    let closed = false;
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => void (ctl = c),
      cancel: () => void invoke("llm_abort", { id }).catch(() => {}),
    });
    const fail = (e: unknown) => {
      if (closed) return;
      closed = true;
      if (head) ctl.error(e);
      else reject(e);
    };
    const ch = new Channel<FetchMsg>();
    ch.onmessage = (m) => {
      if (closed) return;
      if (m.t === "head") {
        head = true;
        resolve(new Response(m.status === 204 || m.status === 304 ? null : stream, { status: m.status, headers: m.headers }));
      } else if (m.t === "data") ctl.enqueue(enc.encode(m.s));
      else if (m.t === "end") {
        closed = true;
        ctl.close();
      } else fail(new TypeError(m.m));
    };
    signal?.addEventListener("abort", () => {
      invoke("llm_abort", { id }).catch(() => {});
      fail(new DOMException("Aborted", "AbortError"));
    });
    invoke("llm_fetch", { id, url, method: init?.method ?? "GET", headers, body, on: ch }).catch((e) => fail(new TypeError(String(e))));
  });
};

// ---------- 文字处理（从 ask.rs 移过来，行为不变） ----------

/** 没开工具能力时，个别模型会把 `<｜tool_call｜>…` 这类原始标记当文字吐出来。流式过滤：标记到行尾丢掉 */
const MARKERS = ["<｜", "<|", "<tool_call", "</tool_call"];
class ContentFilter {
  private held = "";
  private dropping = false;
  push(t: string): string {
    let out = "";
    for (const c of t) {
      if (this.dropping) {
        if (c === "\n") {
          this.dropping = false;
          out += c;
        }
      } else if (this.held) {
        this.held += c;
        if (MARKERS.some((m) => this.held.startsWith(m))) {
          this.held = "";
          this.dropping = true;
        } else if (!MARKERS.some((m) => m.startsWith(this.held))) {
          out += this.held;
          this.held = "";
        }
      } else if (c === "<") this.held = c;
      else out += c;
    }
    return out;
  }
  finish(): string {
    const h = this.held;
    this.held = "";
    return h;
  }
}
const stripMarkers = (s: string) => {
  const f = new ContentFilter();
  return f.push(s) + f.finish();
};

/** 估算 token：CJK 字符按 1 个，其他 4 个字符 1 个 */
function estTokens(s: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    const u = ch.codePointAt(0)!;
    if ((u >= 0x2e80 && u <= 0x9fff) || (u >= 0xac00 && u <= 0xd7af) || (u >= 0xf900 && u <= 0xfaff) || (u >= 0xff00 && u <= 0xffef) || (u >= 0x3000 && u <= 0x303f)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}
/** 估算消息里的文字 token：图片按 1000 计，不把 base64 当文字数；时间戳、用量等元数据不算 */
function estValue(v: unknown, key = ""): number {
  if (typeof v === "string") return key === "data" && v.length > 200 ? 1000 : estTokens(v);
  if (Array.isArray(v)) return v.reduce((a: number, x) => a + estValue(x), 0);
  if (v && typeof v === "object") return Object.entries(v).reduce((a, [k, x]) => a + (k === "usage" || k === "timestamp" ? 0 : estValue(x, k)), 0);
  return 0;
}

/** tool_start 里给前端显示的摘要：文件名，或参数里的 query，都没有就用参数 JSON 前 60 字 */
function queryOf(args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  if (typeof a.filename === "string" && a.filename.trim()) return a.filename.trim().slice(0, 80);
  if (typeof a.query === "string" && a.query.trim()) return a.query.trim().slice(0, 60);
  return JSON.stringify(args ?? {}).slice(0, 60);
}

const truncate = (s: string, n: number) => (Array.from(s).length <= n ? s : Array.from(s).slice(0, n).join("") + "…（已截断）");
const firstLine = (s: string) => Array.from(s.split("\n")[0] ?? "").slice(0, 80).join("");

/** pi 给的报错形如 `404: {"error":{"message":"…"}}`，整理成原来的「接口返回 404：…」 */
function niceError(m: string): string {
  const r = /^(\d{3}):?\s+([\s\S]*)$/.exec(m.trim());
  if (!r) return m;
  let msg = r[2];
  try {
    const j = JSON.parse(msg);
    msg = j?.error?.message ?? (typeof j?.error === "string" ? j.error : undefined) ?? j?.message ?? msg;
  } catch {
    // 不是 JSON，原样
  }
  return `接口返回 ${r[1]}：${Array.from(String(msg).trim()).slice(0, 200).join("")}`;
}

// ---------- 一次提问 ----------

interface Prepared {
  base_url: string;
  model: string;
  extra: Record<string, unknown>;
  system: string;
  tools: { name: string; description: string; parameters: object }[];
  warnings: string[];
}
interface ToolResult {
  ok: boolean;
  text: string;
  pages: Omit<Source, "n">[];
  file?: FileInfo;
}
interface ToolDetails {
  summary: string;
  sources: Source[];
  file?: FileInfo;
}

function makeModel(p: Prepared): Model<"openai-completions"> {
  return {
    id: p.model,
    name: p.model,
    api: "openai-completions",
    provider: "gongjutai",
    baseUrl: p.base_url,
    reasoning: false, // 不让 pi 发思考参数：和原来一样由模型默认决定，或用户在「附加参数」里写；思考流照样解析
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 32_000,
  };
}

let current: { agent?: Agent; stopped: boolean; done: Promise<void> } | null = null;

/** 停止当前回答（准备阶段按下也算） */
export function askStop() {
  if (!current) return;
  current.stopped = true;
  current.agent?.abort();
}

export async function askSend(opts: { history: Message[]; user: UserMessage; webSearch: boolean; makeFiles: boolean; onEvent: (ev: AskEvent) => void }): Promise<void> {
  // 上一个回答还没收尾（比如刚点了「新问题」）：先让它停下
  if (current) {
    askStop();
    await current.done.catch(() => {});
  }
  let finish!: () => void;
  const run = { stopped: false, done: new Promise<void>((r) => (finish = r)) } as NonNullable<typeof current>;
  current = run;
  try {
    await runOnce(run, opts);
  } finally {
    finish();
    if (current === run) current = null;
  }
}

async function runOnce(run: NonNullable<typeof current>, { history, user, webSearch, makeFiles, onEvent: on }: Parameters<typeof askSend>[0]) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const prep = await invoke<Prepared>("ask_prepare", { webSearch, makeFiles });
  if (run.stopped) return on({ type: "stopped" });
  for (const message of prep.warnings) on({ type: "notice", message });

  const models = createModels();
  models.setProvider(
    createProvider({
      id: "gongjutai",
      name: "Any",
      baseUrl: prep.base_url,
      auth: { apiKey: { name: "Any", resolve: async () => ({ auth: { apiKey: KEY_PLACEHOLDER } }) } } as never,
      models: [makeModel(prep)],
      api: openAICompletionsApi(),
    }),
  );
  const model = models.getModel("gongjutai", prep.model)!;
  const identity = { userAgent: { custom: "gongjutai" }, attribution: null };

  // 本次回答内的来源编号簿：从 1 开始，跨多次搜索递增，同一 url 复用旧编号
  const book = new Map<string, number>();
  const failSummary = new Map<string, string>();
  const tools: AgentTool<object, ToolDetails>[] = prep.tools.map((t) => ({
    name: t.name,
    label: t.name,
    description: t.description,
    parameters: t.parameters,
    execute: async (toolCallId, params) => {
      const r = await invoke<ToolResult>("ask_tool_call", { name: t.name, args: params ?? {} });
      if (!r.ok) {
        failSummary.set(toolCallId, firstLine(r.text));
        throw new Error(r.text || "工具执行出错");
      }
      if (!r.pages.length) return { content: [{ type: "text", text: r.text }], details: { summary: firstLine(r.text), sources: [], file: r.file } };
      const sources: Source[] = r.pages.map((p) => {
        if (!book.has(p.url)) book.set(p.url, book.size + 1);
        return { ...p, n: book.get(p.url)! };
      });
      const text = truncate(sources.map((s) => `[${s.n}] ${s.title}｜${s.host}｜${s.snippet}｜${s.url}`).join("\n"), MAX_SOURCES_TEXT_CHARS);
      return { content: [{ type: "text", text }], details: { summary: `${sources.length} 个结果`, sources, file: r.file } };
    },
  }));

  let rounds = 0;
  let overRounds = false;
  const agent = new Agent({
    initialState: { systemPrompt: prep.system, model, tools, messages: history },
    streamFn: (m, ctx, o) => models.streamSimple(m, ctx, { ...o, apiKey: KEY_PLACEHOLDER, fetch: rustFetch, identity }),
    identity,
    // 请求体和原来保持一致：不发 pi 默认加的 store / max_completion_tokens；设置里的「附加参数」原样并进顶层
    onPayload: (payload) => {
      const p = { ...(payload as Record<string, unknown>) };
      delete p.store;
      delete p.max_completion_tokens;
      for (const [k, v] of Object.entries(prep.extra)) if (k !== "messages" && k !== "stream") p[k] = v;
      return p;
    },
    finishTurn: async ({ message }) => {
      if (rounds >= MAX_ROUNDS && message.content.some((c) => c.type === "toolCall")) {
        overRounds = true;
        return { action: "end" };
      }
      return undefined;
    },
  });
  run.agent = agent;
  const before = agent.state.messages.length;

  const usage: Usage = {};
  const add = (k: keyof Usage, n: number) => (usage[k] = (usage[k] ?? 0) + n);
  let promptLast: number | undefined;
  let completionLast: number | undefined;
  let context: ContextParts = { system: 0, tools: 0, messages: 0 };
  let firstMs: number | null = null;
  let toolCalls = 0;
  let toolMs = 0;
  let batchT0: number | null = null;
  let running = 0;
  let streamT0: number | null = null;
  let streamSecs = 0;
  let filter = new ContentFilter();
  let ended = false;
  const end = (ev: AskEvent) => {
    if (ended) return;
    ended = true;
    on(ev);
  };

  const unsub = agent.subscribe((e: AgentEvent) => {
    switch (e.type) {
      case "turn_start": {
        rounds++;
        on({ type: "round_start", round: rounds });
        filter = new ContentFilter();
        streamT0 = null;
        context = {
          system: estTokens(prep.system),
          tools: prep.tools.length ? estTokens(JSON.stringify(agent.state.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })))) : 0,
          messages: estValue(agent.state.messages.filter((m) => m.role !== "system")),
        };
        break;
      }
      case "message_update": {
        const a = e.assistantMessageEvent;
        if (a.type === "thinking_delta" || a.type === "text_delta") streamT0 ??= performance.now();
        if (a.type === "thinking_delta") on({ type: "reasoning", text: a.delta });
        else if (a.type === "text_delta") {
          const text = filter.push(a.delta);
          if (text) {
            firstMs ??= elapsed();
            on({ type: "delta", text });
          }
        }
        break;
      }
      case "message_end": {
        if (e.message.role !== "assistant") break;
        const tail = filter.finish();
        if (tail) on({ type: "delta", text: tail });
        if (streamT0 !== null) streamSecs += (performance.now() - streamT0) / 1000;
        const u = (e.message as AssistantMessage).usage;
        if (u && u.input + u.output + u.cacheRead + u.cacheWrite > 0) {
          const prompt = u.input + u.cacheRead + u.cacheWrite;
          add("prompt_tokens", prompt);
          add("completion_tokens", u.output);
          add("total_tokens", prompt + u.output);
          add("cached_tokens", u.cacheRead);
          if (u.reasoning) add("reasoning_tokens", u.reasoning);
          promptLast = prompt;
          completionLast = u.output;
        }
        break;
      }
      case "tool_execution_start":
        // 同一轮的工具并行执行：工具用时按「第一个开始 → 最后一个结束」算一次
        if (running++ === 0) batchT0 = performance.now();
        toolCalls++;
        on({ type: "tool_start", id: e.toolCallId, name: e.toolName, query: queryOf(e.args) });
        break;
      case "tool_execution_end": {
        if (--running === 0 && batchT0 !== null) toolMs += performance.now() - batchT0;
        const d = (e.result?.details ?? {}) as Partial<ToolDetails>;
        if (e.isError) {
          const text = (e.result?.content?.[0] as { text?: string } | undefined)?.text ?? "";
          on({ type: "tool_end", id: e.toolCallId, ok: false, summary: failSummary.get(e.toolCallId) ?? (firstLine(text) || "工具执行出错"), sources: [] });
        } else on({ type: "tool_end", id: e.toolCallId, ok: true, summary: d.summary ?? "", sources: d.sources ?? [], file: d.file });
        break;
      }
      case "agent_end": {
        const last = [...e.messages].reverse().find((m) => m.role === "assistant") as AssistantMessage | undefined;
        if (run.stopped || last?.stopReason === "aborted") return end({ type: "stopped" });
        if (last?.stopReason === "error") return end({ type: "error", message: niceError(last.errorMessage ?? "未知错误") });
        if (overRounds) return end({ type: "error", message: `工具调用超过 ${MAX_ROUNDS} 轮，已停止` });
        // 本次新增的消息（不含用户这条），前端接到历史后面；回答里的原始工具调用标记去掉
        const added = (agent.state.messages.slice(before) as Message[])
          .filter((m, i) => !(i === 0 && m.role === "user"))
          .map((m) => (m.role === "assistant" ? { ...m, content: m.content.map((c) => (c.type === "text" ? { ...c, text: stripMarkers(c.text) } : c)) } : m));
        const ms = elapsed();
        const tool = Math.round(Math.min(toolMs, ms));
        const out = usage.completion_tokens;
        end({
          type: "done",
          messages: added,
          usage,
          model: prep.model,
          ms,
          rounds,
          tool_calls: toolCalls,
          first_ms: firstMs,
          tool_ms: tool,
          model_ms: ms - tool,
          output_tps: out && streamSecs > 0.05 ? Math.round((out / streamSecs) * 10) / 10 : undefined,
          context,
          prompt_last: promptLast,
          completion_last: completionLast,
        });
        break;
      }
    }
  });
  try {
    await agent.prompt(user);
  } catch (err) {
    if (run.stopped) end({ type: "stopped" });
    else end({ type: "error", message: niceError(String((err as Error)?.message ?? err)) });
  } finally {
    unsub();
  }
  if (!ended) end(run.stopped ? { type: "stopped" } : { type: "error", message: "回答过程中出现内部错误" });
}

