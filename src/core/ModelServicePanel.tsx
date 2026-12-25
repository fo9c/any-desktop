// 设置 → 账号授权 → 模型服务：快速问答用的 OpenAI 兼容接口。完整 Key 只在后端，这里只拿到末 4 位提示。
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, motion } from "motion/react";
import { ChevronDown, Sparkles } from "lucide-react";
import { Disclosure } from "./AccountsSection";
import { Button } from "../ui";
import { TagChip } from "../modules/collector/Chip";
import { useOnPageActivate } from "../lib/pageActive";
import { motionTokens } from "../lib/motion";

interface ConfigView {
  base_url: string;
  model: string;
  extra: string;
  mcp_servers: string[];
  has_key: boolean;
  key_hint: string;
  context_window: number;
  context_window_auto: boolean;
}

const input =
  "h-[32px] w-full rounded-control bg-bg px-3 text-body text-text outline-none shadow-[0_0_0_0.5px_var(--line)] transition-shadow duration-fast ease-standard placeholder:text-text-3 focus:shadow-[0_0_0_2px_var(--accent)] select-text";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-body text-text-2">{label}</div>
      {children}
    </div>
  );
}

/** 两段文字叠放交叉淡化，宽度取较宽的一段，切换不跳变 */
function SwapText({ a, b, showB }: { a: string; b: string; showB: boolean }) {
  const cls = "transition-opacity duration-fast ease-standard";
  return (
    <span className="grid">
      <span className={cls} style={{ gridArea: "1 / 1", opacity: showB ? 0 : 1 }}>{a}</span>
      <span className={cls} style={{ gridArea: "1 / 1", opacity: showB ? 1 : 0 }}>{b}</span>
    </span>
  );
}

interface McpTest {
  state: "busy" | "ok" | "err";
  tools?: string[];
  msg?: string;
}

