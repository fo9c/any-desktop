// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-11-16 指定（B 站视频卡片：信息丰富版取舍后）
// 版式和抖音横屏一致：视频（主体，自动播放、可放大）→ UP 主行（头像、名字 / 时间）→ 标题 → 数据行 → 标签栏（原创 / 转载打头）。
// 排版用共用组件 collector/CardStack，间距、字号不在这里手写。
import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { AnimatePresence } from "motion/react";
import { MessageCircle, Star, ThumbsUp, TvMinimalPlay } from "lucide-react";
import { Ambient, Tile, useSpaceToOpen } from "../x-collector/PostCard";
import Lightbox from "../x-collector/Lightbox";
import { type Local as XLocal, type MediaItem, type Post, type Progress, type TileResult } from "../x-collector/types";
import { pubDate, type Local, type Video } from "./types";
import { TagChip } from "../collector/Chip";
import { AuthorRow, Block, CardStack, StatRow, T, TagRow, type Stat } from "../collector/CardStack";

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
  // 套用 X 采集的媒体格子：同一套自动播放、悬停操作、进度显影、放大查看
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

  // 数据只留播放、评论、点赞、收藏（用户 2026-11-17 定：删弹幕、投币、分享）；旧缓存没有评论数就不显示
  const stats: Stat[] = [
    { icon: TvMinimalPlay, n: video.stat.view, label: "播放" },
    ...(video.stat.reply != null ? [{ icon: MessageCircle, n: video.stat.reply, label: "评论" }] : []),
    { icon: ThumbsUp, n: video.stat.like, label: "点赞" },
    { icon: Star, n: video.stat.favorite, label: "收藏" },
  ];

  // 版式和抖音横屏一致：画面在前 → 作者行（头像、名字 / 时间）→ 标题 → 数据行 → 标签栏
  return (
    <article className="relative w-full">
      {local && <Ambient palette={local.palette} />}
      <div className="relative">
        {/* 共用排版（collector/CardStack）：视频 → 作者 → 标题 → 分 P → 数据 → 标签，间距由组件统一给 */}
        <CardStack>
          <Block kind="media">
            {/* 视频是主体：按原比例等比缩放，和 X 单张媒体同一规则 */}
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
              name={video.up}
              badge={
                video.up_level > 0 && (
                  <span className="shrink-0 rounded-[3px] bg-[#ff9f0a] px-[4px] text-[10px] font-bold leading-[14px] text-white">LV{video.up_level}</span>
                )
              }
              sub={pubDate(video.pubdate)}
            />
          </Block>
          <Block kind="text">
            <p className={T.body}>{video.title}</p>
          </Block>
          {video.part && (
            <Block kind="meta">
              <div className={T.meta}>
                P{video.page} · {video.part}
              </div>
            </Block>
          )}
          <Block kind="stats">
            <StatRow items={stats} />
          </Block>
          {/* 标签栏：第一个是原创 / 转载（字色加深、不带 #），后面是话题标签 */}
          <Block kind="tags">
            <TagRow>
              <TagChip strong>{video.copyright === 2 ? "转载" : "原创"}</TagChip>
              {video.tags.map((t) => (
                <TagChip key={t} hash>
                  {t}
                </TagChip>
              ))}
            </TagRow>
          </Block>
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
