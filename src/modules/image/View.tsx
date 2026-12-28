// 特殊摆放组件：只守外框（DESIGN.md §7）
// 媒体工具：抠图 / 识字 / 转换 / 视频剪辑四种模式一页，标题右边切换。
// 图片模式共用当前图（source），拖入视频或从采集工具点「截取片段」时自动切入视频剪辑；在视频页拖入图片自动切回抠图。
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Film, ImageDown, ScanText, Scissors } from "lucide-react";
import type { ModuleDef } from "../../core/types";
import { usePageActive } from "../../lib/pageActive";
import { isWindows } from "../../lib/platform";
import { onPendingVideo, peekPendingVideo, setPendingVideo } from "../../lib/pendingVideo";
import Segmented from "../license/Segmented";
import MatteView from "../matte/View";
import OcrView from "../ocr/View";
import ImgconvView from "../imgconv/View";
import VidtrimView, { isVideo } from "../vidtrim/View";
import { source, stem } from "../imgtool/shared";
import EngineSetupCard, { type AiEngineStatus } from "./EngineSetupCard";

type Mode = "matte" | "ocr" | "conv" | "video";
let lastMode: Mode | null = null;

export default function ImageView({ module }: { module: ModuleDef }) {
  const winMode = isWindows();
  const active = usePageActive();
  const activeRef = useRef(active);
  activeRef.current = active;
  const [mode, setMode] = useState<Mode>(() => (peekPendingVideo() ? "video" : lastMode ?? "matte"));
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [status, setStatus] = useState<AiEngineStatus | null>(null);

  useEffect(() => {
    if (!winMode) return;
    invoke<AiEngineStatus>("ai_engine_status")
      .then(setStatus)
      .catch(() => {});
  }, [winMode]);

  // 从采集工具点了「截取片段」：自动切到视频剪辑模式
  useEffect(() => {
    if (peekPendingVideo()) {
      lastMode = "video";
      setMode("video");
    }
    return onPendingVideo(() => {
      lastMode = "video";
      setMode("video");
    });
  }, []);

  // 在图片模式里直接拖入视频文件时，自动切到视频剪辑模式并载入
  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        if (!activeRef.current || modeRef.current === "video") return;
        if (e.payload.type === "drop") {
          const vp = e.payload.paths.find(isVideo);
          if (vp) {
            setPendingVideo(vp, stem(vp));
            lastMode = "video";
            setMode("video");
          }
        }
      })
      .then((f) => (dead ? f() : (off = f)))
      .catch(() => {});
    return () => {
      dead = true;
      off?.();
    };
  }, []);

  const switchMode = (v: Mode) => {
    lastMode = v;
    setMode(v);
  };

  const bar = (
    <Segmented
      items={[
        { value: "matte", label: "抠图", icon: Scissors },
        { value: "ocr", label: "识字", icon: ScanText },
        { value: "conv", label: "转换", icon: ImageDown },
        { value: "video", label: "视频剪辑", icon: Film },
      ]}
      value={mode}
      onChange={switchMode}
    />
  );

  // Windows 端：若本地 ONNX 引擎尚未下载，先展示按需一键下载卡片，下完自动切入真实抠图/识字界面
  if (winMode && mode === "matte" && status && !status.native_apple && !status.matte_ready) {
    return <EngineSetupCard title={module.title} bar={bar} kind="matte" status={status} onReady={setStatus} />;
  }
  if (winMode && mode === "ocr" && status && !status.native_apple && !status.ocr_ready) {
    return <EngineSetupCard title={module.title} bar={bar} kind="ocr" status={status} onReady={setStatus} />;
  }

  if (mode === "video") {
    return (
      <VidtrimView
        key="video"
        module={module}
        bar={bar}
        onDropImage={(path, name) => {
          source.cur = { path, name };
          switchMode("matte");
        }}
      />
    );
  }
  if (mode === "ocr") return <OcrView key="ocr" module={module} bar={bar} />;
  if (mode === "conv") return <ImgconvView key="conv" module={module} bar={bar} />;
  return <MatteView key="matte" module={module} bar={bar} />;
}