export default function ModelServicePanel() {
  const [cfg, setCfg] = useState<ConfigView | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [extra, setExtra] = useState("");
  const [ctxWin, setCtxWin] = useState(""); // 空 = 自动
  const [mcp, setMcp] = useState<string[]>([]);
  const [mcpTests, setMcpTests] = useState<Record<number, McpTest>>({});
  const [models, setModels] = useState<string[]>([]);
  const [listOpen, setListOpen] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState(false);

  function apply(c: ConfigView) {
    setCfg(c);
    setBaseUrl(c.base_url);
    setModel(c.model);
    setExtra(c.extra);
    setCtxWin(c.context_window_auto ? "" : String(c.context_window));
    setMcp(c.mcp_servers ?? []);
    setMcpTests({});
    setApiKey("");
  }
  const load = () => {
    invoke<ConfigView>("ask_config_get").then(apply, () => {});
  };
  useEffect(load, []);
  useOnPageActivate(load);

  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 2500);
    return () => clearTimeout(t);
  }, [saved]);

  const shown = useMemo(() => {
    const q = model.trim().toLowerCase();
    return models.filter((m) => !q || m.toLowerCase().includes(q));
  }, [models, model]);

  async function fetchModels() {
    setErr("");
    setFetching(true);
    try {
      const list = await invoke<string[]>("ask_models", { baseUrl: baseUrl.trim() || null, apiKey: apiKey.trim() || null });
      setModels(list);
      setListOpen(true);
    } catch (e) {
      setErr(String(e));
    } finally {
      setFetching(false);
    }
  }

  async function testMcp(i: number) {
    const url = mcp[i]?.trim();
    if (!url) return;
    setMcpTests((t) => ({ ...t, [i]: { state: "busy" } }));
    try {
      const tools = await invoke<string[]>("ask_mcp_test", { url, apiKey: apiKey.trim() || null });
      setMcpTests((t) => ({ ...t, [i]: { state: "ok", tools } }));
    } catch (e) {
      setMcpTests((t) => ({ ...t, [i]: { state: "err", msg: String(e) } }));
    }
  }

  function editMcp(i: number, v: string) {
    setMcp((l) => l.map((x, j) => (j === i ? v : x)));
    setMcpTests((t) => {
      const n = { ...t };
      delete n[i];
      return n;
    });
  }

  async function save() {
    setErr("");
    if (ctxWin.trim() && !/^[1-9]\d*$/.test(ctxWin.trim())) {
      setErr("上下文窗口要填正整数，或留空自动");
      return;
    }
    try {
      await invoke("ask_config_set", { baseUrl, apiKey: apiKey.trim() || null, model, extra, mcpServers: mcp.map((u) => u.trim()).filter(Boolean), contextWindow: ctxWin.trim() ? Number(ctxWin) : null });
      apply(await invoke<ConfigView>("ask_config_get"));
      setSaved(true);
    } catch (e) {
      setErr(String(e));
    }
  }

  async function clear() {
    const ok = await confirm("将删除本机保存的接口地址、API Key 和模型设置。", {
      title: "清除模型服务",
      kind: "warning",
      okLabel: "清除",
      cancelLabel: "取消",
    });
    if (!ok) return;
    await invoke("ask_config_clear");
    setModels([]);
    setErr("");
    apply({ base_url: "", model: "", extra: "", mcp_servers: [], has_key: false, key_hint: "", context_window: 128000, context_window_auto: true });
  }

  const configured = !!cfg && (cfg.has_key || !!cfg.base_url || !!cfg.model);

  return (
    <div>
      {/* 接口配置默认收起，点整行展开 */}
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="set-row clickable" style={{ width: "calc(100% + 20px)" }}>
        <div className="set-row-left">
          <div className="set-icon-badge purple">
            <Sparkles size={15} />
          </div>
          <div style={{ textAlign: "left", minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className="set-row-title">模型服务</span>
              {configured && <span className="set-status-pill ok">{cfg?.model || "已配置"}</span>}
            </div>
            <div className="set-row-sub">
              为 Annie 快速问答配置 OpenAI 兼容接口、API Key 与 MCP 扩展服务器
            </div>
          </div>
        </div>
        <div className="set-row-right">
          <span style={{ fontSize: 12, color: "var(--text-3)" }}>{open ? "收起" : configured ? "编辑" : "配置"}</span>
          <ChevronDown
            size={15}
            className="shrink-0 text-text-3 transition-transform duration-mid ease-standard"
            style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)" }}
          />
        </div>
      </button>

      <Disclosure open={open}>
      <div className="set-subpanel">
      <div className="flex flex-col gap-4">
        <Field label="接口地址">
          <input className={input} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
        </Field>
        <Field label="API Key">
          <input
            className={input}
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={cfg?.has_key ? `${cfg.key_hint}（留空表示不修改）` : "sk-…"}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Field label="模型">
          <div className="flex gap-2">
            <input
              className={input}
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                if (models.length) setListOpen(true);
              }}
              onFocus={() => models.length && setListOpen(true)}
              onBlur={() => setListOpen(false)}
              placeholder="例如 deepseek-v4.1-flash-1017"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
            <Button onClick={fetchModels} disabled={fetching}>
              <SwapText a="获取列表" b="获取中…" showB={fetching} />
            </Button>
          </div>
          <AnimatePresence initial={false}>
            {listOpen && shown.length > 0 && (
              <motion.div
                key="list"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={motionTokens.fast}
                className="overflow-hidden"
              >
                <div className="mt-1 max-h-[256px] overflow-y-auto rounded-control bg-bg p-1 shadow-[0_0_0_0.5px_var(--line)]">
                  {shown.map((m) => (
                    <button
                      key={m}
                      type="button"
                      // mousedown 先于输入框失焦，阻止它才能点到选项
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setModel(m);
                        setListOpen(false);
                      }}
                      className="block h-[28px] w-full truncate rounded-[4px] px-2 text-left text-body text-text hover:bg-fill-selected"
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </Field>
        <Field label="上下文窗口">
          <div className="relative">
            <input className={`${input} pr-[56px]`} inputMode="numeric" value={ctxWin} onChange={(e) => setCtxWin(e.target.value.replace(/[^\d]/g, ""))} placeholder="自动" spellCheck={false} autoComplete="off" />
            <span className="pointer-events-none absolute right-3 top-0 flex h-[32px] items-center text-body text-text-3">token</span>
          </div>
        </Field>
        <Field label="MCP 服务器">
          <div className="flex flex-col gap-2">
            {mcp.map((u, i) => {
              const t = mcpTests[i];
              return (
                <div key={i}>
                  <div className="flex items-center gap-3">
                    <input
                      className={input}
                      value={u}
                      onChange={(e) => editMcp(i, e.target.value)}
                      placeholder="https://…/mcp"
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                    />
                    <button
                      type="button"
                      disabled={!u.trim() || t?.state === "busy"}
                      onClick={() => testMcp(i)}
                      className="shrink-0 text-body font-medium text-accent transition-colors duration-fast ease-standard disabled:text-text-3"
                    >
                      <SwapText a="测试" b="测试中…" showB={t?.state === "busy"} />
                    </button>
                  </div>
                  <AnimatePresence initial={false}>
                    {(t?.state === "ok" || t?.state === "err") && (
                      <motion.div
                        key="res"
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        transition={motionTokens.fast}
                        className="overflow-hidden"
                      >
                        {t.state === "ok" ? (
                          <div className="flex flex-wrap gap-1 pt-2">
                            {t.tools?.map((n) => (
                              <TagChip key={n}>{n}</TagChip>
                            ))}
                          </div>
                        ) : (
                          <div className="select-text pt-1 text-body text-fail">{t.msg}</div>
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
            <div>
              <button
                type="button"
                onClick={() => setMcp((l) => [...l, ""])}
                className="text-body font-medium text-accent transition-opacity duration-[80ms] active:opacity-50"
              >
                添加服务器
              </button>
            </div>
          </div>
          <div className="mt-1 text-body text-text-3">用同一个 API Key 连接；工具会自动交给模型调用</div>
        </Field>
        <Field label="附加参数（可选，JSON）">
          <textarea
            className={`${input} h-auto resize-none py-[6px] font-mono text-mono`}
            rows={3}
            value={extra}
            onChange={(e) => setExtra(e.target.value)}
            placeholder={'{"enable_thinking": false}'}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <div className="mt-1 text-body text-text-3">原样合并进请求体，例如关闭思考、开启联网</div>
        </Field>

        <div className="flex items-center gap-3">
          <Button variant="primary" onClick={save}>
            <SwapText a="保存" b="已保存" showB={saved} />
          </Button>
          {configured && <Button onClick={clear}>清除</Button>}
          {err && <span className="min-w-0 select-text text-body text-fail">{err}</span>}
        </div>
      </div>
      </div>
      </Disclosure>
    </div>
  );
}
