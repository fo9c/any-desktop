// YouTube 采集的文件行（共用组件 collector/FileRow）：MP4 一行（悬停出复制 / 保存）→ 画质一行（档位 + 编码）。
// 默认 1080p；更高的档位点了才下载，4K 以上特别标出。
import { Clapperboard } from "lucide-react";
import { formatBytes } from "../../services";
import { FileRow, FileSection, TierRow } from "../collector/FileRow";
import type { Progress } from "../x-collector/types";
import { clock } from "../bili-collector/types";
import type { Local, Stream, Video } from "./types";

export function FileRows({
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
  const spec = [`${s.width}×${s.height}`, clock(video.duration), `${s.codec} ${s.vkbps} kbps`, s.fps && `${s.fps}fps`, s.akbps && `AAC ${s.akbps} kbps`]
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
      {video.tiers.length > 1 && (
        <TierRow tiers={video.tiers} current={s.quality} defaultMax={1080} goldFrom={2160} progress={progress} busy={busy} onPick={onPick} />
      )}
    </FileSection>
  );
}
