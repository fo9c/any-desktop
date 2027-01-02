// 媒体工具 → 视频剪辑工作台：影院级预览 + 胶片时间轴双柄选区 + 拖拽浮标 + 0.1s 微调 + 一键无损快剪 / 精准重编 / 转 GIF。
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowDownToLine,
  Check,
  Copy,
  Download,
  Eye,
  Film,
  FolderOpen,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  Sparkles,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { ModuleDef } from "../../core/types";
import { PageLayout } from "../../ui";
import { formatBytes } from "../../services";
import { usePageActive } from "../../lib/pageActive";
import { isWindows } from "../../lib/platform";
import { onPendingMedia, takePendingMedia } from "../../lib/pendingVideo";
import { FileRow, FileSection } from "../collector/FileRow";
import Segmented from "../license/Segmented";
import { RailButton, useNarrow } from "../x-collector/View";
import { fileSrc, isImage, stem, useFlash } from "../imgtool/shared";
import "./vidtrim.css";

export const VIDEO_EXTS = ["mp4", "mov", "m4v", "webm", "mkv"];
export const isVideo = (p: string) => VIDEO_EXTS.includes(p.split(".").pop()?.toLowerCase() ?? "");

type TrimMode = "fast" | "accurate" | "gif";
type AudioOpt = "keep" | "mute";
type GifFps = "10" | "15" | "20" | "24";
type GifWidth = "480" | "640" | "720" | "0";

interface EngineStatus {
  native_apple: boolean;
  ready: boolean;
  path: string | null;
}

interface VideoInfo {
  name: string;
  src: string;
  format: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  has_audio: boolean;
  thumbs: string[];
}

interface TrimOut {
  out: string;
  format: string;
  bytes: number;
  duration: number;
  ms: number;
}

let cachedVideo: VideoInfo | null = null;
let cachedStart = 0;
let cachedEnd = 0;
let cachedMode: TrimMode = "fast";
let cachedAudio: AudioOpt = "keep";
let cachedGifFps: GifFps = "15";
let cachedGifWidth: GifWidth = "720";

