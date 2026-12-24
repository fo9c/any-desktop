// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-11-16 指定（抖音卡片：还原抖音播放页结构，但画面上不叠任何东西）
// 竖屏（视频 / 图文）：画面 + 右侧一列互动（头像、点赞、评论、收藏、分享、音乐唱片）；文字全部放在画面下方。
// 横屏：画面占满宽度，下方一行「作者 · 时间」+ 右侧横排互动，再往下是正文。
// 图文：画面固定 9:16（和抖音手机端一致），每张图在框里完整显示、背后垫一层模糊；每 3 秒自动轮播（交叉淡化），
// 点过缩略图或画面就停，离开采集页再回来、或换一条作品才重新开始；下面一排缩略图切换。
import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Forward, Heart, MessageCircle, Star } from "lucide-react";
import { TagChip } from "../collector/Chip";
import { AuthorRow, Block, CardStack, StatRow, T, TagRow } from "../collector/CardStack";
import { Ambient, Tile, useSpaceToOpen } from "../x-collector/PostCard";
import Lightbox from "../x-collector/Lightbox";
import { compactCount, type Local as XLocal, type MediaItem, type Post, type Progress, type TileResult } from "../x-collector/types";
import { publishTime, type Local, type Work } from "./types";

const AUTO_MAX = 200 * 1024 * 1024;
const src = (p?: string | null) => (p ? (/^https?:/.test(p) ? p : convertFileSrc(p, "xcache")) : undefined);

/** 抖音播放页的四个互动图标（实心） */
const ICONS = {
  heart: "M12 20.5s-7.5-4.6-9.3-9.2C1.4 8 3.4 4.5 6.9 4.5c2 0 3.6 1.1 5.1 3 1.5-1.9 3.1-3 5.1-3 3.5 0 5.5 3.5 4.2 6.8-1.8 4.6-9.3 9.2-9.3 9.2z",
  comment: "M12 3.5c5 0 9 3.4 9 7.7s-4 7.7-9 7.7c-1 0-2-.1-2.9-.4L4.5 20.5l1.2-3.9C4 15.2 3 13.3 3 11.2 3 6.9 7 3.5 12 3.5z",
  collect: "M12 2.8l2.8 5.8 6.3.9-4.6 4.4 1.1 6.3L12 17.2l-5.6 3 1.1-6.3-4.6-4.4 6.3-.9z",
  share: "M13.5 4.5l8 7-8 7v-4.1C7.8 14.4 4.7 16 2.5 19.5 3.2 13.6 6.4 9.5 13.5 8.6z",
} as const;

function Act({ icon, n, label, row }: { icon: keyof typeof ICONS; n: number; label: string; row?: boolean }) {
  // 只用于竖屏右侧互动栏（还原抖音的实心大图标）；横排数据行见 WorkCard 里的线条图标
  return (
    <span title={label} className={`flex items-center tabular-nums text-text-2 ${row ? "gap-[5px] text-[15px] leading-[20px]" : "flex-col gap-[3px] text-[12px] leading-[16px]"}`}>
      <svg width={row ? 13 : 28} height={row ? 13 : 28} viewBox="0 0 24 24" fill="currentColor" className="opacity-80">
        <path d={ICONS[icon]} />
      </svg>
      {compactCount(n)}
    </span>
  );
}

function Avatar({ local, work, size }: { local: Local | null; work: Work; size: number }) {
  const s = local?.avatar ?? work.author.avatar;
  return (
    <div className="shrink-0 overflow-hidden rounded-full bg-fill-search shadow-[0_0_0_0.5px_var(--line)]" style={{ width: size, height: size }}>
      {s && <img src={src(s)} alt="" draggable={false} className="sdr h-full w-full object-cover" />}
    </div>
  );
}

/** 背景音乐：打开大图时自动播放，0.6 秒淡入，循环 */
function Bgm({ src: s }: { src?: string }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    a.volume = 0;
    void a.play().catch(() => {});
    const t0 = Date.now();
    const timer = setInterval(() => {
      a.volume = Math.min(1, (Date.now() - t0) / 600);
      if (a.volume >= 1) clearInterval(timer);
    }, 30);
    return () => {
      clearInterval(timer);
      a.pause();
    };
  }, [s]);
  return s ? <audio ref={ref} src={s} loop preload="auto" /> : null;
}

export interface WorkCardProps {
  work: Work;
  local: Local | null;
  active: boolean;
  progress: Record<number, Progress>;
  watching: Set<number>;
  results: Record<number, TileResult>;
  busy: boolean;
  onSave: (indices: number[]) => Promise<boolean> | void;
  onCopy: (indices: number[]) => Promise<boolean> | void;
}

