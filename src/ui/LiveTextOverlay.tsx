// 静默实况文本（Live Text）叠加层：看图灯箱打开图片后后台异步识别文字，就绪后直接在图上划选复制，不阻塞、不打扰。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Check, ScanText } from "lucide-react";

export interface LiveTextLine {
  text: string;
  /** 归一化坐标（0..1，左上角原点） */
  x: number;
  y: number;
  w: number;
  h: number;
  conf: number;
}

export interface LiveTextResult {
  available: boolean;
  width: number;
  height: number;
  lines: LiveTextLine[];
  ms: number;
}

const MAX_CACHE = 80;
const cache = new Map<string, LiveTextResult>();
const inflight = new Map<string, Promise<LiveTextResult>>();

function cachePut(key: string, val: LiveTextResult) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, val);
  if (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function isLocalPath(p: string | null | undefined): p is string {
  if (!p) return false;
  const s = p.trim();
  return s.length > 0 && !/^https?:\/\//i.test(s) && !/^data:/i.test(s);
}

function detectCached(path: string): Promise<LiveTextResult> {
  const hit = cache.get(path);
  if (hit) return Promise.resolve(hit);
  const running = inflight.get(path);
  if (running) return running;
  const promise = invoke<LiveTextResult>("ocr_detect_silent", { path })
    .then((res) => {
      if (res.available) cachePut(path, res);
      return res;
    })
    .catch(
      (): LiveTextResult => ({
        available: false,
        width: 0,
        height: 0,
        lines: [],
        ms: 0,
      }),
    )
    .finally(() => {
      inflight.delete(path);
    });
  inflight.set(path, promise);
  return promise;
}

/** 后台静默 OCR：打开图片后自动触发，命中缓存时 0ms 瞬出。 */
export function useLiveText(path: string | null | undefined, enabled = true) {
  const validPath = enabled && isLocalPath(path) ? path : null;
  const [res, setRes] = useState<LiveTextResult | null>(() => (validPath ? (cache.get(validPath) ?? null) : null));

  useEffect(() => {
    if (!validPath) {
      setRes(null);
      return;
    }
    const hit = cache.get(validPath);
    if (hit) {
      setRes(hit);
      return;
    }
    setRes(null);
    let alive = true;
    void detectCached(validPath).then((r) => {
      if (alive) setRes(r);
    });
    return () => {
      alive = false;
    };
  }, [validPath]);

  const lines = res?.lines ?? [];
  const fullText = useMemo(() => lines.map((l) => l.text).join("\n"), [lines]);

  return {
    lines,
    width: res?.width ?? 0,
    height: res?.height ?? 0,
    hasText: lines.length > 0,
    fullText,
  };
}

let measureCtx: CanvasRenderingContext2D | null | undefined;
function measureTextPx(text: string, fontSize: number): number {
  if (typeof document === "undefined") return 0;
  if (measureCtx === undefined) {
    const c = document.createElement("canvas");
    measureCtx = c.getContext("2d");
  }
  if (!measureCtx) return 0;
  measureCtx.font = `400 ${fontSize}px -apple-system, "SF Pro Text", "PingFang SC", "Microsoft YaHei UI", sans-serif`;
  return measureCtx.measureText(text).width;
}

/** 透明实况文本划选层：按 object-contain / object-cover 精确贴合渲染画面，鼠标经过文字自动变为 I 形光标可直接划选复制。 */
export function LiveTextOverlay({
  lines,
  imgWidth,
  imgHeight,
  fit = "contain",
  revealAll = false,
  disabled = false,
}: {
  lines: LiveTextLine[];
  imgWidth: number;
  imgHeight: number;
  fit?: "contain" | "cover";
  revealAll?: boolean;
  disabled?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const sync = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setBox((prev) => (Math.abs(prev.w - w) < 0.5 && Math.abs(prev.h - h) < 0.5 ? prev : { w, h }));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [lines.length]);

  const rect = useMemo(() => {
    if (box.w <= 0 || box.h <= 0 || imgWidth <= 0 || imgHeight <= 0) {
      return { ox: 0, oy: 0, rw: box.w, rh: box.h };
    }
    const imgRatio = imgWidth / imgHeight;
    const boxRatio = box.w / box.h;
    if (fit === "cover") {
      if (boxRatio > imgRatio) {
        const rw = box.w;
        const rh = box.w / imgRatio;
        return { ox: 0, oy: (box.h - rh) / 2, rw, rh };
      }
      const rh = box.h;
      const rw = box.h * imgRatio;
      return { ox: (box.w - rw) / 2, oy: 0, rw, rh };
    }
    if (boxRatio > imgRatio) {
      const rh = box.h;
      const rw = box.h * imgRatio;
      return { ox: (box.w - rw) / 2, oy: 0, rw, rh };
    }
    const rw = box.w;
    const rh = box.w / imgRatio;
    return { ox: 0, oy: (box.h - rh) / 2, rw, rh };
  }, [box.w, box.h, imgWidth, imgHeight, fit]);

  if (disabled || lines.length === 0) return null;

  return (
    <div ref={hostRef} className="lt-layer" aria-label="图片实况文本">
      {rect.rw > 0 &&
        rect.rh > 0 &&
        lines.map((line, idx) => {
          const w = Math.max(4, line.w * rect.rw);
          const h = Math.max(8, line.h * rect.rh);
          const fontSize = Math.max(8, h * 0.86);
          const naturalW = measureTextPx(line.text, fontSize);
          const scaleX = naturalW > 0 ? Math.min(2.4, Math.max(0.4, w / naturalW)) : 1;
          return (
            <div
              key={`${idx}-${line.x.toFixed(3)}-${line.y.toFixed(3)}`}
              className={`lt-line ${revealAll ? "reveal" : ""}`}
              style={{
                left: `${rect.ox + line.x * rect.rw}px`,
                top: `${rect.oy + line.y * rect.rh}px`,
                width: `${w}px`,
                height: `${h}px`,
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <span
                className="lt-span"
                style={{
                  fontSize: `${fontSize}px`,
                  lineHeight: `${h}px`,
                  transform: `scaleX(${scaleX})`,
                }}
              >
                {line.text}
              </span>
            </div>
          );
        })}
    </div>
  );
}

/** 仅在识别到文字时出现的轻盈胶囊按钮：悬停高亮图中所有可选文字区域，点击一键复制全部文字。 */
export function LiveTextPill({
  count,
  fullText,
  onHoverChange,
  className = "",
}: {
  count: number;
  fullText: string;
  onHoverChange?: (hover: boolean) => void;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    },
    [],
  );

  if (count <= 0) return null;

  const copyAll = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!fullText) return;
    try {
      await writeText(fullText);
    } catch {
      await navigator.clipboard?.writeText(fullText).catch(() => {});
    }
    setCopied(true);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <button
      type="button"
      title={`识别到 ${count} 行文字，可直接划选或点击复制全部`}
      aria-label="复制图中全部文字"
      onMouseEnter={() => onHoverChange?.(true)}
      onMouseLeave={() => onHoverChange?.(false)}
      onClick={(e) => void copyAll(e)}
      className={`lt-pill ${copied ? "ok" : ""} ${className}`}
    >
      {copied ? <Check size={13} strokeWidth={2.5} /> : <ScanText size={13} strokeWidth={2} />}
      <span>{copied ? `已复制 ${count} 行` : "复制文字"}</span>
    </button>
  );
}

/** 若用户正在划选复制图片上的实况文本，阻止本次点击误关灯箱。 */
export function hasActiveTextSelection(): boolean {
  const sel = window.getSelection();
  return Boolean(sel && sel.toString().trim().length > 0);
}
