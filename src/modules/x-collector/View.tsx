// 采集页面共用的部件（X 和 B 站都用）：右侧按钮、窗口可见性、采集时间、窄窗口判断，以及 X 帖子的文件列表。
// 页面本体在 modules/collector/View.tsx。
import React, { useEffect, useState, type ReactNode } from "react";
import { Clapperboard, Film, Image as ImageIcon } from "lucide-react";
import { formatBytes } from "../../services";
import { FileRow, FileSection } from "../collector/FileRow";
import { KIND_LABEL, OUTPUT_LABEL, specOf, type Local, type Post, type Progress } from "./types";

const KIND_ICON = { photo: ImageIcon, gif: Film, video: Clapperboard } as const;

export function RailButton({
  onClick,
  disabled,
  tone,
  icon,
  working,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  working?: boolean;
  tone?: "ok" | "err";
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-busy={working || undefined}
      // 不用透明度表示禁用：WebKit 在透明度动画中途换字会残留旧文字（重影），只改颜色
      className={`license-btn xc-rail flex h-[44px] w-full items-center gap-[10px] rounded-[12px] px-[14px] text-left text-body font-medium tabular-nums disabled:pointer-events-none ${
        tone === "ok" ? "is-ok" : tone === "err" ? "is-err" : ""
      }`}
    >
      <span className="flex w-[16px] shrink-0 justify-center">{icon}</span>
      <span key={String(children)} className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}

export function useWindowVisible() {
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const on = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

/** 采集时间：静态显示，不随时间跳动。今天 14:02 / 11月15日 / 2025/11/15 */
export function collectedAt(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** 帖子下方的文件列表（共用组件 collector/FileRow）：每个文件一行，右侧是大小；悬停这一行出现复制 / 保存这一项。 */
export function FileList({
  post,
  local,
  progress,
  onSave,
  onCopy,
}: {
  post: Post;
  local: Local | null;
  progress: Record<number, Progress>;
  onSave: (indices: number[]) => Promise<boolean> | void;
  onCopy: (indices: number[]) => Promise<boolean> | void;
}) {
  const call = async (fn: (i: number[]) => Promise<boolean> | void, i: number) => (await fn([i])) ?? true;
  return (
    <FileSection>
      {post.media.map((m, i) => {
        const Icon = KIND_ICON[m.kind];
        const spec = specOf(m);
        const ready = local?.files[i]?.bytes;
        const skipped = progress[i]?.stage === "skipped";
        return (
          <FileRow
            key={m.url}
            icon={<Icon size={15} />}
            k={OUTPUT_LABEL(m)}
            size={ready != null ? formatBytes(ready) : skipped ? "点击时下载" : undefined}
            actions={{ reset: post.id, what: KIND_LABEL[m.kind], copy: () => call(onCopy, i), save: () => call(onSave, i) }}
          >
            <span className="truncate">{m.kind === "gif" ? "X 存成了视频，这里转回 .gif" : spec || "最高规格"}</span>
          </FileRow>
        );
      })}
    </FileSection>
  );
}

/** 宽度不够放侧栏时（最小窗口），操作按钮并排放到帖子上方，最近列表放到最下面。 */
export function useNarrow(ref: React.RefObject<HTMLDivElement>) {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < 680));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return narrow;
}
