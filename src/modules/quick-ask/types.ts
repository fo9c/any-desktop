// 快速问答的共用类型。AskEvent 由 agent.ts 产出（智能体循环在前端，网络和 Key 在 Rust）。
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";

export interface Source {
  n: number;
  title: string;
  url: string;
  host: string;
  logo: string;
  snippet: string;
  /** 前端用：同一次搜索里第几张，用来错开淡入 */
  order?: number;
}

/** 多轮累加的用量；字段可能缺（接口不返回时） */
export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
}

/** 附件（只在内存里：图片是缩好的 data URL，文件是抽出来的文字） */
export interface Att {
  id: number;
  status: "loading" | "ok";
  kind: "image" | "text";
  name: string;
  /** 图片：data:image/jpeg;base64,... */
  dataUrl?: string;
  /** 文件：抽出的文字（已截断到 2 万字内） */
  text?: string;
  chars?: number;
  truncated?: boolean;
}

/** ask_attach 的返回项 */
export interface AttachResult {
  kind: "image" | "text" | "error";
  name: string;
  data_url?: string;
  width?: number;
  height?: number;
  bytes?: number;
  text?: string;
  chars?: number;
  truncated?: boolean;
  error?: string;
}

/** create_file 生成的文件（保存在「下载」文件夹） */
export interface FileInfo {
  name: string;
  path: string;
  bytes: number;
  ext: string;
}

/** 最后一次请求里各部分的估算 token */
export interface ContextParts {
  system: number;
  tools: number;
  messages: number;
}

/** 用户消息里的一段：文字或图片（pi-ai 的格式，图片是 base64 + mimeType） */
export type ContentPart = TextContent | ImageContent;

/** 对话历史里的一条消息（pi-ai 的格式：user / assistant / toolResult） */
export type ApiMessage = Message;

export type AskEvent =
  | { type: "delta"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "round_start"; round: number }
  | { type: "tool_start"; id: string; name: string; query: string }
  | { type: "tool_end"; id: string; ok: boolean; summary: string; sources: Source[]; file?: FileInfo }
  | { type: "notice"; message: string }
  | {
      type: "done";
      messages: ApiMessage[];
      usage: Usage;
      model: string;
      ms: number;
      rounds: number;
      tool_calls: number;
      first_ms: number | null;
      tool_ms?: number;
      model_ms?: number;
      output_tps?: number;
      context?: ContextParts;
      prompt_last?: number;
      completion_last?: number;
    }
  | { type: "error"; message: string }
  | { type: "stopped" };

export type Step =
  | { kind: "think"; id: string; text: string; t0: number; t1?: number }
  | { kind: "note"; id: string; text: string; warn?: boolean }
  | { kind: "tool"; id: string; name: string; query: string; state: "running" | "ok" | "fail"; summary: string; sources: Source[]; file?: FileInfo };

export interface Turn {
  id: number;
  question: string;
  /** 这一轮带的附件（对话里显示缩略图 / 文件胶囊，重新回答时原样再发） */
  atts: Att[];
  status: "streaming" | "done" | "error" | "stopped";
  /** 当前这一轮的回答文字（调用工具前说的话会被挪进 steps） */
  text: string;
  steps: Step[];
  sources: Source[];
  /** 开始提问时历史的长度：重新回答时回退到这里 */
  histLen: number;
  error?: string;
  meta?: Meta;
}

export interface Meta {
  model: string;
  ms: number;
  rounds: number;
  toolCalls: number;
  firstMs: number | null;
  usage: Usage;
  toolMs?: number;
  modelMs?: number;
  outputTps?: number;
  context?: ContextParts;
  promptLast?: number;
  completionLast?: number;
}
