// openai SDK 的替身（vite.config.ts 里把 "openai" 指到这里）。
// pi-ai 的 openai-completions 只用到 SDK 的一个调用：
//   client.chat.completions.create(params, opts).withResponse() → { data: 流式 chunk, response }
// 这里用 fetch + SSE 解析实现它，省掉约 390KB 的 SDK。fetch 是 agent.ts 传进来的 rustFetch。
// 升级 pi 版本时要重新确认它对 openai SDK 的用法没变（只搜 `client.` 和 `from "openai`）。
type Headers_ = Record<string, string | null>;
interface Options {
  apiKey: string;
  baseURL: string;
  fetch?: typeof fetch;
  defaultHeaders?: Headers_;
}

/** 非 2xx 时抛出：pi 的重试逻辑读 status 和 headers */
export class APIError extends Error {
  constructor(
    public status: number | undefined,
    public error: unknown,
    message: string,
    public headers?: Headers,
  ) {
    super(message);
  }
}

async function* sse(res: Response): AsyncGenerator<unknown> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const d = line.slice(5).trim();
      if (d === "[DONE]") return;
      const j = JSON.parse(d) as { error?: { message?: string } };
      if (j?.error) throw new APIError(undefined, j.error, j.error.message ?? "接口返回错误");
      yield j;
    }
  }
}

export default class OpenAI {
  constructor(private o: Options) {}

  chat = {
    completions: {
      create: (params: unknown, opts?: { signal?: AbortSignal }) => ({ withResponse: () => this.post(params, opts) }),
    },
  };

  private async post(params: unknown, opts?: { signal?: AbortSignal }) {
    const h: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream", authorization: `Bearer ${this.o.apiKey}` };
    for (const [k, v] of Object.entries(this.o.defaultHeaders ?? {})) {
      if (v === null) delete h[k.toLowerCase()];
      else h[k.toLowerCase()] = v;
    }
    const url = `${this.o.baseURL.replace(/\/$/, "")}/chat/completions`;
    const response = await (this.o.fetch ?? fetch)(url, { method: "POST", headers: h, body: JSON.stringify(params), signal: opts?.signal });
    if (!response.ok) {
      const text = await response.text();
      let body: { error?: { message?: string }; message?: string } | undefined;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      throw new APIError(response.status, body ?? text, body?.error?.message ?? body?.message ?? text.slice(0, 200), response.headers);
    }
    return { data: sse(response), response };
  }
}