export function clearVidtrimCache(): void {
  cachedVideo = null;
  cachedStart = 0;
  cachedEnd = 0;
}

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00.0";
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, "0")}:${s < 10 ? "0" : ""}${s.toFixed(1)}`;
}

function fmtDur(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0.0 秒";
  if (sec < 60) return `${sec.toFixed(1)} 秒`;
  const m = Math.floor(sec / 60);
  const s = (sec - m * 60).toFixed(1);
  return `${m} 分 ${s} 秒`;
}

const MODE_HINT: Record<TrimMode, string> = {
  fast: "不重新编码，画质 100% 原样无损、几乎秒出（按最近关键帧切割）",
  accurate: "重新编码精准切割到 0.1 秒，起止点丝毫不差",
  gif: "将选中片段转为高清循环 GIF，可自定义帧率与宽度（最长 20 秒）",
};

export default function VidtrimView({
  module,
  headerAction,
  onDropImage,
}: {
  module: ModuleDef;
  headerAction?: React.ReactNode;
  onDropImage?: (path: string, name: string) => void;
}) {
  const [video, setVideo] = useState<VideoInfo | null>(cachedVideo);
  const [duration, setDuration] = useState(cachedVideo?.duration ?? 0);
  const [start, setStart] = useState(cachedStart);
  const [end, setEnd] = useState(cachedEnd);
  const [curTime, setCurTime] = useState(cachedStart);
  const [playing, setPlaying] = useState(false);
  const [previewMuted, setPreviewMuted] = useState(false);
  const [activeDrag, setActiveDrag] = useState<{ pct: number; time: number } | null>(null);

  const [mode, setMode] = useState<TrimMode>(cachedMode);
  const [audio, setAudio] = useState<AudioOpt>(cachedAudio);
  const [gifFps, setGifFps] = useState<GifFps>(cachedGifFps);
  const [gifWidth, setGifWidth] = useState<GifWidth>(cachedGifWidth);
  const [previewGif, setPreviewGif] = useState(false);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState<"save" | "copy" | "preview" | null>(null);
  const [out, setOut] = useState<TrimOut | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [copied, flashCopied] = useFlash();
  const [err, setErr] = useState("");
  const [dragOver, setDragOver] = useState<"video" | "image" | null>(null);

  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [engineDownloading, setEngineDownloading] = useState(false);
  const [enginePct, setEnginePct] = useState<number | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(rootRef);
  const active = usePageActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const onDropImageRef = useRef(onDropImage);
  onDropImageRef.current = onDropImage;
  const seq = useRef(0);

  useEffect(() => {
    cachedVideo = video;
    cachedStart = start;
    cachedEnd = end;
    cachedMode = mode;
    cachedAudio = audio;
    cachedGifFps = gifFps;
    cachedGifWidth = gifWidth;
  }, [video, start, end, mode, audio, gifFps, gifWidth]);

  useEffect(() => {
    invoke<EngineStatus>("vidtrim_engine_status")
      .then(setEngine)
      .catch(() => {});
    const un = listen<{ received: number; total: number }>("vidtrim-engine-progress", (e) => {
      const { received, total } = e.payload;
      if (total > 0) setEnginePct(Math.min(100, Math.round((received / total) * 100)));
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  useEffect(() => {
    if (!active && videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
  }, [active]);

  const invalidateOut = useCallback(() => {
    setOut(null);
    setSaved(null);
    setPreviewGif(false);
  }, []);

  const openVideo = useCallback(async (path: string, name?: string) => {
    const my = ++seq.current;
    setLoading(true);
    setErr("");
    setOut(null);
    setSaved(null);
    setPlaying(false);
    try {
      const info = await invoke<VideoInfo>("vidtrim_open", { path, name: name ?? stem(path) });
      if (my !== seq.current) return;
      setVideo(info);
      setDuration(info.duration);
      setStart(0);
      setEnd(info.duration);
      setCurTime(0);
    } catch (e) {
      if (my === seq.current) setErr(String(e));
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const consume = () => {
      const p = takePendingMedia();
      if (p?.kind === "video") void openVideo(p.path, p.name);
    };
    consume();
    return onPendingMedia(consume);
  }, [openVideo]);

  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        if (!activeRef.current) return;
        const t = e.payload.type;
        if (t === "enter") {
          if (e.payload.paths.some(isVideo)) setDragOver("video");
          else if (e.payload.paths.some(isImage)) setDragOver("image");
          else setDragOver(null);
        } else if (t === "leave") {
          setDragOver(null);
        } else if (t === "drop") {
          setDragOver(null);
          const vp = e.payload.paths.find(isVideo);
          if (vp) {
            void openVideo(vp, stem(vp));
            return;
          }
          const ip = e.payload.paths.find(isImage);
          if (ip && onDropImageRef.current) {
            onDropImageRef.current(ip, stem(ip));
          }
        }
      })
      .then((f) => (dead ? f() : (off = f)))
      .catch(() => {});
    return () => {
      dead = true;
      off?.();
    };
  }, [openVideo]);

  const pickVideo = useCallback(async () => {
    const p = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "视频", extensions: VIDEO_EXTS }],
    }).catch(() => null);
    if (typeof p === "string") void openVideo(p, stem(p));
  }, [openVideo]);

  // 播放时 60fps 跟随播放头，并在选区 [start, end] 内自动循环
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      const v = videoRef.current;
      if (v) {
        const t = v.currentTime;
        if (end > start + 0.1 && t >= end - 0.03) {
          v.currentTime = start;
          setCurTime(start);
        } else {
          setCurTime(t);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, start, end]);

  const seekTo = useCallback(
    (t: number) => {
      const v = videoRef.current;
      const clamped = Math.max(0, Math.min(duration || 0, t));
      setCurTime(clamped);
      if (v && Number.isFinite(clamped)) {
        v.currentTime = clamped;
      }
    },
    [duration],
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v || !video) return;
    if (v.paused) {
      if (v.currentTime < start || v.currentTime >= end - 0.05) {
        v.currentTime = start;
      }
      void v.play().catch(() => {});
    } else {
      v.pause();
    }
  }, [video, start, end]);

  const nudgeStart = useCallback(
    (delta: number) => {
      if (!duration) return;
      const next = Math.max(0, Math.min(end - 0.2, +(start + delta).toFixed(2)));
      setStart(next);
      seekTo(next);
      invalidateOut();
    },
    [duration, start, end, seekTo, invalidateOut],
  );

  const nudgeEnd = useCallback(
    (delta: number) => {
      if (!duration) return;
      const next = Math.min(duration, Math.max(start + 0.2, +(end + delta).toFixed(2)));
      setEnd(next);
      seekTo(next);
      invalidateOut();
    },
    [duration, start, end, seekTo, invalidateOut],
  );

  const markStart = useCallback(() => {
    if (!duration) return;
    const next = Math.max(0, Math.min(curTime, end - 0.2));
    setStart(next);
    invalidateOut();
  }, [curTime, end, duration, invalidateOut]);

  const markEnd = useCallback(() => {
    if (!duration) return;
    const next = Math.min(duration, Math.max(curTime, start + 0.2));
    setEnd(next);
    invalidateOut();
  }, [curTime, start, duration, invalidateOut]);

  const resetRange = useCallback(() => {
    if (!duration) return;
    setStart(0);
    setEnd(duration);
    seekTo(0);
    invalidateOut();
  }, [duration, seekTo, invalidateOut]);

  // 快捷键：空格播放/暂停，I 设起点，O 设终点，左右键微调
  useEffect(() => {
    if (!active || !video) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "i" || e.key === "I") {
        e.preventDefault();
        markStart();
      } else if (e.key === "o" || e.key === "O") {
        e.preventDefault();
        markEnd();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        seekTo(curTime - (e.shiftKey ? 0.1 : 0.5));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        seekTo(curTime + (e.shiftKey ? 0.1 : 0.5));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, video, togglePlay, markStart, markEnd, seekTo, curTime]);

  const dragMode = useRef<{ kind: "left" | "right" | "move" | "seek"; initX: number; initStart: number; initEnd: number } | null>(null);

  const clientXToTime = (clientX: number) => {
    const el = trackRef.current;
    if (!el || !duration) return 0;
    const r = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)));
    return ratio * duration;
  };

  const beginDrag = (kind: "left" | "right" | "move" | "seek", e: React.PointerEvent) => {
    if (!duration) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
    dragMode.current = { kind, initX: e.clientX, initStart: start, initEnd: end };
    if (kind === "seek") {
      const t = clientXToTime(e.clientX);
      seekTo(t);
      setActiveDrag({ pct: (t / duration) * 100, time: t });
    } else if (kind === "left") {
      setActiveDrag({ pct: (start / duration) * 100, time: start });
    } else if (kind === "right") {
      setActiveDrag({ pct: (end / duration) * 100, time: end });
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragMode.current;
    if (!d || !duration || !trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const dxSec = ((e.clientX - d.initX) / Math.max(1, rect.width)) * duration;

    if (d.kind === "left") {
      const next = Math.max(0, Math.min(d.initEnd - 0.2, d.initStart + dxSec));
      setStart(next);
      seekTo(next);
      setActiveDrag({ pct: (next / duration) * 100, time: next });
      invalidateOut();
    } else if (d.kind === "right") {
      const next = Math.min(duration, Math.max(d.initStart + 0.2, d.initEnd + dxSec));
      setEnd(next);
      seekTo(next);
      setActiveDrag({ pct: (next / duration) * 100, time: next });
      invalidateOut();
    } else if (d.kind === "move") {
      const span = d.initEnd - d.initStart;
      const nextStart = Math.max(0, Math.min(duration - span, d.initStart + dxSec));
      setStart(nextStart);
      setEnd(nextStart + span);
      seekTo(nextStart);
      setActiveDrag({ pct: ((nextStart + span / 2) / duration) * 100, time: nextStart });
      invalidateOut();
    } else {
      const t = clientXToTime(e.clientX);
      seekTo(t);
      setActiveDrag({ pct: (t / duration) * 100, time: t });
    }
  };

  const endDrag = () => {
    dragMode.current = null;
    setActiveDrag(null);
  };

  async function ensureExported(): Promise<TrimOut> {
    if (out) return out;
    if (!video) throw new Error("请先选择视频");
    const r = await invoke<TrimOut>("vidtrim_export", {
      src: video.src,
      startSec: start,
      endSec: end,
      mode,
      mute: mode === "gif" ? true : audio === "mute",
      gifFps: mode === "gif" ? Number(gifFps) : null,
      gifWidth: mode === "gif" ? Number(gifWidth) : null,
    });
    setOut(r);
    return r;
  }

  async function generateGifPreview() {
    if (!video || working || mode !== "gif") return;
    if (out && out.format === "GIF") {
      setPreviewGif((v) => !v);
      return;
    }
    setWorking("preview");
    setErr("");
    try {
      if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
      await ensureExported();
      setPreviewGif(true);
    } catch (e) {
      setErr(String(e));
    } finally {
      setWorking(null);
    }
  }

  async function exportAndSave() {
    if (!video || working) return;
    if (saved) {
      void invoke("collector_reveal", { path: saved });
      return;
    }
    setWorking("save");
    setErr("");
    try {
      const trimmed = await ensureExported();
      const path = await invoke<string>("vidtrim_save", {
        file: trimmed.out,
        name: video.name,
        startSec: start,
        endSec: end,
      });
      setSaved(path);
    } catch (e) {
      setErr(String(e));
    } finally {
      setWorking(null);
    }
  }

  async function exportAndCopy() {
    if (!video || working) return;
    setWorking("copy");
    setErr("");
    try {
      const trimmed = await ensureExported();
      await invoke("vidtrim_copy", { file: trimmed.out });
      flashCopied();
    } catch (e) {
      setErr(String(e));
    } finally {
      setWorking(null);
    }
  }

  async function downloadEngine() {
    if (engineDownloading) return;
    setEngineDownloading(true);
    setEnginePct(0);
    setErr("");
    try {
      const next = await invoke<EngineStatus>("vidtrim_download_engine");
      setEngine(next);
      if (video && video.thumbs.length === 0) {
        void openVideo(video.src, video.name);
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setEngineDownloading(false);
    }
  }

  const winNeedsEngine = Boolean(engine && !engine.native_apple && !engine.ready);
  const clipDur = Math.max(0, end - start);
  const startPct = duration > 0 ? (start / duration) * 100 : 0;
  const endPct = duration > 0 ? (end / duration) * 100 : 100;
  const playPct = duration > 0 ? Math.max(0, Math.min(100, (curTime / duration) * 100)) : 0;
  const win = isWindows();

  const actions = (
    <div
      className={`${narrow ? "grid grid-cols-2 gap-[8px]" : "flex flex-col gap-[8px]"} transition-opacity duration-200 ${video || loading ? "" : "pointer-events-none opacity-0"}`}
      aria-hidden={!video && !loading}
    >
      <RailButton
        onClick={() => void exportAndSave()}
        disabled={!video || loading || !!working || winNeedsEngine}
        tone={saved ? "ok" : undefined}
        working={working === "save"}
        icon={working === "save" ? <Loader2 size={15} className="animate-spin" /> : saved ? <FolderOpen size={15} /> : <ArrowDownToLine size={15} />}
      >
        {working === "save" ? "正在剪辑导出…" : saved ? (win ? "在文件夹中显示" : "在访达中显示") : "导出到下载"}
      </RailButton>
      <RailButton
        onClick={() => void exportAndCopy()}
        disabled={!video || loading || !!working || winNeedsEngine}
        tone={copied ? "ok" : undefined}
        working={working === "copy"}
        icon={working === "copy" ? <Loader2 size={15} className="animate-spin" /> : copied ? <Check size={15} /> : <Copy size={15} />}
      >
        {working === "copy" ? "正在导出…" : copied ? (mode === "gif" ? "已复制 GIF" : "已复制片段") : mode === "gif" ? "复制 GIF" : "复制到剪贴板"}
      </RailButton>
      {mode === "gif" && (
        <RailButton
          onClick={() => void generateGifPreview()}
          disabled={!video || loading || !!working || winNeedsEngine}
          working={working === "preview"}
          icon={working === "preview" ? <Loader2 size={15} className="animate-spin" /> : previewGif ? <Film size={15} /> : <Eye size={15} />}
        >
          {working === "preview" ? "正在生成 GIF…" : previewGif ? "返回视频画面" : out?.format === "GIF" ? "查看 GIF 预览" : "生成 GIF 预览"}
        </RailButton>
      )}
      {err && (
        <div className="col-span-2 text-body" style={{ color: "var(--fail)" }}>
          {err}
        </div>
      )}
    </div>
  );

  const settings = (
    <div className="flex flex-col gap-[14px]">
      {winNeedsEngine && (
        <div className="vt-engine-box">
          <div className="text-body font-medium text-text">Windows 导出需一次性下载 FFmpeg</div>
          <div className="text-[12px] leading-[17px] text-text-2">仅约 28MB，下载后支持本地离线无损剪辑与转 GIF。</div>
          <button
            type="button"
            disabled={engineDownloading}
            onClick={() => void downloadEngine()}
            className="flex h-[32px] items-center justify-center gap-[6px] rounded-[8px] bg-accent text-[12.5px] font-medium text-white transition-opacity hover:opacity-95 disabled:opacity-70"
          >
            {engineDownloading ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
            <span>{engineDownloading ? `下载中 ${enginePct ?? 0}%` : "一键下载剪辑引擎"}</span>
          </button>
        </div>
      )}

      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-[16px] gap-y-[12px] [&>span]:whitespace-nowrap">
        <span className="text-body text-text-2">模式</span>
        <Segmented
          size="sm"
          stretch
          items={[
            { value: "fast" as TrimMode, label: "无损快剪" },
            { value: "accurate" as TrimMode, label: "精准重编" },
            { value: "gif" as TrimMode, label: "转 GIF" },
          ]}
          value={mode}
          onChange={(v) => {
            setMode(v);
            invalidateOut();
          }}
        />
        {mode === "gif" ? (
          <>
            <span className="text-body text-text-2">帧率</span>
            <Segmented
              size="sm"
              stretch
              items={[
                { value: "10" as GifFps, label: "10" },
                { value: "15" as GifFps, label: "15" },
                { value: "20" as GifFps, label: "20" },
                { value: "24" as GifFps, label: "24" },
              ]}
              value={gifFps}
              onChange={(v) => {
                setGifFps(v);
                invalidateOut();
              }}
            />
            <span className="text-body text-text-2">宽度</span>
            <Segmented
              size="sm"
              stretch
              items={[
                { value: "480" as GifWidth, label: "480" },
                { value: "640" as GifWidth, label: "640" },
                { value: "720" as GifWidth, label: "720" },
                { value: "0" as GifWidth, label: "原宽" },
              ]}
              value={gifWidth}
              onChange={(v) => {
                setGifWidth(v);
                invalidateOut();
              }}
            />
          </>
        ) : (
          <>
            <span className="text-body text-text-2">声音</span>
            <Segmented
              size="sm"
              stretch
              items={[
                { value: "keep" as AudioOpt, label: "保留原声" },
                { value: "mute" as AudioOpt, label: "静音" },
              ]}
              value={audio}
              onChange={(v) => {
                setAudio(v);
                invalidateOut();
              }}
            />
          </>
        )}
      </div>

      <div className="text-[12px] leading-[18px] text-text-3">
        {MODE_HINT[mode]}
        {mode === "gif" && clipDur > 20 && (
          <span className="ml-[4px]" style={{ color: "var(--warn)" }}>
            （当前已选 {fmtDur(clipDur)}，导出将自动截取前 20 秒）
          </span>
        )}
      </div>

      {video && (
        <div className="flex items-center justify-between gap-2 pt-[2px]">
          <button
            type="button"
            onClick={resetRange}
            className="inline-flex h-[26px] items-center gap-[5px] rounded-full bg-fill-search px-[10px] text-[11.5px] font-medium text-text-2 transition-colors hover:bg-fill-selected hover:text-text"
          >
            <RotateCcw size={12} />
            重置全片
          </button>
          <span className="text-[11px] text-text-3">空格播放 · I/O 设起止点</span>
        </div>
      )}
    </div>
  );

  const details = video && (
    <FileSection>
      <FileRow icon={<Film size={15} />} k={video.format} size={formatBytes(video.size)}>
        <span className="flex items-center gap-[10px]">
          <span>原视频</span>
          {video.width > 0 && (
            <span>
              {video.width}×{video.height}
            </span>
          )}
          <span>{fmtDur(duration)}</span>
        </span>
      </FileRow>
      {out && (
        <FileRow icon={<Scissors size={15} />} k={out.format} size={formatBytes(out.bytes)}>
          <span className="flex items-center gap-[10px]">
            <span>已剪辑</span>
            <span>{fmtDur(out.duration)}</span>
            <span className="text-text-3">{(out.ms / 1000).toFixed(1)}s</span>
          </span>
        </FileRow>
      )}
    </FileSection>
  );

  return (
    <PageLayout title={module.title} actions={headerAction}>
      <div ref={rootRef} className="flex items-start gap-[28px]">
        <div className="min-w-0 flex-1">
          {narrow && <div className="mb-[16px]">{actions}</div>}

          {!video ? (
            <div className="relative h-[clamp(420px,calc(100vh-164px),840px)] overflow-hidden rounded-[16px] bg-fill-search">
              {loading ? (
                <div className="relative flex h-full items-center justify-center">
                  <div className="xc-sweep absolute inset-0" />
                  <div className="flex items-center gap-[8px] text-body text-text-2">
                    <Loader2 size={15} className="animate-spin" />
                    正在载入视频与缩略图…
                  </div>
                </div>
              ) : (
                <div className="flex h-full flex-col items-center justify-center px-[24px] text-center">
                  <div
                    className="mb-[20px] flex h-[72px] w-[72px] items-center justify-center rounded-[18px] bg-bg-sub"
                    style={{ boxShadow: "0 0 0 1px var(--line)" }}
                  >
                    <Film size={28} strokeWidth={1.75} className="text-text" />
                  </div>
                  <div className="text-headline text-text">选择或拖入视频文件</div>
                  <div className="mt-[4px] text-body text-text-2">支持 MP4 / MOV / M4V / WebM / MKV</div>
                  <div className="mt-[20px]">
                    <button
                      type="button"
                      onClick={() => void pickVideo()}
                      className="license-btn xc-rail flex h-[34px] items-center gap-[8px] rounded-full px-[16px] text-body font-medium"
                    >
                      <Film size={15} />
                      选择视频文件
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div>
              {/* 影院预览画布（支持视频时间轴画面与生成的 GIF 动图实时切换预览） */}
              <div className="vt-stage">
                {previewGif && out?.format === "GIF" ? (
                  <>
                    <img
                      src={fileSrc(out.out)}
                      alt="GIF 预览"
                      draggable={false}
                      className="vt-video"
                      style={{ cursor: "default" }}
                    />
                    <div className="vt-hud">
                      <div className="vt-hud-pill">
                        <Sparkles size={13} />
                        <span className="font-mono tabular-nums">
                          GIF 预览 · {gifFps}fps · {gifWidth !== "0" ? `${gifWidth}px` : "原宽"} · {formatBytes(out.bytes)}
                        </span>
                      </div>
                      <div className="vt-hud-pill">
                        <button
                          type="button"
                          className="vt-hud-btn px-[6px] text-[11.5px]"
                          style={{ width: "auto" }}
                          onClick={() => setPreviewGif(false)}
                        >
                          返回视频
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <video
                      ref={videoRef}
                      src={fileSrc(video.src)}
                      className="vt-video"
                      playsInline
                      muted={previewMuted}
                      preload="auto"
                      onClick={togglePlay}
                      onPlay={() => setPlaying(true)}
                      onPause={() => setPlaying(false)}
                      onEnded={() => setPlaying(false)}
                      onLoadedMetadata={(e) => {
                        const el = e.currentTarget;
                        if (Number.isFinite(el.duration) && el.duration > 0 && (!duration || Math.abs(el.duration - duration) > 0.5)) {
                          setDuration(el.duration);
                          if (end <= 0 || end > el.duration) setEnd(el.duration);
                        }
                        if (!video.width && el.videoWidth > 0) {
                          setVideo((v) => (v ? { ...v, width: el.videoWidth, height: el.videoHeight } : v));
                        }
                      }}
                    />

                    {!playing && (
                      <div className="vt-center-play">
                        <div className="vt-center-play-badge">
                          <Play size={22} fill="currentColor" style={{ marginLeft: 2 }} />
                        </div>
                      </div>
                    )}

                    <div className="vt-hud">
                      <div className="vt-hud-pill">
                        <button type="button" className="vt-hud-btn" onClick={togglePlay} aria-label={playing ? "暂停" : "播放"}>
                          {playing ? <Pause size={13} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
                        </button>
                        <span className="font-mono tabular-nums">
                          {fmtTime(curTime)} <span className="opacity-55">/ {fmtTime(duration)}</span>
                        </span>
                      </div>

                      <div className="vt-hud-pill">
                        <button
                          type="button"
                          className="vt-hud-btn"
                          onClick={() => setPreviewMuted((m) => !m)}
                          title={previewMuted ? "取消静音" : "预览静音"}
                        >
                          {previewMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                        </button>
                      </div>
                    </div>
                  </>
                )}

                <AnimatePresence>
                  {dragOver && (
                    <motion.div
                      className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[16px] bg-[rgba(10,132,255,0.14)]"
                      style={{ boxShadow: "inset 0 0 0 2px var(--accent)" }}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.15 }}
                    >
                      <span className="rounded-full bg-accent px-[14px] py-[6px] text-body font-medium text-white">
                        {dragOver === "image" ? "松开切换到图片处理" : "松开切换剪辑视频"}
                      </span>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* 胶片时间轴与双柄选区 */}
              <div className="vt-timeline-wrap">
                <div className="vt-track-outer">
                  {activeDrag && (
                    <div
                      className="vt-drag-tip"
                      style={{ left: `${Math.max(8, Math.min(92, activeDrag.pct))}%` }}
                    >
                      {fmtTime(activeDrag.time)}
                    </div>
                  )}

                  <div
                    ref={trackRef}
                    className="vt-track"
                    onPointerDown={(e) => beginDrag("seek", e)}
                    onPointerMove={onPointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                  >
                    <div className="vt-thumbs">
                      {video.thumbs.length > 0 ? (
                        video.thumbs.map((t, i) => <img key={i} src={fileSrc(t)} alt="" draggable={false} className="vt-thumb" />)
                      ) : (
                        <div
                          className="h-full w-full"
                          style={{
                            background: "linear-gradient(90deg, rgba(10,132,255,0.14) 0%, rgba(191,90,242,0.14) 50%, rgba(48,209,88,0.14) 100%)",
                          }}
                        />
                      )}
                    </div>

                    <div className="vt-curtain" style={{ left: 0, width: `${startPct}%` }} />
                    <div className="vt-curtain" style={{ left: `${endPct}%`, right: 0 }} />

                    <div
                      className="vt-selection"
                      style={{ left: `${startPct}%`, width: `${Math.max(0.5, endPct - startPct)}%` }}
                      onPointerDown={(e) => beginDrag("move", e)}
                      onPointerMove={onPointerMove}
                      onPointerUp={endDrag}
                      onPointerCancel={endDrag}
                    >
                      <div
                        className="vt-handle left"
                        title="拖动调整起点"
                        onPointerDown={(e) => beginDrag("left", e)}
                        onPointerMove={onPointerMove}
                        onPointerUp={endDrag}
                        onPointerCancel={endDrag}
                      />
                      <div
                        className="vt-handle right"
                        title="拖动调整终点"
                        onPointerDown={(e) => beginDrag("right", e)}
                        onPointerMove={onPointerMove}
                        onPointerUp={endDrag}
                        onPointerCancel={endDrag}
                      />
                    </div>

                    <div className="vt-playhead" style={{ left: `${playPct}%` }} />
                  </div>
                </div>

                {/* 精确时间微调栏 */}
                <div className="vt-time-bar">
                  <div className="vt-time-group">
                    <span>起点</span>
                    <div className="vt-stepper">
                      <button type="button" className="vt-step-btn" onClick={() => nudgeStart(-0.1)} title="起点 -0.1 秒">
                        −
                      </button>
                      <span className="vt-time-chip">{fmtTime(start)}</span>
                      <button type="button" className="vt-step-btn" onClick={() => nudgeStart(0.1)} title="起点 +0.1 秒">
                        +
                      </button>
                    </div>
                    <button type="button" className="vt-mark-btn" onClick={markStart} title="将当前画面设为起点 (I)">
                      设为当前
                    </button>
                  </div>

                  <span className="vt-dur-pill">已选 {fmtDur(clipDur)}</span>

                  <div className="vt-time-group">
                    <button type="button" className="vt-mark-btn" onClick={markEnd} title="将当前画面设为终点 (O)">
                      设为当前
                    </button>
                    <span>终点</span>
                    <div className="vt-stepper">
                      <button type="button" className="vt-step-btn" onClick={() => nudgeEnd(-0.1)} title="终点 -0.1 秒">
                        −
                      </button>
                      <span className="vt-time-chip">{fmtTime(end)}</span>
                      <button type="button" className="vt-step-btn" onClick={() => nudgeEnd(0.1)} title="终点 +0.1 秒">
                        +
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {narrow && (
            <div className="mt-[28px] flex flex-col gap-[8px]">
              {settings}
              {details}
            </div>
          )}
        </div>

        {!narrow && (
          <aside className="sticky top-[96px] flex w-[clamp(264px,23%,296px)] shrink-0 flex-col gap-[24px]">
            {actions}
            <div>
              {settings}
              {details}
            </div>
          </aside>
        )}
      </div>
    </PageLayout>
  );
}
