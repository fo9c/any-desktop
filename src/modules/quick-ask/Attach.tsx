// 快速问答的附件：指令台里的附件条、「+」菜单、对话里的附件小图、放大浮层。附件只在内存里，不写盘。
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { FilePlus2, FileText, Loader2, Paperclip, X } from "lucide-react";
import { motionTokens } from "../../lib/motion";
import type { Att, ContentPart } from "./types";

export const MAX_ATTACH = 6;
export const MAX_IMAGES = 4;

export const IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "tiff"];
export const FILE_EXT = [
  ...["pdf", "txt", "md", "csv", "json", "html", "htm", "xml", "yaml", "yml", "log", "rtf", "doc", "docx"],
  ...["js", "ts", "tsx", "py", "rs", "go", "java", "c", "cpp", "h", "swift", "sh", "sql", "css"],
];

const extOf = (name: string) => (name.split(".").pop() ?? "").toLowerCase();
export const looksImage = (name: string) => /^(png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/.test(extOf(name));

/** 「PDF · 1.2 万字」 */
function fileLabel(a: Att): string {
  const ext = extOf(a.name);
  const kind = ext && ext.length <= 5 ? ext.toUpperCase() : "文件";
  const n = a.chars ?? 0;
  const size = n >= 10000 ? `${(n / 10000).toFixed(1)} 万字` : `${n} 字`;
  return `${kind}  ${size}${a.truncated ? "（已截断）" : ""}`;
}

/** 组装发给模型的 user 消息：没有附件时仍是纯字符串；有附件时先放文件文字，再放问题，最后放图片 */
export function buildContent(question: string, atts: Att[]): string | ContentPart[] {
  if (!atts.length) return question;
  const parts: ContentPart[] = [];
  for (const a of atts) {
    if (a.kind === "text") parts.push({ type: "text", text: `【附件：${a.name}】\n${a.text ?? ""}${a.truncated ? "\n（内容过长，已截断）" : ""}` });
  }
  parts.push({ type: "text", text: question });
  for (const a of atts) {
    const m = a.kind === "image" ? /^data:([^;,]+);base64,(.*)$/s.exec(a.dataUrl ?? "") : null;
    if (m) parts.push({ type: "image", mimeType: m[1], data: m[2] });
  }
  return parts;
}

/** 粘贴的图片：长边缩到 ≤2048，转 JPEG 0.85（透明部分铺白底）。全在内存里做 */
export async function compressImage(file: File): Promise<{ dataUrl: string }> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k));
  const h = Math.max(1, Math.round(bmp.height * k));
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const g = cv.getContext("2d");
  if (!g) throw new Error("无法处理图片");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, w, h);
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return { dataUrl: cv.toDataURL("image/jpeg", 0.85) };
}

// ---------- 指令台里的附件条 ----------

function Remove({ onClick, className }: { onClick: () => void; className: string }) {
  return (
    <button
      type="button"
      aria-label="移除附件"
      onClick={onClick}
      className={`absolute flex h-[18px] w-[18px] items-center justify-center rounded-full bg-[rgba(0,0,0,0.55)] text-white opacity-0 transition-opacity duration-fast ease-standard group-hover/att:opacity-100 ${className}`}
    >
      <X size={11} strokeWidth={2.4} />
    </button>
  );
}

function StripItem({ a, onRemove }: { a: Att; onRemove: () => void }) {
  const loading = a.status === "loading";
  const image = loading ? looksImage(a.name) : a.kind === "image";
  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={motionTokens.fast}
      className={`group/att relative shrink-0 overflow-hidden ${image ? "h-[56px] w-[56px] rounded-[10px]" : "h-[56px] w-[180px] rounded-[10px]"} bg-fill-search`}
      title={a.name}
    >
      {loading ? (
        <span className="flex h-full w-full items-center justify-center text-text-3">
          <Loader2 size={16} className="animate-spin" />
        </span>
      ) : image ? (
        <img src={a.dataUrl} alt={a.name} draggable={false} className="h-full w-full object-cover" />
      ) : (
        <span className="flex h-full w-full items-center gap-[10px] px-3 pr-[28px]">
          <FileText size={20} className="shrink-0 text-text-2" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] leading-[18px] text-text">{a.name}</span>
            <span className="block truncate text-[13px] leading-[18px] text-text-2">{fileLabel(a)}</span>
          </span>
        </span>
      )}
      <Remove onClick={onRemove} className="right-1 top-1" />
    </motion.div>
  );
}

