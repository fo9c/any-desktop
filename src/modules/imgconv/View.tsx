// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-12-18 指定（「工具」栏新增）
// 图片转换：画布里是转好的图（棋盘格上，透明一眼看出），左下角是体积变化；右边操作栏 + 四档设置，改哪档立刻重转。
// 全走系统 ImageIO（WebP 用已打包的 libwebp），不联网。默认去掉拍摄信息（含定位），发图更放心。
import { useCallback, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowDownToLine, Check, Copy, FolderOpen, ImageDown, Image as ImageIcon, Loader2, MapPinOff } from "lucide-react";
import type { ModuleDef } from "../../core/types";
import { PageLayout } from "../../ui";
import { formatBytes } from "../../services";
import { FileRow, FileSection } from "../collector/FileRow";
import Segmented from "../license/Segmented";
import { CHECKER } from "../matte/View";
import { RailButton, useNarrow } from "../x-collector/View";
import { EmptyState, ToolCanvas, fileSrc, source, useFit, useFlash, useImageInput, useSharedSource } from "../imgtool/shared";
import { ImagePreviewModal, PreviewTriggerButton, useSpacePreview } from "../imgtool/ImagePreviewModal";

type Fmt = "jpg" | "png" | "webp" | "heic" | "avif";
type Quality = "90" | "75" | "55";
type Side = "0" | "2560" | "1920" | "1280";
type Meta = "strip" | "keep";

interface ConvOut {
  name: string;
  src: string;
  src_format: string;
  src_bytes: number;
  src_w: number;
  src_h: number;
  frames: number;
  out: string;
  format: Fmt;
  bytes: number;
  width: number;
  height: number;
  had_gps: boolean;
  ms: number;
}

interface Opts {
  format: Fmt;
  quality: Quality;
  side: Side;
  meta: Meta;
}

/** 页面重新挂载时先显示上次的结果和设置（DESIGN.md §8.1） */
/** 结果用的哪张图（图片工具各模式共用一张） */
let origin: string | null = null;
let last: ConvOut | null = null;
let lastOpts: Opts = { format: "jpg", quality: "75", side: "0", meta: "strip" };

const FMT_LABEL: Record<Fmt, string> = { jpg: "JPG", png: "PNG", webp: "WebP", heic: "HEIC", avif: "AVIF" };

