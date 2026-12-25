// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-12-18 指定
// 图片工具：抠图 / 识字 / 转换三种模式一页，标题右边切换。三种模式共用当前这张图（imgtool/shared 的 source），
// 放一次图，切到哪个模式就用这张图做哪件事。各模式的画布和右栏同尺寸，切换时外框不动。
import { useState } from "react";
import { ImageDown, ScanText, Scissors, Sparkles } from "lucide-react";
import type { ModuleDef } from "../../core/types";
import { Button, PageTitle } from "../../ui";
import { isWindows } from "../../lib/platform";
import Segmented from "../license/Segmented";
import MatteView from "../matte/View";
import OcrView from "../ocr/View";
import ImgconvView from "../imgconv/View";

type Mode = "matte" | "ocr" | "conv";
let lastMode: Mode | null = null;

export default function ImageView({ module }: { module: ModuleDef }) {
  const winMode = isWindows();
  const [mode, setMode] = useState<Mode>(() => lastMode ?? (winMode ? "conv" : "matte"));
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

  // Windows 端先完整支持「格式转换」，抠图与识字给清晰的柔和占位说明，避免报错打断
  if (winMode && (mode === "matte" || mode === "ocr")) {
    const name = mode === "matte" ? "智能抠图" : "文字识别 (OCR)";
    return (
      <div className="px-gutter pb-page-bottom pt-page-header">
        <div className="flex max-w-page flex-col gap-page-title">
          <div className="flex items-center justify-between gap-4">
            <PageTitle>{module.title}</PageTitle>
            {bar}
          </div>
          <div
            className="flex min-h-[340px] flex-col items-center justify-center gap-3 rounded-card bg-bg-sub px-6 text-center"
            style={{ boxShadow: "inset 0 0 0 0.5px var(--line)" }}
          >
            <div
              className="grid h-[48px] w-[48px] place-items-center rounded-full"
              style={{ background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent)" }}
            >
              <Sparkles size={20} strokeWidth={1.8} />
            </div>
            <div className="text-[15px] font-semibold text-text">{name} 正在适配 Windows</div>
            <div className="max-w-[380px] text-body text-text-2">
              目前 macOS 端依托系统 Vision 框架可用；Windows 端已完整支持 JPG / PNG / WebP 批量格式转换与尺寸压缩。
            </div>
            <div className="mt-1">
              <Button variant="primary" onClick={() => switchMode("conv")}>
                <ImageDown size={14} />
                切换到格式转换
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (mode === "ocr") return <OcrView key="ocr" module={module} bar={bar} />;
  if (mode === "conv") return <ImgconvView key="conv" module={module} bar={bar} />;
  return <MatteView key="matte" module={module} bar={bar} />;
}