export default function WorkCard({ work, local, active, progress, watching, results, busy, onSave, onCopy }: WorkCardProps) {
  const reduced = !!useReducedMotion();
  const [cur, setCur] = useState(0);
  const [viewing, setViewing] = useState(false);
  // 图文自动轮播：用户点过就停；离开页面再回来、换作品时恢复
  const [auto, setAuto] = useState(true);
  const startAt = useRef(0);
  useEffect(() => {
    setCur(0);
    setViewing(false);
    setAuto(true);
  }, [work.id]);
  useEffect(() => {
    if (!active) setAuto(true);
  }, [active]);
  useSpaceToOpen(active && !viewing, () => {
    startAt.current = 0;
    setViewing(true);
  });

  const isVideo = work.kind === "video";
  const v = work.video;
  // 媒体项：视频一项；图文每张一项
  const media: MediaItem[] = isVideo && v
    ? [
        {
          kind: "video",
          width: v.width,
          height: v.height,
          exact: true,
          orig_w: v.width,
          orig_h: v.height,
          url: work.url,
          thumb: v.cover,
          ext: "mp4",
          bitrate: v.stream.kbps * 1000,
          duration_ms: v.duration_ms,
          alt: work.desc,
        },
      ]
    : work.images.map((im) => ({
        kind: im.gif ? ("gif" as const) : ("photo" as const),
        width: im.width,
        height: im.height,
        exact: true,
        orig_w: im.width,
        orig_h: im.height,
        url: im.url,
        thumb: im.url,
        ext: im.gif ? "gif" : "jpg",
        bitrate: null,
        duration_ms: null,
        alt: work.desc,
      }));
  // 还没下到本地时先用抖音的地址显示；超过 200MB 的视频不自动下载，直接在线播放
  const thumbs = media.map((_, i) => local?.thumbs[i] ?? (isVideo ? v?.cover : work.images[i]?.url) ?? null);
  const playable = isVideo && v ? (local?.files[0]?.path ?? (v.stream.bytes > AUTO_MAX ? v.stream.urls[0] : undefined)) : undefined;
  const asPost = { id: work.id, media } as unknown as Post;
  const asLocal: XLocal = {
    avatar: local?.avatar ?? null,
    thumbs,
    files: media.map((_, i) => local?.files[i] ?? null),
    previews: media.map((_, i) => (i === 0 && playable) || null),
    palette: local?.palette ?? [],
  };

  // 画面比例：视频按视频本身；图文固定 9:16
  const first = media[0];
  const ratio = isVideo && first ? first.orig_w / Math.max(first.orig_h, 1) || 9 / 16 : 9 / 16;
  const portrait = ratio <= 1;
  const many = !isVideo && media.length > 1;
  useEffect(() => {
    if (!many || !auto || !active || viewing) return;
    const t = setInterval(() => setCur((c) => (c + 1) % media.length), 3000);
    return () => clearInterval(t);
  }, [many, auto, active, viewing, media.length, work.id]);
  const pick = (i: number) => {
    setAuto(false);
    setCur(i);
  };
  const m = media[cur] ?? first;
  const r = m.orig_w / Math.max(m.orig_h, 1) || ratio;
  // 当前这张在框里完整显示（不裁切）：比框宽就占满宽，比框窄就占满高
  const fit = r >= ratio ? { width: "100%", height: `${(ratio / r) * 100}%` } : { height: "100%", width: `${(r / ratio) * 100}%` };

  const open = (t: number) => {
    setAuto(false);
    startAt.current = t;
    setViewing(true);
  };

  const stage = (
    <div
      className="relative shrink-0 rounded-[16px] bg-black shadow-[0_0_0_0.5px_var(--line),0_12px_40px_-14px_rgba(0,0,0,0.35)]"
      style={{
        aspectRatio: String(ratio),
        width: portrait ? `min(calc(100% - 76px), calc(min(600px, 70vh) * ${ratio}))` : `min(100%, calc(min(560px, 68vh) * ${ratio}))`,
      }}
    >
      {/* 圆角裁切用 clip-path 单独一层：WebKit 里 overflow:hidden + 圆角裁不住正在做透明度动画、带模糊滤镜的子层（它们被提成独立合成层），
          轮播交叉淡化期间会露出直角，动画结束才变回圆角。阴影留在外层，不被裁掉 */}
      <div className="absolute inset-0 overflow-hidden rounded-[16px]" style={{ clipPath: "inset(0 round 16px)", WebkitClipPath: "inset(0 round 16px)" }}>
      <AnimatePresence initial={false}>
        <motion.div
          key={`${work.id}-${cur}`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduced ? 0 : 0.45, ease: [0.2, 0, 0, 1] }}
          className="absolute inset-0"
        >
      {!isVideo && thumbs[cur] && (
        <img src={src(thumbs[cur])} alt="" aria-hidden draggable={false} className="absolute inset-[-24px] h-[calc(100%+48px)] w-[calc(100%+48px)] object-cover blur-[24px] brightness-[0.7]" />
      )}
      <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2" style={fit}>
        <Tile
          key={`${work.id}-${cur}`}
          m={m}
          index={cur}
          thumb={thumbs[cur] ?? undefined}
          playable={isVideo ? playable : undefined}
          active={active && !viewing}
          progress={progress[cur]}
          watching={watching.has(cur)}
          result={results[cur]}
          busy={busy}
          onSave={() => void onSave([cur])}
          onCopy={() => void onCopy([cur])}
          onOpen={open}
        />
      </div>
        </motion.div>
      </AnimatePresence>
      </div>
    </div>
  );

  const disc = (
    <div
      className="dy-disc flex h-[44px] w-[44px] items-center justify-center rounded-full"
      style={{ animationPlayState: active && !reduced ? "running" : "paused" }}
      title={work.music ? `${work.music.title} - ${work.music.author}` : undefined}>
      <div className="h-[24px] w-[24px] overflow-hidden rounded-full">
        {(work.music?.cover || local?.avatar) && <img src={src(work.music?.cover || local?.avatar)} alt="" draggable={false} className="sdr h-full w-full object-cover" />}
      </div>
    </div>
  );

  // 图文缩略图条：属于画面这一块（贴在画面下方 12）
  const thumbsRow = many && (
    <div className="mt-[12px] flex flex-wrap items-center gap-[6px]">
      {media.map((_, i) => (
        <button
          key={i}
          type="button"
          onClick={() => pick(i)}
          aria-label={`第 ${i + 1} 张`}
          className={`h-[44px] w-[44px] overflow-hidden rounded-[8px] bg-fill-search transition-[opacity,box-shadow] duration-fast ease-standard ${
            i === cur ? "opacity-100 shadow-[0_0_0_2px_var(--text)]" : "opacity-55 shadow-[0_0_0_0.5px_var(--line)] hover:opacity-85"
          }`}
        >
          {thumbs[i] && <img src={src(thumbs[i])} alt="" draggable={false} className="h-full w-full object-cover" />}
        </button>
      ))}
      <span className="ml-[6px] text-body tabular-nums text-text-3">
        {cur + 1} / {media.length}
      </span>
    </div>
  );

  const s = work.stats;

  // 共用排版（collector/CardStack），间距、字号不在这里手写：
  //   竖屏视频、图文、横屏统一（用户 2026-11-17 定，和 B 站一样）：画面 → 作者行（头像、名字 / 时间）→ 正文 → 数据行 → 标签栏（合集、分类）
  //   竖屏的右侧互动栏是还原抖音的装饰，保留；下面照样有一行数据
  return (
    <article className="relative w-full">
      {local && <Ambient palette={local.palette} />}
      <div className="relative">
        <CardStack>
          <Block kind="media">
            {portrait ? (
              <div className="flex items-end gap-[16px]">
                {stage}
                <div className="flex w-[56px] shrink-0 flex-col items-center gap-[18px] pb-[4px]">
                  <Avatar local={local} work={work} size={44} />
                  <Act icon="heart" n={s.digg} label="点赞" />
                  <Act icon="comment" n={s.comment} label="评论" />
                  <Act icon="collect" n={s.collect} label="收藏" />
                  <Act icon="share" n={s.share} label="分享" />
                  {disc}
                </div>
              </div>
            ) : (
              stage
            )}
            {thumbsRow}
          </Block>
          <Block kind="author">
            <AuthorRow avatar={src(local?.avatar ?? work.author.avatar)} name={`@${work.author.name}`} sub={publishTime(work.create_time)} />
          </Block>
          {work.desc && (
            <Block kind="text">
              <p className={T.body}>{work.desc}</p>
            </Block>
          )}
          <Block kind="stats">
            <StatRow
              items={[
                { icon: Heart, n: s.digg, label: "点赞" },
                { icon: MessageCircle, n: s.comment, label: "评论" },
                { icon: Star, n: s.collect, label: "收藏" },
                { icon: Forward, n: s.share, label: "分享" },
              ]}
            />
          </Block>
          {/* 标签栏：合集（字色加深，和 B 站的原创 / 转载同一种）→ 三级分类 */}
          {(work.mix || work.category.length > 0) && (
            <Block kind="tags">
              <TagRow>
                {work.mix && <TagChip strong>合集 · {work.mix}</TagChip>}
                {work.category.length > 0 && (
                  <TagChip>
                    {work.category.map((c, i) => (
                      <span key={c}>
                        {i > 0 && <span className="mx-[4px] text-text-3">›</span>}
                        {c}
                      </span>
                    ))}
                  </TagChip>
                )}
              </TagRow>
            </Block>
          )}
        </CardStack>
      </div>

      {/* 图文打开大图时循环播放背景音乐（和抖音一样），关掉大图就停；视频本身有声音，不放 */}
      {viewing && active && !isVideo && work.music && <Bgm src={src(local?.music?.path ?? work.music.url)} />}
      <AnimatePresence>
        {viewing && active && (
          <Lightbox
            post={asPost}
            local={asLocal}
            index={cur}
            onIndex={setCur}
            onClose={() => setViewing(false)}
            startAt={startAt.current}
            onAction={async (kind, i) => !!(await (kind === "copy" ? onCopy([i]) : onSave([i])))}
          />
        )}
      </AnimatePresence>
    </article>
  );
}