/** 附件条：在指令台卡片里、输入框上方；出现和消失时高度平滑展开 */
export function AttachStrip({ atts, onRemove }: { atts: Att[]; onRemove: (id: number) => void }) {
  return (
    <AnimatePresence initial={false}>
      {atts.length > 0 && (
        <motion.div key="strip" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={motionTokens.mid} className="overflow-hidden">
          <div className="relative flex gap-2 overflow-x-auto pb-[10px] [&::-webkit-scrollbar]:hidden" style={{ scrollbarWidth: "none" }}>
            <AnimatePresence initial={false} mode="popLayout">
              {atts.map((a) => (
                <StripItem key={a.id} a={a} onRemove={() => onRemove(a.id)} />
              ))}
            </AnimatePresence>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ---------- 「+」菜单 ----------

export function PlusMenu({ open, onPick, filesOn, onToggleFiles }: { open: boolean; onPick: () => void; filesOn: boolean; onToggleFiles: () => void }) {
  const row = "flex h-[36px] w-full items-center gap-2 rounded-[8px] px-2 text-left text-[14px] text-text transition-colors duration-fast ease-standard hover:bg-fill-selected";
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="plus"
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 4 }}
          transition={motionTokens.fast}
          data-plus-menu
          className="absolute bottom-[50px] left-[16px] z-20 w-[240px] rounded-[14px] p-[6px]"
          style={{
            // 和上下文、统计卡片同一套外观和摆法：贴着「+」按钮上方 6（按钮顶边离卡片底 14 + 2 + 28 = 44），左边对齐按钮
            background: "color-mix(in srgb, var(--bg) 92%, transparent)",
            backdropFilter: "blur(24px) saturate(180%)",
            WebkitBackdropFilter: "blur(24px) saturate(180%)",
            boxShadow: "0 0 0 0.5px var(--line), 0 12px 40px rgba(0,0,0,0.12)",
          }}
        >
          <button type="button" onClick={onPick} className={row}>
            <Paperclip size={16} className="shrink-0 text-text-2" />
            上传文件或图片
          </button>
          <button type="button" role="switch" aria-checked={filesOn} onClick={onToggleFiles} className={row}>
            <FilePlus2 size={16} className="shrink-0 text-text-2" />
            <span className="min-w-0 flex-1">生成文件</span>
            <span className="relative h-[16px] w-[28px] shrink-0 rounded-full transition-colors duration-[200ms] ease-standard" style={{ background: filesOn ? "var(--accent)" : "color-mix(in srgb, var(--text) 18%, transparent)" }}>
              <span className="absolute left-[2px] top-[2px] h-[12px] w-[12px] rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.25)] transition-transform duration-[200ms] ease-standard" style={{ transform: filesOn ? "translateX(12px)" : "none" }} />
            </span>
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ---------- 对话里的附件 ----------

/** 放大浮层：点任意处关闭 */
function Viewer({ att, onClose }: { att: Att | null; onClose: () => void }) {
  return createPortal(
    <AnimatePresence>
      {att && (
        <motion.div
          key="viewer"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={motionTokens.mid}
          onClick={onClose}
          className="fixed inset-0 z-[100] flex cursor-zoom-out items-center justify-center bg-[rgba(0,0,0,0.5)] p-[56px]"
          style={{ backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)" }}
        >
          <img src={att.dataUrl} alt={att.name} draggable={false} className="max-h-full max-w-full rounded-[12px] object-contain shadow-[0_12px_48px_rgba(0,0,0,0.4)]" />
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/** 问题上方这一轮带的附件：图片是 40×40 小图（点开放大），文件是高 28 的胶囊 */
export function TurnAtts({ atts }: { atts: Att[] }): ReactNode {
  const [view, setView] = useState<Att | null>(null);
  useEffect(() => () => setView(null), []);
  if (!atts.length) return null;
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-2">
        {atts.map((a) =>
          a.kind === "image" ? (
            <button key={a.id} type="button" title={a.name} onClick={() => setView(a)} className="h-[40px] w-[40px] shrink-0 overflow-hidden rounded-[8px] bg-fill-search transition-transform duration-fast ease-standard active:scale-95">
              <img src={a.dataUrl} alt={a.name} draggable={false} className="h-full w-full object-cover" />
            </button>
          ) : (
            <span key={a.id} title={a.name} className="flex h-[28px] max-w-[240px] items-center gap-[6px] rounded-[8px] bg-fill-search px-2 text-[13px] text-text-2">
              <FileText size={14} className="shrink-0" />
              <span className="min-w-0 truncate">{a.name}</span>
            </span>
          ),
        )}
      </div>
      <Viewer att={view} onClose={() => setView(null)} />
    </>
  );
}
