// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-12-18 指定（「工具」栏新增）
// 文字识别：画布里是原图，认出的每一行在图上标出范围；画布下面是文字，一行对一行，指到哪行两边一起亮。
// 右边操作栏：复制全部文字、换一张。系统自带的 Vision 认字，不联网。
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Check, Copy, Image as ImageIcon, ScanText } from "lucide-react";
import type { ModuleDef } from "../../core/types";
import { PageLayout } from "../../ui";
import { FileRow, FileSection } from "../collector/FileRow";
import { RailButton, useNarrow } from "../x-collector/View";
import { EmptyState, ToolCanvas, fileSrc, reduced, source, useFit, useFlash, useImageInput, useSharedSource } from "../imgtool/shared";
import { ImagePreviewModal, PreviewTriggerButton, useSpacePreview } from "../imgtool/ImagePreviewModal";

interface Line {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  conf: number;
}
interface OcrOut {
  name: string;
  src: string;
  width: number;
  height: number;
  lines: Line[];
  ms: number;
}

/** 页面重新挂载时先显示上次的结果（DESIGN.md §8.1）；origin 是这个结果用的哪张图（图片工具各模式共用一张） */
let origin: string | null = null;
let last: OcrOut | null = null;

async function copyText(s: string) {
  try {
    await writeText(s);
  } catch {
    await navigator.clipboard.writeText(s);
  }
}

export default function OcrView({
  module,
  bar,
  headerAction,
}: {
  module: ModuleDef;
  bar?: React.ReactNode;
  headerAction?: React.ReactNode;
}) {
  const [res, setRes] = useState<OcrOut | null>(last);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [hot, setHot] = useState<number | null>(null);
  const [copiedAll, flashAll] = useFlash();
  const [copiedLine, setCopiedLine] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(rootRef);
  const seq = useRef(0);
  const { open: previewOpen, setOpen: setPreviewOpen } = useSpacePreview(!!res);

  const run = useCallback(async (path: string, name: string) => {
    const my = ++seq.current;
    setBusy(true);
    setErr("");
    try {
      const r = await invoke<OcrOut>("ocr_run", { path, name });
      if (my !== seq.current) return;
      last = r;
      setRes(r);
      setHot(null);
    } catch (e) {
      if (my === seq.current) setErr(String(e));
    } finally {
      if (my === seq.current) setBusy(false);
    }
  }, []);
  const onError = useCallback((e: string) => setErr(e), []);
  // 新放进来的图记成三个模式共用的当前图；切进这个模式时如果当前图换了，用它重跑
  const take = useCallback(
    (path: string, name: string) => {
      origin = path;
      source.cur = { path, name };
      void run(path, name);
    },
    [run],
  );
  const { drag, pick, paste } = useImageInput("ocr", take, onError);
  useSharedSource(
    origin,
    (path, name) => {
      origin = path;
      void run(path, name);
    },
    () => clear(),
  );

  function clear() {
    seq.current++;
    last = null;
    origin = null;
    source.cur = null;
    setRes(null);
    setBusy(false);
    setErr("");
    void invoke("imgtool_clear", { tool: "ocr" }).catch(() => {});
  }

  const allText = res ? res.lines.map((l) => l.text).join("\n") : "";

  async function copyAll() {
    if (!allText) return;
    await copyText(allText);
    flashAll();
  }

  async function copyLine(i: number) {
    if (!res) return;
    await copyText(res.lines[i].text);
    setCopiedLine(i);
    setTimeout(() => setCopiedLine((c) => (c === i ? null : c)), 1200);
  }

  const has = !!res && res.lines.length > 0;
  const actions = (
    // 还没有结果时操作按钮不露面（位置照留，结果出来淡入，不挤动布局）
    <div
      className={`flex flex-col gap-[8px] transition-opacity duration-200 ${res || busy ? "" : "pointer-events-none opacity-0"}`}
      aria-hidden={!res && !busy}
    >
      <RailButton onClick={copyAll} disabled={!has || busy} tone={copiedAll ? "ok" : undefined} icon={copiedAll ? <Check size={15} /> : <Copy size={15} />}>
        {copiedAll ? "已复制" : "复制全部文字"}
      </RailButton>
      {err && (
        <div className="text-body" style={{ color: "var(--fail)" }}>
          {err}
        </div>
      )}
    </div>
  );

  const details = res && (
    <FileSection>
      <FileRow icon={<ImageIcon size={15} />} k={(res.src.split(".").pop() ?? "").toUpperCase()}>
        <span className="flex items-center gap-[12px]">
          <span>
            {res.width}×{res.height}
          </span>
          <span>{res.lines.length} 行</span>
        </span>
      </FileRow>
    </FileSection>
  );

  return (
    <PageLayout title={module.title} actions={headerAction}>
      <div ref={rootRef} className="flex items-start gap-[28px]">
        <div className="min-w-0 flex-1">
          {narrow && bar && <div className="mb-[12px]">{bar}</div>}
          {narrow && <div className="mb-[16px]">{actions}</div>}
          <ToolCanvas
            resultKey={res?.src ?? null}
            busy={busy}
            drag={drag}
            dropLabel="松开开始识别"
            working="正在识别文字"
            empty={
              <EmptyState
                glyph={
                  <div className="relative mb-[20px] flex h-[72px] w-[72px] items-center justify-center rounded-[18px] bg-bg" style={{ boxShadow: "0 0 0 1px var(--line)" }}>
                    <ScanText size={30} strokeWidth={1.75} className="text-text" />
                  </div>
                }
                title="把截图或照片拖到这里"
                sub="认出图里的中文、英文、日文、韩文，系统自带模型，不联网"
                onPick={pick}
                onPaste={paste}
              />
            }
          >
            {res && <Picture res={res} hot={hot} setHot={setHot} onCopy={copyLine} copied={copiedLine} onPreview={() => setPreviewOpen(true)} />}
          </ToolCanvas>
          {narrow && res && <TextList res={res} hot={hot} setHot={setHot} onCopy={copyLine} copied={copiedLine} />}
          {narrow && details && <div className="mt-[24px]">{details}</div>}
        </div>
        {!narrow && (
          // 右栏和画布一样高：模式切换、操作、文件参数在上，认出的文字占满剩下的高度、自己滚动——一屏看全
          <aside className="sticky top-[96px] flex h-[clamp(420px,calc(100vh-164px),840px)] w-[clamp(264px,23%,296px)] shrink-0 flex-col">
            {bar && <div className="mb-[16px]">{bar}</div>}
            {actions}
            {details}
            {res && (
              <div className="-mx-[10px] mt-[8px] min-h-0 flex-1 overflow-y-auto">
                <TextList res={res} hot={hot} setHot={setHot} onCopy={copyLine} copied={copiedLine} />
              </div>
            )}
          </aside>
        )}
      </div>
      <ImagePreviewModal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        source={
          res
            ? {
                src: res.src,
                label: "原图预览",
                meta: `${res.width}×${res.height} · ${res.lines.length} 行文字`,
                width: res.width,
                height: res.height,
              }
            : null
        }
      />
    </PageLayout>
  );
}

