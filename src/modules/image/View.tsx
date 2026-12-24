// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-12-18 指定
// 图片工具：抠图 / 识字 / 转换三种模式一页，标题右边切换。三种模式共用当前这张图（imgtool/shared 的 source），
// 放一次图，切到哪个模式就用这张图做哪件事。各模式的画布和右栏同尺寸，切换时外框不动。
import { useState } from "react";
import { ImageDown, ScanText, Scissors } from "lucide-react";
import type { ModuleDef } from "../../core/types";
import Segmented from "../license/Segmented";
import MatteView from "../matte/View";
import OcrView from "../ocr/View";
import ImgconvView from "../imgconv/View";

type Mode = "matte" | "ocr" | "conv";
let lastMode: Mode = "matte";

export default function ImageView({ module }: { module: ModuleDef }) {
  const [mode, setMode] = useState<Mode>(lastMode);
  const bar = (
    <Segmented
      items={[
        { value: "matte", label: "抠图", icon: Scissors },
        { value: "ocr", label: "识字", icon: ScanText },
        { value: "conv", label: "转换", icon: ImageDown },
      ]}
      value={mode}
      onChange={(v) => {
        lastMode = v;
        setMode(v);
      }}
    />
  );
  if (mode === "ocr") return <OcrView key="ocr" module={module} bar={bar} />;
  if (mode === "conv") return <ImgconvView key="conv" module={module} bar={bar} />;
  return <MatteView key="matte" module={module} bar={bar} />;
}
