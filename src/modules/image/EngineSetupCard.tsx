import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { CheckCircle2, Cpu, Download, HardDrive, ShieldCheck, Sparkles } from "lucide-react";
import { Button, PageTitle } from "../../ui";
import { formatBytes } from "../../services";

export interface AiEngineStatus {
  native_apple: boolean;
  runtime_ready: boolean;
  matte_ready: boolean;
  ocr_ready: boolean;
  models_dir: string;
  total_bytes: number;
}

interface DownloadProgress {
  kind: string;
  label: string;
  step: number;
  total_steps: number;
  downloaded: number;
  total: number | null;
  percent: number;
}

export default function EngineSetupCard({
  title,
  bar,
  kind,
  status,
  onReady,
}: {
  title: string;
  bar: React.ReactNode;
  kind: "matte" | "ocr";
  status: AiEngineStatus | null;
  onReady: (next: AiEngineStatus) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState<DownloadProgress | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    listen<DownloadProgress>("ai-engine-progress", (e) => {
      if (alive) setProg(e.payload);
    })
      .then((f) => {
        if (alive) off = f;
        else f();
      })
      .catch(() => {});
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  const isMatte = kind === "matte";
  const needRuntime = !(status?.runtime_ready ?? false);
  const approxSize = isMatte ? (needRuntime ? "约 55 MB" : "约 44 MB") : needRuntime ? "约 27 MB" : "约 16 MB";
  const allSize = needRuntime ? "约 71 MB" : "约 60 MB";

  async function startDownload(target: "matte" | "ocr" | "all") {
    setBusy(true);
    setErr(null);
    setProg({
      kind: target,
      label: "正在连接镜像源…",
      step: 1,
      total_steps: target === "all" ? 4 : isMatte ? 2 : 3,
      downloaded: 0,
      total: null,
      percent: 0,
    });
    try {
      const next = await invoke<AiEngineStatus>("ai_engine_download", { kind: target });
      onReady(next);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="px-gutter pb-page-bottom pt-page-header">
      <div className="flex max-w-page flex-col gap-page-title">
        <div className="flex items-center justify-between gap-4">
          <PageTitle>{title}</PageTitle>
          {bar}
        </div>

        <div
          className="flex flex-col items-center justify-center rounded-card bg-bg-sub text-center"
          style={{
            minHeight: 380,
            padding: "40px 28px",
            gap: 16,
            boxShadow: "inset 0 0 0 0.5px var(--line)",
          }}
        >
          <div
            className="grid h-[52px] w-[52px] place-items-center rounded-[14px]"
            style={{
              background: "color-mix(in srgb, var(--accent) 14%, transparent)",
              color: "var(--accent)",
            }}
          >
            <Sparkles size={22} strokeWidth={1.8} />
          </div>

          <div style={{ maxWidth: 460 }}>
            <div className="text-[16px] font-semibold text-text">
              {isMatte ? "按需下载本地智能抠图引擎（RMBG-1.4）" : "按需下载本地文字识别引擎（PP-OCRv4）"}
            </div>
            <div className="text-body text-text-2" style={{ marginTop: 6, lineHeight: "20px" }}>
              {isMatte
                ? `首次使用需下载${approxSize}本地推理模型（含 Microsoft 官方 ONNX Runtime）。人像、商品与发丝边缘精度媲美甚至优于系统原生方案。`
                : `首次使用需下载${approxSize}本地识别模型（含 Microsoft 官方 ONNX Runtime）。中英文混排、截图与复杂排版高精度纯离线识别。`}
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-center text-[11.5px] text-text-2"
            style={{ gap: "8px 18px" }}
          >
            <span className="inline-flex items-center" style={{ gap: 5 }}>
              <ShieldCheck size={13} style={{ color: "var(--ok)" }} />
              纯离线推理 · 不上传图片
            </span>
            <span className="inline-flex items-center" style={{ gap: 5 }}>
              <HardDrive size={13} style={{ color: "var(--accent)" }} />
              仅下载一次 · 升级永久复用
            </span>
            <span className="inline-flex items-center" style={{ gap: 5 }}>
              <Cpu size={13} style={{ color: "var(--text-2)" }} />
              自动国内镜像加速
            </span>
          </div>

          {busy && prog ? (
            <div className="flex w-full flex-col" style={{ maxWidth: 420, gap: 8, marginTop: 6 }}>
              <div className="flex items-center justify-between text-[12px] text-text-2 tabular-nums">
                <span className="truncate">
                  步骤 {prog.step}/{prog.total_steps} · {prog.label}
                </span>
                <span className="shrink-0 font-medium text-text">
                  {prog.total ? `${formatBytes(prog.downloaded)} / ${formatBytes(prog.total)} (${prog.percent}%)` : formatBytes(prog.downloaded)}
                </span>
              </div>
              <div className="h-[6px] w-full overflow-hidden rounded-full bg-fill-search">
                <div
                  className="h-full rounded-full transition-[width] duration-150 ease-standard"
                  style={{
                    width: `${Math.max(4, prog.percent)}%`,
                    background: "var(--accent)",
                  }}
                />
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-center" style={{ gap: 10, marginTop: 4 }}>
              <Button variant="primary" onClick={() => void startDownload(kind)}>
                <Download size={14} />
                一键下载并启用（{approxSize}）
              </Button>
              {!(status?.matte_ready && status?.ocr_ready) && (
                <Button variant="secondary" onClick={() => void startDownload("all")}>
                  <CheckCircle2 size={14} />
                  一次下载全部（抠图 + 识字 · {allSize}）
                </Button>
              )}
            </div>
          )}

          {err && (
            <div className="select-text text-[12px] text-fail" style={{ maxWidth: 460 }}>
              {err}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