interface LinkProps {
  res: OcrOut;
  hot: number | null;
  setHot: (i: number | null) => void;
  onCopy: (i: number) => void;
  copied: number | null;
}

/** 原图 + 每行一个框；指到的那行加深，其余变淡 */
function Picture({ res, hot, setHot, onCopy, copied, onPreview }: LinkProps & { onPreview: () => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const fit = useFit(boxRef, res.width, res.height);
  return (
    <div ref={boxRef} className="absolute inset-0" onPointerLeave={() => setHot(null)}>
      {fit && (
        <div className="absolute" style={{ left: fit.x, top: fit.y, width: fit.w, height: fit.h }}>
          <img src={fileSrc(res.src)} alt="" draggable={false} onDoubleClick={onPreview} className="absolute inset-0 h-full w-full select-none rounded-[4px]" />
          {res.lines.map((l, i) => {
            const on = hot === i;
            const ok = copied === i;
            return (
              <button
                key={i}
                type="button"
                title="复制这一行"
                onPointerEnter={() => setHot(i)}
                onClick={() => onCopy(i)}
                className="absolute rounded-[3px] transition-[background-color,box-shadow,opacity] duration-150"
                style={{
                  left: `${l.x * 100}%`,
                  top: `${l.y * 100}%`,
                  width: `${l.w * 100}%`,
                  height: `${l.h * 100}%`,
                  margin: "-2px",
                  padding: 0,
                  boxSizing: "content-box",
                  borderWidth: 2,
                  borderColor: "transparent",
                  background: ok ? "rgba(52,199,89,0.28)" : on ? "rgba(10,132,255,0.22)" : "rgba(10,132,255,0.08)",
                  boxShadow: ok ? "0 0 0 1.5px var(--ok)" : on ? "0 0 0 1.5px var(--accent)" : "0 0 0 1px rgba(10,132,255,0.35)",
                  opacity: hot === null || on ? 1 : 0.55,
                }}
              />
            );
          })}
        </div>
      )}
      <PreviewTriggerButton onClick={onPreview} />
    </div>
  );
}

/** 认出的文字，一行对一行；整段可以直接选中复制，点行尾的按钮只复制这一行 */
function TextList({ res, hot, setHot, onCopy, copied }: LinkProps) {
  const listRef = useRef<HTMLDivElement>(null);
  // 在图上指到某一行时，文字列表把那一行滚进视野
  useEffect(() => {
    if (hot === null) return;
    listRef.current?.querySelector(`[data-i="${hot}"]`)?.scrollIntoView({ block: "nearest", behavior: reduced() ? "auto" : "smooth" });
  }, [hot]);
  if (res.lines.length === 0) {
    return <div className="mt-[20px] text-body text-text-2">这张图里没有认出文字</div>;
  }
  return (
    <div ref={listRef} className="mt-[12px] flex flex-col" onPointerLeave={() => setHot(null)}>
      {res.lines.map((l, i) => (
        <div
          key={i}
          data-i={i}
          onPointerEnter={() => setHot(i)}
          className={`group flex min-h-[32px] items-center gap-[12px] rounded-[8px] px-[10px] transition-colors duration-150 ${hot === i ? "bg-fill-search" : ""}`}
        >
          <span className="w-[20px] shrink-0 text-right text-caption tabular-nums text-text-3">{i + 1}</span>
          <span className="min-w-0 flex-1 select-text py-[6px] text-body text-text" style={{ opacity: l.conf < 0.4 ? 0.6 : 1 }}>
            {l.text}
          </span>
          <button
            type="button"
            onClick={() => onCopy(i)}
            className={`flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[6px] text-text-2 transition-opacity duration-150 hover:text-text ${hot === i || copied === i ? "opacity-100" : "opacity-0"}`}
            title="复制这一行"
          >
            {copied === i ? <Check size={14} style={{ color: "var(--ok)" }} /> : <Copy size={14} />}
          </button>
        </div>
      ))}
    </div>
  );
}
