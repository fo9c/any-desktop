// 媒体工具（统一多媒体入口）：
// 初始不分栏，拖入 / 选择 / 粘贴任意图片或视频后自动识别类型并进入对应的专属处理界面：
// - 图片 → 自动进入图片处理工作台（抠图 / 识字 / 转换三模式按需切换）
// - 视频 → 自动进入视频剪辑工作台（胶片时间轴无损快剪 / 精准裁剪 / 静音 / 转 GIF）
// - 粘贴采集链接 → 自动跳到采集工具解析
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { open } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, ClipboardPaste, Film, FolderPlus, Image as ImageIcon, ImageDown, ScanText, Scissors } from "lucide-react";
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
import VidtrimView, { VIDEO_EXTS, isVideo } from "../vidtrim/View";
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

  // 承接来自「采集工具」（视频截取片段 / 图片处理）的直达跳转
  useEffect(() => {
    const consume = () => {
      const p = peekPendingMedia();
      if (!p) return;
      if (p.kind === "image") {
        const taken = takePendingMedia();
        if (taken) openImage(taken.path, taken.name);
      } else {
        // 视频保留给 VidtrimView 挂载时消费
        enterWorkspace("video");
      }
    };
    consume();
    return onPendingMedia(consume);
  }, [openImage, enterWorkspace]);

  // 统一拖放识别：在首页或任意工作台拖入图片/视频，自动路由到对应界面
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
    else setHubErr("暂不支持该文件格式，请选择常见图片或视频文件");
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
      // 如果剪贴板不是文件或截图，再检查是不是可采集的社媒链接，顺手带去采集解析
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

  // 入口页支持直接 Cmd/Ctrl+V 粘贴导入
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

  // 1. 统一多媒体入口（未选文件时：干净无分栏，自动识别图片/视频）
  if (workspace === "hub") {
    return (
      <PageLayout title={module.title}>
        <div className="mh-stage">
          <div className="mh-center">
            <div className="mh-emblem" aria-hidden="true">
              <div className="mh-emblem-card img">
                <ImageIcon size={24} strokeWidth={1.75} />
              </div>
              <div className="mh-emblem-card vid">
                <Film size={24} strokeWidth={1.75} />
              </div>
            </div>

            <div className="mh-title">拖入图片或视频，自动进入对应处理</div>
            <div className="mh-sub">
              图片自动进入抠图、文字识别与格式转换；视频自动进入胶片时间轴快速剪辑与转 GIF
            </div>

            <div className="mh-actions">
              <button type="button" onClick={() => void pickAnyFile()} className="mh-btn-primary">
                <FolderPlus size={15} />
                <span>选择图片或视频</span>
              </button>
              <button type="button" onClick={() => void pasteAnyMedia()} disabled={hubBusy} className="mh-btn-secondary">
                <ClipboardPaste size={15} />
                <span>从剪贴板导入</span>
                <span className="mh-kbd">{winMode ? "Ctrl V" : "⌘V"}</span>
              </button>
            </div>

            {hubErr && <div className="mh-err">{hubErr}</div>}
          </div>

          <div className="mh-caps">
            <div className="mh-cap-card">
              <div className="mh-cap-icon img">
                <Scissors size={16} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div className="mh-cap-title">图片处理</div>
                <div className="mh-cap-desc">智能抠图 · 局部识字 · 格式转换压缩</div>
              </div>
            </div>
            <div className="mh-cap-card">
              <div className="mh-cap-icon vid">
                <Film size={16} />
              </div>
              <div style={{ minWidth: 0 }}>
                <div className="mh-cap-title">视频剪辑</div>
                <div className="mh-cap-desc">无损秒剪 · 精准截取 · 消音 · 转 GIF</div>
              </div>
            </div>
          </div>

          <AnimatePresence>
            {dragKind && (
              <motion.div
                className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[20px] bg-[rgba(10,132,255,0.09)] backdrop-blur-[2px]"
                style={{ boxShadow: "inset 0 0 0 2px var(--accent)" }}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.15 }}
              >
                <span className="rounded-full bg-accent px-[16px] py-[7px] text-body font-medium text-white shadow-md">
                  {dragKind === "video" ? "松开进入视频剪辑" : "松开进入图片处理"}
                </span>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </PageLayout>
    );
  }

  // 2. 视频剪辑工作台（自动聚焦剪辑，顶部只留返回入口，不展示无关的图片分栏）
  if (workspace === "video") {
    const videoBar = (
      <button
        type="button"
        className="mh-back-btn"
        onClick={() => {
          void invoke("vidtrim_clear").catch(() => {});
          enterWorkspace("hub");
        }}
      >
        <ArrowLeft size={13} />
        <span>换个文件</span>
      </button>
    );
    return (
      <VidtrimView
        key="video"
        module={module}
        bar={videoBar}
        onCleared={() => enterWorkspace("hub")}
        onDropImage={(path, name) => openImage(path, name)}
      />
    );
  }

  // 3. 图片处理工作台（仅展示图片专属的 抠图 / 识字 / 转换 三档切换）
  const imgBar = (
    <div className="flex items-center gap-[8px]">
      <Segmented
        items={[
          { value: "matte" as ImageMode, label: "抠图", icon: Scissors },
          { value: "ocr" as ImageMode, label: "识字", icon: ScanText },
          { value: "conv" as ImageMode, label: "转换", icon: ImageDown },
        ]}
        value={imgMode}
        onChange={switchImgMode}
      />
      <button
        type="button"
        className="mh-back-btn"
        onClick={() => {
          source.cur = null;
          enterWorkspace("hub");
        }}
      >
        <ArrowLeft size={13} />
        <span>重选</span>
      </button>
    </div>
  );

  if (winMode && imgMode === "matte" && status && !status.native_apple && !status.matte_ready) {
    return <EngineSetupCard title={module.title} bar={imgBar} kind="matte" status={status} onReady={setStatus} />;
  }
  if (winMode && imgMode === "ocr" && status && !status.native_apple && !status.ocr_ready) {
    return <EngineSetupCard title={module.title} bar={imgBar} kind="ocr" status={status} onReady={setStatus} />;
  }

  const backToHub = () => enterWorkspace("hub");
  if (imgMode === "ocr") return <OcrView key="ocr" module={module} bar={imgBar} onCleared={backToHub} />;
  if (imgMode === "conv") return <ImgconvView key="conv" module={module} bar={imgBar} onCleared={backToHub} />;
  return <MatteView key="matte" module={module} bar={imgBar} onCleared={backToHub} />;
}
