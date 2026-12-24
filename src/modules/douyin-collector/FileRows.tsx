// 抖音卡片下方的文件列表（共用组件见 collector/FileRow.tsx）。视频：MP4 → 画质 → 音乐；图文：JPEG → 音乐。
import { type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Clapperboard, Image as ImageIcon, Music2, SlidersHorizontal } from "lucide-react";
import { FileRow as Row, FileSection, TierChip } from "../collector/FileRow";
import { formatBytes } from "../../services";
import type { Progress } from "../x-collector/types";
import { clock, type Local, type Work } from "./types";

export interface FileRowsProps {
  work: Work;
  local: Local | null;
  progress: Record<number, Progress>;
  onSave: (indices: number[]) => Promise<boolean> | void;
  onCopy: (indices: number[]) => Promise<boolean> | void;
}

export function FileRows({ work, local, progress, onSave, onCopy }: FileRowsProps) {
  const v = work.video;
  const m = work.music;
  const all = async (fn: (i: number[]) => Promise<boolean> | void) => (await fn([])) ?? true;
  const rows: ReactNode[] = [];

  if (work.kind === "video" && v) {
    const s = v.stream;
    rows.push(
      <Row
        key="mp4"
        icon={<Clapperboard size={15} />}
        k="MP4"
        size={formatBytes(local?.files[0]?.bytes ?? s.bytes)}
        actions={{ reset: work.id, what: "视频", copy: () => all(onCopy), save: () => all(onSave) }}
      >
        <span className="truncate">{[`${s.width}×${s.height}`, clock(v.duration_ms), `${s.codec} ${s.kbps} kbps`, "含音轨", "无水印"].join(" · ")}</span>
      </Row>,
    );
    if (v.tiers.length > 0)
      rows.push(
        <Row key="tiers" scroll icon={<SlidersHorizontal size={14} />} k="画质">
          {v.tiers.map((t) => (
            <TierChip key={`${t.label}-${t.codec}`} label={t.label} param={t.codec} current={t.current} />
          ))}
        </Row>,
      );
  } else {
    const imgs = work.images;
    const sizes = new Map<string, number>();
    imgs.forEach((im) => sizes.set(`${im.width}×${im.height}`, (sizes.get(`${im.width}×${im.height}`) ?? 0) + 1));
    const dims = [...sizes.entries()].map(([d, n]) => (sizes.size > 1 ? `${d} ×${n}` : d)).join("、");
    const gifs = imgs.filter((i) => i.gif).length;
    const lives = imgs.filter((i) => i.live && !i.gif).length;
    const done = local?.files.filter(Boolean) ?? [];
    const total = done.length === imgs.length ? done.reduce((a, f) => a + (f?.bytes ?? 0), 0) : null;
    const loading = done.length < imgs.length && Object.values(progress).some((p) => p.stage === "download" || p.stage === "convert");
    rows.push(
      <Row
        key="jpeg"
        icon={<ImageIcon size={15} />}
        k={gifs === imgs.length ? "GIF" : gifs ? "JPEG · GIF" : "JPEG"}
        size={total != null ? formatBytes(total) : loading ? `${done.length}/${imgs.length}` : undefined}
        actions={{ reset: work.id, what: `全部 ${imgs.length} 张`, copy: () => all(onCopy), save: () => all(onSave) }}
      >
        <span className="truncate">{[`${imgs.length} 张`, dims, gifs ? `${gifs} 张动图` : "", lives ? `${lives} 张实况` : "", "无水印"].filter(Boolean).join(" · ")}</span>
      </Row>,
    );
  }

  if (m)
    rows.push(
      <Row
        key="music"
        icon={<Music2 size={15} />}
        k="音乐"
        size={local?.music ? formatBytes(local.music.bytes) : undefined}
        actions={{
          reset: work.id,
          what: "音乐",
          copy: () => invoke("douyin_copy_music", { work }),
          save: () => invoke("douyin_save_music", { work }),
        }}
      >
        <span className="truncate">{[m.title, m.author && !m.title.includes(m.author) ? m.author : "", m.duration ? clock(m.duration * 1000) : ""].filter(Boolean).join(" · ")}</span>
      </Row>,
    );

  return <FileSection>{rows}</FileSection>;
}
