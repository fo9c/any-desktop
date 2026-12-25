// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-12-18 指定
// 图片工具：抠图 / 识字 / 转换三种模式一页，标题右边切换。三种模式共用当前这张图（imgtool/shared 的 source），
// 放一次图，切到哪个模式就用这张图做哪件事。各模式的画布和右栏同尺寸，切换时外框不动。
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ImageDown, ScanText, Scissors } from "lucide-react";
import type { ModuleDef } from "../../core/types";
import { isWindows } from "../../lib/platform";
import Segmented from "../license/Segmented";
import MatteView from "../matte/View";
import OcrView from "../ocr/View";
import ImgconvView from "../imgconv/View";
import EngineSetupCard, { type AiEngineStatus } from "./EngineSetupCard";

type Mode = "matte" | "ocr" | "conv";
let lastMode: Mode | null = null;

export default function ImageView({ module }: { module: ModuleDef }) {
  const winMode = isWindows();
  const [mode, setMode] = useState<Mode>(() => lastMode ?? "matte");
  const [status, setStatus] = useState<AiEngineStatus | null>(null);

  useEffect(() => {
    if (!winMode) return;
    invoke<AiEngineStatus>("ai_engine_status")
      .then(setStatus)
      .catch(() => {});
  }, [winMode]);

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

  if (mode === "ocr") return <OcrView key="ocr" module={module} bar={bar} />;
  if (mode === "conv") return <ImgconvView key="conv" module={module} bar={bar} />;
  return <MatteView key="matte" module={module} bar={bar} />;
}