export default function ImgconvView({
  module,
  bar,
  headerAction,
}: {
  module: ModuleDef;
  bar?: React.ReactNode;
  headerAction?: React.ReactNode;
}) {
  const [res, setRes] = useState<ConvOut | null>(last);
  const [opts, setOpts] = useState<Opts>(lastOpts);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [copied, flashCopied] = useFlash();
  const [working, setWorking] = useState<"save" | "copy" | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(rootRef);
  const seq = useRef(0);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const { open: previewOpen, setOpen: setPreviewOpen } = useSpacePreview(!!res);

  const run = useCallback(async (path: string, name: string, o: Opts = optsRef.current) => {
    const my = ++seq.current;
    setBusy(true);
    setErr("");
    try {
      const r = await invoke<ConvOut>("imgconv_run", {
        path,
        name,
        format: o.format,
        quality: Number(o.quality),
        maxSide: Number(o.side),
        keepMeta: o.meta === "keep",
      });
      if (my !== seq.current) return;
      last = r;
      setRes(r);
      setSaved(null);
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
  const { drag, pick, paste } = useImageInput("imgconv", take, onError);
  useSharedSource(
    origin,
    (path, name) => {
      origin = path;
      void run(path, name);
    },
    () => clear(),
  );

  function set<K extends keyof Opts>(k: K, v: Opts[K]) {
    const o = { ...optsRef.current, [k]: v };
    lastOpts = o;
    setOpts(o);
    if (res) void run(res.src, res.name, o);
  }

  function clear() {
    seq.current++;
    last = null;
    origin = null;
    source.cur = null;
    setRes(null);
    setBusy(false);
    setErr("");
    setSaved(null);
    void invoke("imgtool_clear", { tool: "imgconv" }).catch(() => {});
  }

  async function save() {
    if (!res) return;
    if (saved) return void invoke("collector_reveal", { path: saved });
    setWorking("save");
    setErr("");
    try {
      setSaved(await invoke<string>("imgtool_save", { tool: "imgconv", file: res.out, name: res.name, suffix: "" }));
    } catch (e) {
      setErr(String(e));
    } finally {
      setWorking(null);
    }
  }

  async function copy() {
    if (!res) return;
    setWorking("copy");
    setErr("");
    try {
      await invoke("imgtool_copy", { tool: "imgconv", file: res.out });
      flashCopied();
    } catch (e) {
      setErr(String(e));
    } finally {
      setWorking(null);
    }
  }

  const actions = (
    // 还没有图时操作按钮不露面（位置照留，结果出来淡入，不挤动布局）
    <div
      className={`${narrow ? "grid grid-cols-2 gap-[8px]" : "flex flex-col gap-[8px]"} transition-opacity duration-200 ${res || busy ? "" : "pointer-events-none opacity-0"}`}
      aria-hidden={!res && !busy}
    >
      <RailButton
        onClick={save}
        disabled={!res || busy || working === "save"}
        tone={saved ? "ok" : undefined}
        working={working === "save"}
        icon={working === "save" ? <Loader2 size={15} className="animate-spin" /> : saved ? <FolderOpen size={15} /> : <ArrowDownToLine size={15} />}
      >
        {saved ? "在访达中显示" : "保存到下载"}
      </RailButton>
      <RailButton
        onClick={copy}
        disabled={!res || busy || working === "copy"}
        tone={copied ? "ok" : undefined}
        working={working === "copy"}
        icon={working === "copy" ? <Loader2 size={15} className="animate-spin" /> : copied ? <Check size={15} /> : <Copy size={15} />}
      >
        {copied ? "已复制" : "复制到剪贴板"}
      </RailButton>
      {err && (
        <div className="col-span-2 text-body" style={{ color: "var(--fail)" }}>
          {err}
        </div>
      )}
    </div>
  );

  // 设置始终可调（没图时先选好，拖进来就按这个转）；PNG 没有质量一说，那一档变淡但不收起，不挤动下面
  const noQuality = opts.format === "png";
  const settings = (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-[16px] gap-y-[12px] [&>span]:whitespace-nowrap">
      <span className="text-body text-text-2">格式</span>
      <Segmented size="sm" stretch items={(Object.keys(FMT_LABEL) as Fmt[]).map((v) => ({ value: v, label: FMT_LABEL[v] }))} value={opts.format} onChange={(v) => set("format", v)} />
      <span className="text-body text-text-2" style={{ opacity: noQuality ? 0.4 : 1 }}>
        质量
      </span>
      <div className="transition-opacity duration-200" style={{ opacity: noQuality ? 0.4 : 1, pointerEvents: noQuality ? "none" : "auto" }}>
        <Segmented
          size="sm"
          stretch
          items={[
            { value: "90", label: "高" },
            { value: "75", label: "中" },
            { value: "55", label: "小" },
          ]}
          value={opts.quality}
          onChange={(v) => set("quality", v)}
        />
      </div>
      <span className="text-body text-text-2">尺寸</span>
      <Segmented
        size="sm"
        stretch
        items={[
          { value: "0", label: "原尺寸" },
          { value: "2560", label: "2560" },
          { value: "1920", label: "1920" },
          { value: "1280", label: "1280" },
        ]}
        value={opts.side}
        onChange={(v) => set("side", v)}
      />
      <span className="text-body text-text-2">信息</span>
      <Segmented
        size="sm"
        stretch
        items={[
          { value: "strip", label: "去掉拍摄信息" },
          { value: "keep", label: "保留" },
        ]}
        value={opts.meta}
        onChange={(v) => set("meta", v)}
      />
    </div>
  );

  // 文件参数：原图 / 结果两行，和采集页同一套行
  const details = res && (
    <FileSection>
      <FileRow icon={<ImageIcon size={15} />} k={res.src_format} size={formatBytes(res.src_bytes)}>
        <span className="flex items-center gap-[12px]">
          <span>原图</span>
          <span>
            {res.src_w}×{res.src_h}
          </span>
          {res.frames > 1 && <span>取第 1 帧</span>}
        </span>
      </FileRow>
      <FileRow icon={<ImageDown size={15} />} k={FMT_LABEL[res.format]} size={formatBytes(res.bytes)}>
        <span className="flex items-center gap-[12px]">
          <span>结果</span>
          <span>
            {res.width}×{res.height}
          </span>
        </span>
      </FileRow>
      {res.had_gps && opts.meta === "strip" && (
        <div className="mt-[6px] flex items-center gap-[6px] text-body text-text-2">
          <MapPinOff size={14} />
          原图带拍摄地点，已去掉
        </div>
      )}
    </FileSection>
  );

  const pct = res && res.src_bytes > 0 ? Math.round((res.bytes / res.src_bytes - 1) * 100) : 0;
  const pctStr = pct === 0 ? "" : pct > 0 ? ` (+${pct}%)` : ` (${pct}%)`;

  return (
    <PageLayout title={module.title} actions={headerAction}>
      <div ref={rootRef} className="flex items-start gap-[28px]">
        <div className="min-w-0 flex-1">
          {narrow && bar && <div className="mb-[12px]">{bar}</div>}
          {narrow && <div className="mb-[16px]">{actions}</div>}
          <ToolCanvas
            resultKey={res?.out ?? null}
            busy={busy}
            drag={drag}
            dropLabel={`松开转成 ${FMT_LABEL[opts.format]}`}
            working="正在转换"
            empty={
              <EmptyState
                glyph={
                  <div className="relative mb-[20px] h-[72px] w-[72px] overflow-hidden rounded-[18px]" style={{ ...CHECKER, backgroundSize: "12px 12px", boxShadow: "0 0 0 1px var(--line)" }}>
                    <ImageDown size={28} strokeWidth={1.75} className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-text" />
                  </div>
                }
                title="把图片拖到这里"
                sub="转成 JPG、PNG、WebP、HEIC、AVIF，可缩小尺寸、去掉定位等拍摄信息"
                onPick={pick}
                onPaste={paste}
              />
            }
          >
            {res && <Result res={res} onPreview={() => setPreviewOpen(true)} />}
          </ToolCanvas>
          {narrow && (
            <div className="mt-[32px] flex flex-col gap-[8px]">
              {settings}
              {details}
            </div>
          )}
        </div>
        {!narrow && (
          <aside className="sticky top-[96px] flex w-[clamp(264px,23%,296px)] shrink-0 flex-col gap-[24px]">
            {bar}
            {actions}
            <div>
              {settings}
              {details}
            </div>
          </aside>
        )}
      </div>
      <ImagePreviewModal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        source={
          res
            ? {
                src: res.out,
                compareSrc: res.src,
                label: `${FMT_LABEL[res.format]} 结果`,
                compareLabel: `原图 (${res.src_format})`,
                meta: `${res.width}×${res.height} · ${formatBytes(res.bytes)}${pctStr}`,
                checker: true,
                width: res.width,
                height: res.height,
              }
            : null
        }
      />
    </PageLayout>
  );
}

/** 转好的图放在棋盘格上；左下角是体积变化（结果就是画面主体，数字只做角标） */
function Result({ res, onPreview }: { res: ConvOut; onPreview: () => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const fit = useFit(boxRef, res.width, res.height);
  const change = res.src_bytes > 0 ? Math.round((res.bytes / res.src_bytes - 1) * 100) : 0;
  return (
    <div ref={boxRef} className="absolute inset-0" style={CHECKER}>
      {fit && (
        <img
          src={fileSrc(res.out)}
          alt=""
          draggable={false}
          onDoubleClick={onPreview}
          className="absolute cursor-zoom-in select-none"
          style={{ left: fit.x, top: fit.y, width: fit.w, height: fit.h }}
        />
      )}
      <span className="pointer-events-none absolute bottom-[12px] left-[12px] flex items-center gap-[6px] rounded-full bg-[rgba(0,0,0,0.55)] px-[10px] py-[3px] text-caption tabular-nums text-white backdrop-blur-md">
        <span className="opacity-70">{formatBytes(res.src_bytes)}</span>
        <span className="opacity-70">→</span>
        <span className="font-semibold">{formatBytes(res.bytes)}</span>
        {change !== 0 && <span style={{ color: change < 0 ? "#30d158" : "#ffb340" }}>{change > 0 ? `+${change}%` : `${change}%`}</span>}
      </span>
      <PreviewTriggerButton onClick={onPreview} />
    </div>
  );
}
