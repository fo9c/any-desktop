// 媒体工具（统一多媒体入口）：
// - 顶栏右侧保持空白干净，绝不与标题争位；
// - 初始统一中性入口画布：拖入 / 选择 / 粘贴图片或视频后自动识别并进入对应处理界面；
// - 图片工作台把「抠图 / 识字 / 转换」放在右侧功能栏顶部，与「保存到下载 / 复制 / 换个文件」自然归位，不重复出现两个切换按钮。
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { open } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, motion } from "motion/react";
import { ClipboardPaste, FolderPlus, ImageDown, Layers, RefreshCw, ScanText, Scissors } from "lucide-react";
import type { ModuleDef } from "../../core/types";
import { PageLayout } from "../../ui";
import { navigateTo } from "../../lib/navigate";
import { usePageActive } from "../../lib/pageActive";
import { setPendingLink } from "../../lib/pendingLink";
import { isWindows } from "../../lib/platform";
import { onPendingMedia, peekPendingMedia, setPendingMedia, takePendingMedia } from "../../lib/pendingVideo";
import { isCollectable } from "../collector/links";
import Segmented from "../license/Segmented";
import MatteView from "../matte/View";
import OcrView from "../ocr/View";
import ImgconvView from "../imgconv/View";
import VidtrimView, { VIDEO_EXTS, clearVidtrimCache, isVideo } from "../vidtrim/View";
import { EXTS as IMAGE_EXTS, isImage, source, stem } from "../imgtool/shared";
import EngineSetupCard, { type AiEngineStatus } from "./EngineSetupCard";
import "./media-hub.css";

type Workspace = "hub" | "image" | "video";
type ImageMode = "matte" | "ocr" | "conv";

interface PastedMedia {
  kind: "image" | "video";
  path: string;
  name: string;
}

let lastWorkspace: Workspace = "hub";
let lastImageMode: ImageMode = "matte";

