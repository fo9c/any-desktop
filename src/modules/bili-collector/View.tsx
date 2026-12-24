// B 站采集的文件行（「采集」页面里 B 站视频卡片下方使用；共用组件 collector/FileRow）。页面本体在 modules/collector/View.tsx。
// MP4 一行（悬停出复制 / 保存）→ 画质一行（档位 + 编码参数，放不下时横向滑动）。
// 默认 1080P；4K 以上点了才下载（要账号有权限，没有的带锁）。
import { Clapperboard } from "lucide-react";
import { formatBytes } from "../../services";
import { FileRow, FileSection, TierRow } from "../collector/FileRow";
import type { Progress } from "../x-collector/types";
import { clock, type Local, type Stream, type Video } from "./types";

export function FileRow_({
  video,
  local,
  progress,
  busy,
  onSave,
  onCopy,
  onPick,
}: {
  video: Video;
  local: Local | null;
  progress?: Progress;
  busy: boolean;
  onSave: () => Promise<boolean> | void;
  onCopy: () => Promise<boolean> | void;
  /** 点了某个画质：换成这一档并保存到下载 */
  onPick: (s: Stream) => void;
}) {
  const s = video.stream;
  // 画质名不重复写：下一行的档位里已经高亮了当前画质
  const spec = [`${s.width}×${s.height}`, clock(video.duration), `${s.codec} ${s.vkbps} kbps`, s.fps && `${s.fps}fps`, `AAC ${s.akbps} kbps`]
    .filter(Boolean)
    .join(" · ");
  const size = local?.file?.bytes;
  const skipped = progress?.stage === "skipped";
  const call = async (fn: () => Promise<boolean> | void) => (await fn()) ?? true;
  return (
    <FileSection>
      <FileRow
        icon={<Clapperboard size={15} />}
        k="MP4"
        size={size != null ? formatBytes(size) : skipped ? "点击时下载" : `约 ${formatBytes(s.est_bytes)}`}
        actions={{ reset: video.id, what: "视频", copy: () => call(onCopy), save: () => call(onSave) }}
      >
        <span className="truncate">{spec}</span>
      </FileRow>
      {video.tiers.length > 0 && (
        <TierRow tiers={video.tiers} current={s.quality} defaultMax={116} goldFrom={120} progress={progress} busy={busy} onPick={onPick} />
      )}
    </FileSection>
  );
}

export { FileRow_ as FileRow };
