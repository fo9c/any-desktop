// 特殊摆放组件：只守外框（DESIGN.md §7）。YouTube 视频卡片，版式和 B 站视频卡片一致：
// 视频（主体，自动播放、可放大）→ 频道行（头像、名字 / 发布时间）→ 标题 → 数据行 → 标签栏（Shorts / 直播回放打头）。
// 排版用共用组件 collector/CardStack，间距、字号不在这里手写。
import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { AnimatePresence } from "motion/react";
import { BadgeCheck, MessageCircle, ThumbsUp, TvMinimalPlay } from "lucide-react";
import { Ambient, Tile, useSpaceToOpen } from "../x-collector/PostCard";
import Lightbox from "../x-collector/Lightbox";
import { type Local as XLocal, type MediaItem, type Post, type Progress, type TileResult } from "../x-collector/types";
import { pubDate } from "../bili-collector/types";
import { TagChip } from "../collector/Chip";
import { AuthorRow, Block, CardStack, StatRow, T, TagRow, type Stat } from "../collector/CardStack";
import type { Local, Video } from "./types";

const src = (p?: string | null) => (p ? convertFileSrc(p, "xcache") : undefined);

export interface VideoCardProps {
  video: Video;
  local: Local | null;
  active: boolean;
  progress?: Progress;
  watching: boolean;
  result?: TileResult;
  busy: boolean;
  onSave: () => Promise<boolean> | void;
  onCopy: () => Promise<boolean> | void;
}

export default function VideoCard({ video, local, active, progress, watching, result, busy, onSave, onCopy }: VideoCardProps) {
  const [viewing, setViewing] = useState(false);
  const startAt = useRef(0);
  useSpaceToOpen(active && !viewing, () => {
    startAt.current = 0;
    setViewing(true);
  });
  useEffect(() => setViewing(false), [video.id]);

  const ratio = video.width && video.height ? video.width / video.height : 16 / 9;
  const m: MediaItem = {
    kind: "video",
    width: video.width,
    height: video.height,
    exact: true,
    orig_w: video.width || 1920,
    orig_h: video.height || 1080,
    url: video.url,
    thumb: video.cover,
    ext: "mp4",
    bitrate: video.stream.vkbps * 1000,
    duration_ms: video.duration * 1000,
    alt: video.title,
  };
  const asPost = { id: video.id, media: [m] } as unknown as Post;
  const asLocal: XLocal = {
    avatar: local?.avatar ?? null,
    thumbs: [local?.cover ?? null],
    files: [local?.file ?? null],
    previews: [local?.file?.path ?? null],
    palette: local?.palette ?? [],
  };

  // 数据：播放、评论、点赞（YouTube 不公开收藏数；拿不到的不显示）
  const stats: Stat[] = [
    { icon: TvMinimalPlay, n: video.stat.view, label: "播放" },
    ...(video.stat.comment != null ? [{ icon: MessageCircle, n: video.stat.comment, label: "评论" }] : []),
    ...(video.stat.like != null ? [{ icon: ThumbsUp, n: video.stat.like, label: "点赞" }] : []),
  ];
  const lead = video.shorts ? "Shorts" : video.was_live ? "直播回放" : null;

  return (
    <article className="relative w-full">
      {local && <Ambient palette={local.palette} />}
      <div className="relative">
        <CardStack>
          <Block kind="media">
            <div
              className="relative overflow-hidden rounded-[16px] shadow-[0_0_0_0.5px_var(--line)]"
              style={{ aspectRatio: String(ratio), width: `min(100%, calc(min(560px, 68vh) * ${ratio}))` }}
            >
              <Tile
                m={m}
                index={0}
                thumb={local?.cover ?? undefined}
                playable={local?.file?.path}
                active={active && !viewing}
                progress={progress}
                watching={watching}
                result={result}
                busy={busy}
                onSave={() => void onSave()}
                onCopy={() => void onCopy()}
                onOpen={(t) => {
                  startAt.current = t;
                  setViewing(true);
                }}
              />
            </div>
          </Block>
          <Block kind="author">
            <AuthorRow
              avatar={src(local?.avatar)}
              name={video.channel}
              badge={video.verified && <BadgeCheck size={14} className="shrink-0 text-text-3" aria-label="已认证频道" />}
              sub={pubDate(video.pubdate)}
            />
          </Block>
          <Block kind="text">
            <p className={T.body}>{video.title}</p>
          </Block>
          <Block kind="stats">
            <StatRow items={stats} />
          </Block>
          {(lead || video.tags.length > 0) && (
            <Block kind="tags">
              <TagRow>
                {lead && <TagChip strong>{lead}</TagChip>}
                {video.tags.map((t) => (
                  <TagChip key={t} hash>
                    {t}
                  </TagChip>
                ))}
              </TagRow>
            </Block>
          )}
        </CardStack>
      </div>

      <AnimatePresence>
        {viewing && active && (
          <Lightbox
            post={asPost}
            local={asLocal}
            index={0}
            onIndex={() => {}}
            onClose={() => setViewing(false)}
            startAt={startAt.current}
            onAction={async (kind) => !!(await (kind === "copy" ? onCopy() : onSave()))}
          />
        )}
      </AnimatePresence>
    </article>
  );
}