export default function ImageView({ module }: { module: ModuleDef }) {
  const winMode = isWindows();
  const active = usePageActive();
  const activeRef = useRef(active);
  activeRef.current = active;

  const [workspace, setWorkspace] = useState<Workspace>(() => {
    const p = peekPendingMedia();
    if (p) return p.kind;
    if (lastWorkspace === "image" && source.cur) return "image";
    if (lastWorkspace === "video") return "video";
    return "hub";
  });
  const wsRef = useRef(workspace);
  wsRef.current = workspace;

  const [imgMode, setImgMode] = useState<ImageMode>(() => lastImageMode);
  const [status, setStatus] = useState<AiEngineStatus | null>(null);
  const [dragKind, setDragKind] = useState<"image" | "video" | null>(null);
  const [hubErr, setHubErr] = useState("");
  const [hubBusy, setHubBusy] = useState(false);

  const enterWorkspace = useCallback((ws: Workspace) => {
    lastWorkspace = ws;
    setWorkspace(ws);
    setHubErr("");
  }, []);

  const openImage = useCallback(
    (path: string, name?: string) => {
      source.cur = { path, name: name ?? stem(path) };
      enterWorkspace("image");
    },
    [enterWorkspace],
  );

  const openVideo = useCallback(
    (path: string, name?: string) => {
      setPendingMedia("video", path, name ?? stem(path));
      enterWorkspace("video");
    },
    [enterWorkspace],
  );

  useEffect(() => {
    if (!winMode) return;
    invoke<AiEngineStatus>("ai_engine_status")
      .then(setStatus)
      .catch(() => {});
  }, [winMode]);

  useEffect(() => {
    const consume = () => {
      const p = peekPendingMedia();
      if (!p) return;
      if (p.kind === "image") {
        const taken = takePendingMedia();
        if (taken) openImage(taken.path, taken.name);
      } else {
        enterWorkspace("video");
      }
    };
    consume();
    return onPendingMedia(consume);
  }, [openImage, enterWorkspace]);

  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        if (!activeRef.current) return;
        const t = e.payload.type;
        if (t === "enter") {
          if (wsRef.current === "hub") {
            if (e.payload.paths.some(isVideo)) setDragKind("video");
            else if (e.payload.paths.some(isImage)) setDragKind("image");
            else setDragKind(null);
          }
        } else if (t === "leave") {
          setDragKind(null);
        } else if (t === "drop") {
          setDragKind(null);
          const vp = e.payload.paths.find(isVideo);
          const ip = e.payload.paths.find(isImage);
          if (wsRef.current === "hub") {
            if (vp) openVideo(vp, stem(vp));
            else if (ip) openImage(ip, stem(ip));
          } else if (wsRef.current === "image" && vp) {
            openVideo(vp, stem(vp));
          }
        }
      })
      .then((f) => (dead ? f() : (off = f)))
      .catch(() => {});
    return () => {
      dead = true;
      off?.();
    };
  }, [openImage, openVideo]);

  const pickAnyFile = useCallback(async () => {
    setHubErr("");
    const p = await open({
      multiple: false,
      directory: false,
      filters: [
        { name: "图片与视频", extensions: [...IMAGE_EXTS, ...VIDEO_EXTS] },
        { name: "图片", extensions: IMAGE_EXTS },
        { name: "视频", extensions: VIDEO_EXTS },
      ],
    }).catch(() => null);
    if (typeof p !== "string") return;
    if (isVideo(p)) openVideo(p, stem(p));
    else if (isImage(p)) openImage(p, stem(p));
    else setHubErr("暂不支持该文件格式，请选择常见图片或视频");
  }, [openImage, openVideo]);

  const pasteAnyMedia = useCallback(async () => {
    if (hubBusy) return;
    setHubBusy(true);
    setHubErr("");
    try {
      const res = await invoke<PastedMedia>("media_paste");
      if (res.kind === "video") openVideo(res.path, res.name);
      else openImage(res.path, res.name);
    } catch (e) {
      try {
        const text = ((await readText()) ?? "").trim();
        if (isCollectable(text)) {
          setPendingLink(text);
          navigateTo("collector");
          return;
        }
      } catch {
        // ignore clipboard text error
      }
      setHubErr(String(e));
    } finally {
      setHubBusy(false);
    }
  }, [hubBusy, openImage, openVideo]);

  useEffect(() => {
    if (!active || workspace !== "hub") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        e.preventDefault();
        void pasteAnyMedia();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, workspace, pasteAnyMedia]);

  const switchImgMode = (v: ImageMode) => {
    lastImageMode = v;
    setImgMode(v);
  };

  // 1. 统一极简中性入口（零花哨配色、零顶栏分栏）
  if (workspace === "hub") {
    return (
      <PageLayout title={module.title}>
        <div className="mh-stage">
          <div className="mh-icon-box" aria-hidden="true">
            <Layers size={26} strokeWidth={1.7} />
          </div>

          <div className="mh-title">把图片或视频拖到这里</div>
          <div className="mh-sub">图片自动进入抠图、识字与转换，视频自动进入剪辑</div>

          <div className="mh-actions">
            <button
              type="button"
              onClick={() => void pickAnyFile()}
              className="license-btn xc-rail flex h-[34px] items-center gap-[7px] rounded-full px-[15px] text-body font-medium"
            >
              <FolderPlus size={15} />
              选择文件
            </button>
            <button
              type="button"
              onClick={() => void pasteAnyMedia()}
              disabled={hubBusy}
              className="license-btn xc-rail flex h-[34px] items-center gap-[7px] rounded-full px-[15px] text-body font-medium"
            >
              <ClipboardPaste size={15} />
              从剪贴板粘贴
            </button>
          </div>

          <div className="mh-hint">支持 PNG / JPG / WebP / HEIC · MP4 / MOV / WebM，或直接按 {winMode ? "Ctrl+V" : "⌘V"}</div>
          {hubErr && <div className="mh-err">{hubErr}</div>}

          <AnimatePresence>
            {dragKind && (
              <motion.div
                className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[14px] bg-[rgba(10,132,255,0.08)]"
                style={{ boxShadow: "inset 0 0 0 2px var(--accent)" }}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.15 }}
              >
                <span className="rounded-full bg-accent px-[14px] py-[6px] text-body font-medium text-white">
                  {dragKind === "video" ? "松开进入视频剪辑" : "松开进入图片处理"}
                </span>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </PageLayout>
    );
  }

  // 顶栏右上角：与「媒体工具」标题平齐的独立「重选」按钮（不混在下方正式操作区里）
  const reselectBtn = (
    <button
      type="button"
      onClick={() => {
        if (workspace === "video") {
          clearVidtrimCache();
          void invoke("vidtrim_clear").catch(() => {});
        } else {
          source.cur = null;
          void invoke("matte_clear").catch(() => {});
          void invoke("imgtool_clear", { tool: "ocr" }).catch(() => {});
          void invoke("imgtool_clear", { tool: "imgconv" }).catch(() => {});
        }
        enterWorkspace("hub");
      }}
      className="license-btn xc-rail flex h-[30px] items-center gap-[6px] rounded-full px-[12px] text-[12.5px] font-medium"
    >
      <RefreshCw size={13} />
      <span>重选</span>
    </button>
  );

  // 2. 视频剪辑工作台（右上角独立「重选」，右侧功能区只留导出/复制/设置）
  if (workspace === "video") {
    return (
      <VidtrimView
        key="video"
        module={module}
        headerAction={reselectBtn}
        onDropImage={(path, name) => openImage(path, name)}
      />
    );
  }

  // 3. 图片处理工作台（右上角独立「重选」，右侧功能区只留 抠图/识字/转换 + 保存/复制/参数）
  const modeBar = (
    <Segmented
      size="sm"
      stretch
      items={[
        { value: "matte" as ImageMode, label: "抠图", icon: Scissors },
        { value: "ocr" as ImageMode, label: "识字", icon: ScanText },
        { value: "conv" as ImageMode, label: "转换", icon: ImageDown },
      ]}
      value={imgMode}
      onChange={switchImgMode}
    />
  );

  if (winMode && imgMode === "matte" && status && !status.native_apple && !status.matte_ready) {
    return <EngineSetupCard title={module.title} bar={reselectBtn} kind="matte" status={status} onReady={setStatus} />;
  }
  if (winMode && imgMode === "ocr" && status && !status.native_apple && !status.ocr_ready) {
    return <EngineSetupCard title={module.title} bar={reselectBtn} kind="ocr" status={status} onReady={setStatus} />;
  }

  if (imgMode === "ocr") return <OcrView key="ocr" module={module} bar={modeBar} headerAction={reselectBtn} />;
  if (imgMode === "conv") return <ImgconvView key="conv" module={module} bar={modeBar} headerAction={reselectBtn} />;
  return <MatteView key="matte" module={module} bar={modeBar} headerAction={reselectBtn} />;
}
