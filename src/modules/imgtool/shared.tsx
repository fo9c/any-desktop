// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-12-18 指定（「工具」栏新增的图片小工具）
// 文字识别、图片转换共用的部分：拖入 / 选择 / 粘贴取图，画布三态（空 / 处理中 / 结果）交叉淡化，图在画布里按比例放到最大。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, motion } from "motion/react";
import { ClipboardPaste, ImagePlus, Loader2 } from "lucide-react";
import { usePageActive } from "../../lib/pageActive";

export const EXTS = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp", "avif"];
export const isImage = (p: string) => EXTS.includes(p.split(".").pop()?.toLowerCase() ?? "");
export const stem = (p: string) => (p.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
export const fileSrc = (p: string) => convertFileSrc(p, "xcache");
export const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
export const EASE = [0.2, 0, 0, 1] as const;

/** 取图：拖到窗口、选择文件、从剪贴板粘贴，三条路都交给 onFile(路径, 显示名) */
export function useImageInput(tool: "ocr" | "imgconv", onFile: (path: string, name: string) => void, onError: (e: string) => void) {
  const [drag, setDrag] = useState(false);
  const active = usePageActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const cb = useRef(onFile);
  cb.current = onFile;

  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        if (!activeRef.current) return;
        const t = e.payload.type;
        if (t === "enter") setDrag(e.payload.paths.some(isImage));
        else if (t === "leave") setDrag(false);
        else if (t === "drop") {
          setDrag(false);
          const p = e.payload.paths.find(isImage);
          if (p) cb.current(p, stem(p));
        }
      })
      .then((f) => (dead ? f() : (off = f)))
      .catch(() => {});
    return () => {
      dead = true;
      off?.();
    };
  }, []);

  const pick = useCallback(async () => {
    const p = await open({ multiple: false, directory: false, filters: [{ name: "图片", extensions: EXTS }] }).catch(() => null);
    if (typeof p === "string") cb.current(p, stem(p));
  }, []);

  const paste = useCallback(async () => {
    try {
      const p = await invoke<string>("imgtool_paste", { tool });
      cb.current(p, p.includes(`/cache/${tool}/clipboard-`) ? "剪贴板图片" : stem(p));
    } catch (e) {
      onError(String(e));
    }
  }, [tool, onError]);

  return { drag, pick, paste };
}

/** 图在盒子里按比例放到最大（四周留 pad），返回实际矩形 */
export function useFit(ref: React.RefObject<HTMLElement | null>, w: number, h: number, pad = 16) {
  const [fit, setFit] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !w || !h) return;
    const measure = () => {
      const W = el.clientWidth - pad * 2;
      const H = el.clientHeight - pad * 2;
      const k = Math.min(W / w, H / h, 1.5);
      const fw = Math.round(w * k);
      const fh = Math.round(h * k);
      setFit({ x: Math.round((el.clientWidth - fw) / 2), y: Math.round((el.clientHeight - fh) / 2), w: fw, h: fh });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, w, h, pad]);
  return fit;
}

/** 画布：各状态叠放交叉淡化，高度固定不跳 */
export function ToolCanvas({
  resultKey,
  busy,
  drag,
  dropLabel,
  empty,
  working,
  children,
  className = "h-[clamp(420px,calc(100vh-164px),840px)]",
}: {
  resultKey: string | null;
  busy: boolean;
  drag: boolean;
  dropLabel: string;
  empty: ReactNode;
  working: string;
  children: ReactNode;
  className?: string;
}) {
  const state = resultKey ? "result" : busy ? "busy" : "empty";
  return (
    <div className={`relative overflow-hidden rounded-[14px] bg-fill-search ${className}`}>
      <AnimatePresence initial={false}>
        <motion.div
          key={state === "result" ? `r:${resultKey}` : state}
          className="absolute inset-0"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduced() ? 0 : 0.24, ease: EASE }}
        >
          {state === "empty" && empty}
          {state === "busy" && <Working label={working} />}
          {state === "result" && children}
        </motion.div>
      </AnimatePresence>
      <AnimatePresence>
        {busy && resultKey && (
          <motion.div
            className="pointer-events-none absolute inset-0 overflow-hidden"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
          >
            <div className="absolute inset-0 bg-[rgba(255,255,255,0.35)] dark:bg-[rgba(0,0,0,0.3)]" />
            <div className="xc-sweep absolute inset-0" />
          </motion.div>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {drag && (
          <motion.div
            className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[14px] bg-[rgba(10,132,255,0.08)]"
            style={{ boxShadow: "inset 0 0 0 2px var(--accent)" }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
          >
            <span className="rounded-full bg-accent px-[14px] py-[6px] text-body font-medium text-white">{dropLabel}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export function EmptyState({ glyph, title, sub, onPick, onPaste }: { glyph: ReactNode; title: string; sub: string; onPick: () => void; onPaste: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center px-[24px] text-center">
      {glyph}
      <div className="text-headline text-text">{title}</div>
      <div className="mt-[4px] text-body text-text-2">{sub}</div>
      <div className="mt-[20px] flex gap-[8px]">
        <PillButton icon={<ImagePlus size={15} />} onClick={onPick}>
          选择文件
        </PillButton>
        <PillButton icon={<ClipboardPaste size={15} />} onClick={onPaste}>
          从剪贴板粘贴
        </PillButton>
      </div>
    </div>
  );
}

function PillButton({ icon, onClick, children }: { icon: ReactNode; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="license-btn xc-rail flex h-[34px] items-center gap-[8px] rounded-full px-[14px] text-body font-medium">
      {icon}
      {children}
    </button>
  );
}

function Working({ label }: { label: string }) {
  return (
    <div className="relative flex h-full items-center justify-center">
      <div className="xc-sweep absolute inset-0" />
      <div className="flex items-center gap-[8px] text-body text-text-2">
        <Loader2 size={15} className="animate-spin" />
        {label}
      </div>
    </div>
  );
}

/** 一次性提示：做完一件事后按钮变绿 1.6 秒 */
export function useFlash(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  return [
    on,
    () => {
      setOn(true);
      clearTimeout(t.current);
      t.current = setTimeout(() => setOn(false), 1600);
    },
  ];
}

/**
 * 「图片工具」三种模式共用当前这张图：在哪个模式里放进来的图，切到别的模式会自动用同一张处理；
 * 任何模式点「换一张」都清掉。origin 记各模式自己的结果是哪张图处理出来的。
 */
export const source: { cur: { path: string; name: string } | null } = { cur: null };

export function useSharedSource(origin: string | null, run: (path: string, name: string) => void, reset: () => void) {
  useEffect(() => {
    const s = source.cur;
    if (s && s.path !== origin) run(s.path, s.name);
    else if (!s && origin) reset();
    // 只在切进这个模式时对一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
