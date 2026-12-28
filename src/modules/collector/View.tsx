// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-11-16 指定（X 采集和 B 站采集合并成一个「采集」）
// 一套骨架：链接框 → 平台各自的卡片 → 文件行；右侧保存 / 复制 + 最近列表。粘贴什么链接就自动识别是 X、B 站还是抖音。
// 各平台的缓存、最近记录仍各自存放（cache/x-collector、cache/bili-collector、cache/douyin-collector），这里按时间合在一起显示。
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { Menu } from "@tauri-apps/api/menu";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowDownToLine, Check, Copy, FolderOpen, Link2, Loader2, Plus, Scissors, Sparkles } from "lucide-react";
import { PageLayout } from "../../ui";
import { BiliMark, DouyinMark, XMark, YouTubeMark } from "../../ui/BrandMarks";
import { navigateTo } from "../../lib/navigate";
import { setPendingImage, setPendingVideo } from "../../lib/pendingVideo";
import { useOnPageActivate, usePageActive } from "../../lib/pageActive";
import { useScrollContainer } from "../../lib/scrollContainer";
import type { ModuleDef } from "../../core/types";
import PostCard from "../x-collector/PostCard";
import { FileList, RailButton, collectedAt, useNarrow, useWindowVisible } from "../x-collector/View";
import {
  fraction,
  type HistoryEntry as XHistory,
  type Local as XLocal,
  type Post,
  type Progress,
  type SavedFile as XSaved,
  type TileResult,
} from "../x-collector/types";
import VideoCard from "../bili-collector/VideoCard";
import { isCollectable, keyOf, platformOf, type Platform } from "./links";
import { onPendingLink, takePendingLink } from "../../lib/pendingLink";
import { FileRow } from "../bili-collector/View";
import { type HistoryEntry as BHistory, type Local as BLocal, type SavedFile as BSaved, type Stream as BStream, type Video } from "../bili-collector/types";
import WorkCard from "../douyin-collector/WorkCard";
import { FileRows } from "../douyin-collector/FileRows";
import { itemCount, type HistoryEntry as DHistory, type Local as DLocal, type SavedFile as DSaved, type Work } from "../douyin-collector/types";
import YtCard from "../youtube-collector/VideoCard";
import { FileRows as YtFileRows } from "../youtube-collector/FileRows";
import type { HistoryEntry as YHistory, Local as YLocal, SavedFile as YSaved, Stream as YStream, Video as YVideo } from "../youtube-collector/types";

type Status = "idle" | "resolving" | "ready" | "error";

type Item =
  | { platform: "x"; post: Post; local: XLocal | null }
  | { platform: "bili"; video: Video; local: BLocal | null }
  | { platform: "douyin"; work: Work; local: DLocal | null }
  | { platform: "youtube"; video: YVideo; local: YLocal | null };

type Recent = { platform: Platform; ts: number; id: string; url: string; label: string };

/** 平台标识：矢量小图标（X / 哔哩哔哩 / 抖音），和列表文字同色系 */
function PlatformMark({ p }: { p: Platform }) {
  return (
    <span className="flex h-[16px] w-[16px] shrink-0 items-center justify-center text-text-2">
      {p === "x" ? <XMark size={13} /> : p === "bili" ? <BiliMark size={15} /> : p === "douyin" ? <DouyinMark size={14} /> : <YouTubeMark size={15} />}
    </span>
  );
}

export default function CollectorView({ module }: { module: ModuleDef }) {
  const pageActive = usePageActive();
  const windowVisible = useWindowVisible();
  const active = pageActive && windowVisible;
  const reduced = !!useReducedMotion();
  const [link, setLink] = useState("");
  const [item, setItem] = useState<Item | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<null | { kind: "save" | "copy"; indices: number[] }>(null);
  const [progress, setProgress] = useState<Record<number, Progress>>({});
  const [results, setResults] = useState<Record<number, TileResult>>({});
  const [lastSaved, setLastSaved] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // 「已保存 / 已复制」只亮 2.5 秒，之后按钮回到原样，可以接着保存或复制别的（用户 2026-11-16 要求）
  useEffect(() => {
    if (!lastSaved) return;
    const t = setTimeout(() => setLastSaved(null), 2500);
    return () => clearTimeout(t);
  }, [lastSaved]);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(t);
  }, [copied]);
  const [actionErr, setActionErr] = useState("");
  // 第一次用 YouTube：下载解析组件的进度（百分比），下完是 null
  const [setup, setSetup] = useState<number | null>(null);
  const [recent, setRecent] = useState<Recent[]>([]);
  // 右键菜单开着的那一行保持高亮
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // 刚删掉的：剪贴板里还留着它的链接时，不要又自动采回来
  const forgotten = useRef(new Set<string>());
  const lastClip = useRef("");
  const rootRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(rootRef);
  const currentKey = useRef<string | null>(null);
  // YouTube、B 站当前显示的画质：后台的 1080p 和用户点的 4K 可能同时在下，只认显示的这一档
  const shownQuality = useRef(0);
  // 切换作品时：旧卡片淡出、新卡片淡入之间页面会短暂只剩链接框，高度骤降会把滚动位置顶回去、右侧吸顶栏跟着跳。
  // 所以切换期间锁住卡片区高度；如果已经往下滚了，先平滑回到顶部（新作品从头看）。
  const scroller = useScrollContainer();
  const cardRef = useRef<HTMLDivElement>(null);
  const [lockH, setLockH] = useState(0);
  const seq = useRef(0);

  const loadHistory = useCallback(async () => {
    const [xs, bs, ds, ys] = await Promise.all([
      invoke<XHistory[]>("collector_history").catch(() => [] as XHistory[]),
      invoke<BHistory[]>("bili_history").catch(() => [] as BHistory[]),
      invoke<DHistory[]>("douyin_history").catch(() => [] as DHistory[]),
      invoke<YHistory[]>("youtube_history").catch(() => [] as YHistory[]),
    ]);
    setRecent(
      [
        ...xs.map((h) => ({
          platform: "x" as const,
          ts: h.ts,
          id: `x:${h.id}`,
          url: h.url,
          label: h.author.startsWith("@") ? h.author : `@${h.author}`,
        })),
        ...bs.map((h) => ({ platform: "bili" as const, ts: h.ts, id: `bili:${h.id}`, url: h.url, label: h.title })),
        ...ds.map((h) => ({ platform: "douyin" as const, ts: h.ts, id: `douyin:${h.id}`, url: h.url, label: h.title })),
        ...ys.map((h) => ({ platform: "youtube" as const, ts: h.ts, id: `youtube:${h.id}`, url: h.url, label: h.title })),
      ].sort((a, b) => b.ts - a.ts),
    );
  }, []);

  const resolve = useCallback(
    async (text: string) => {
      const p = platformOf(text);
      const key = keyOf(text);
      if (key && key === currentKey.current) return;
      if (!p) {
        setStatus("error");
        setError("没有识别出支持的作品链接");
        return;
      }
      if (key) forgotten.current.delete(key);
      const my = ++seq.current;
      setStatus("resolving");
      setError("");
      setActionErr("");
      try {
        let next: Item;
        let done: Record<number, Progress> = {};
        if (p === "x") {
          const [post, local] = await invoke<[Post, XLocal]>("collector_resolve", { link: text });
          next = { platform: "x", post, local };
          currentKey.current = `x:${post.id}`;
          done = Object.fromEntries(
            local.files.flatMap((f, i) => (f ? [[i, { post_id: post.id, index: i, stage: "done", received: f.bytes, total: f.bytes } as Progress]] : [])),
          );
        } else if (p === "bili") {
          const [video, local] = await invoke<[Video, BLocal]>("bili_resolve", { link: text });
          next = { platform: "bili", video, local };
          currentKey.current = `bili:${video.id}`;
          shownQuality.current = video.stream.quality;
          if (local.file) done = { 0: { post_id: video.id, index: 0, stage: "done", received: local.file.bytes, total: local.file.bytes } };
        } else if (p === "youtube") {
          const [video, local] = await invoke<[YVideo, YLocal]>("youtube_resolve", { link: text });
          next = { platform: "youtube", video, local };
          currentKey.current = `youtube:${video.id}`;
          shownQuality.current = video.stream.quality;
          if (local.file) done = { 0: { post_id: video.id, index: 0, stage: "done", received: local.file.bytes, total: local.file.bytes } };
        } else {
          const [work, local] = await invoke<[Work, DLocal]>("douyin_resolve", { link: text });
          next = { platform: "douyin", work, local };
          currentKey.current = `douyin:${work.id}`;
          done = Object.fromEntries(
            local.files.flatMap((f, i) => (f ? [[i, { post_id: work.id, index: i, stage: "done", received: f.bytes, total: f.bytes } as Progress]] : [])),
          );
        }
        if (my !== seq.current) return;
        setLockH(cardRef.current?.offsetHeight ?? 0);
        if (scroller && scroller.scrollTop > 0) scroller.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
        setItem(next);
        setProgress(done);
        setResults({});
        setLastSaved(null);
        setCopied(false);
        setStatus("ready");
        setLink(next.platform === "x" ? next.post.url : next.platform === "douyin" ? next.work.url : next.video.url);
        loadHistory();
      } catch (e) {
        if (my !== seq.current) return;
        setStatus("error");
        setError(String(e));
      }
    },
    [loadHistory, scroller, reduced],
  );

  const take = useCallback(
    (t: string) => {
      lastClip.current = t;
      setLink(t);
      resolve(t);
    },
    [resolve],
  );

  /** 剪贴板里有新的 X 帖子、B 站视频或抖音作品链接时自动解析 */
  const checkClipboard = useCallback(async () => {
    let t = "";
    try {
      t = ((await readText()) ?? "").trim();
    } catch {
      return;
    }
    if (!isCollectable(t) || t === lastClip.current) return;
    lastClip.current = t;
    const key = keyOf(t);
    if (key === currentKey.current || (key && forgotten.current.has(key))) return;
    take(t);
  }, [take]);

  async function pasteFromClipboard() {
    let t = "";
    try {
      t = ((await readText()) ?? "").trim();
    } catch {
      /* 读不到剪贴板 */
    }
    if (platformOf(t)) {
      lastClip.current = t;
      currentKey.current = null;
      take(t);
    } else {
      setStatus("error");
      setError("剪贴板里没有支持的作品链接");
    }
  }

  // 两个平台的进度和本地文件事件；只认当前这一条
  useEffect(() => {
    loadHistory();
    checkClipboard();
    const subs = [
      listen<Progress>("collector-progress", (e) => {
        if (`x:${e.payload.post_id}` === currentKey.current) setProgress((p) => ({ ...p, [e.payload.index]: e.payload }));
      }),
      listen<{ post_id: string; local: XLocal }>("collector-local", (e) => {
        if (`x:${e.payload.post_id}` === currentKey.current) setItem((it) => (it?.platform === "x" ? { ...it, local: e.payload.local } : it));
      }),
      listen<Progress & { quality: number }>("bili-progress", (e) => {
        if (`bili:${e.payload.post_id}` === currentKey.current && e.payload.quality === shownQuality.current) setProgress({ 0: e.payload });
      }),
      listen<{ id: string; quality: number; local: BLocal }>("bili-local", (e) => {
        if (`bili:${e.payload.id}` === currentKey.current && e.payload.quality === shownQuality.current) setItem((it) => (it?.platform === "bili" ? { ...it, local: e.payload.local } : it));
      }),
      listen<Progress & { quality: number }>("youtube-progress", (e) => {
        if (`youtube:${e.payload.post_id}` === currentKey.current && e.payload.quality === shownQuality.current) setProgress({ 0: e.payload });
      }),
      listen<{ id: string; quality: number; local: YLocal }>("youtube-local", (e) => {
        if (`youtube:${e.payload.id}` === currentKey.current && e.payload.quality === shownQuality.current) setItem((it) => (it?.platform === "youtube" ? { ...it, local: e.payload.local } : it));
      }),
      listen<{ received: number; total: number }>("youtube-setup", (e) => {
        setSetup(e.payload.received >= e.payload.total ? null : Math.round((e.payload.received / e.payload.total) * 100));
      }),
      listen<Progress>("douyin-progress", (e) => {
        if (`douyin:${e.payload.post_id}` === currentKey.current) setProgress((p) => ({ ...p, [e.payload.index]: e.payload }));
      }),
      listen<{ id: string; local: DLocal }>("douyin-local", (e) => {
        if (`douyin:${e.payload.id}` === currentKey.current) setItem((it) => (it?.platform === "douyin" ? { ...it, local: e.payload.local } : it));
      }),
    ];
    return () => subs.forEach((s) => s.then((f) => f()));
  }, [checkClipboard, loadHistory]);
  useOnPageActivate(checkClipboard);

  // 菜单栏小窗口点了「粘贴作品链接」：取走主窗口暂存的链接直接解析
  useEffect(() => {
    const consume = () => {
      const t = takePendingLink();
      if (t) take(t);
    };
    consume();
    return onPendingLink(consume);
  }, [take]);

  async function run(kind: "save" | "copy", indices: number[]): Promise<boolean> {
    if (!item || busy) return false;
    setBusy({ kind, indices });
    setActionErr("");
    if (kind === "copy") setCopied(false);
    else setLastSaved(null);
    try {
      if (item.platform === "x") {
        const post = item.post;
        if (kind === "save") {
          const files = await invoke<XSaved[]>("collector_save", { post, indices });
          const targets = indices.length ? indices : post.media.map((_, i) => i);
          setResults((r) => {
            const n = { ...r };
            targets.forEach((i, k) => files[k] && (n[i] = { kind: "saved", file: files[k] }));
            return n;
          });
          setLastSaved(files[0]?.path ?? null);
        } else {
          await invoke("collector_copy", { post, indices });
          setCopied(true);
        }
      } else if (item.platform === "douyin") {
        const work = item.work;
        if (kind === "save") {
          const files = await invoke<DSaved[]>("douyin_save", { work, indices });
          const targets = indices.length ? indices : [...Array(itemCount(work)).keys()];
          setResults((r) => {
            const n = { ...r };
            targets.forEach((i, k) => files[k] && (n[i] = { kind: "saved", file: files[k] }));
            return n;
          });
          setLastSaved(files[0]?.path ?? null);
        } else {
          await invoke("douyin_copy", { work, indices });
          setCopied(true);
        }
      } else if (item.platform === "youtube") {
        if (kind === "save") {
          const f = await invoke<YSaved>("youtube_save", { video: item.video });
          setResults({ 0: { kind: "saved", file: f } });
          setLastSaved(f.path);
        } else {
          await invoke("youtube_copy", { video: item.video });
          setCopied(true);
        }
      } else if (kind === "save") {
        const f = await invoke<BSaved>("bili_save", { video: item.video });
        setResults({ 0: { kind: "saved", file: f } });
        setLastSaved(f.path);
      } else {
        await invoke("bili_copy", { video: item.video });
        setCopied(true);
      }
      return true;
    } catch (e) {
      setActionErr(String(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  /** YouTube、B 站点了别的画质：换成这一档，下载并保存；失败就回到默认画质 */
  async function pickQuality(stream: YStream | BStream) {
    if ((item?.platform !== "youtube" && item?.platform !== "bili") || busy) return;
    const key = currentKey.current;
    const platform = item.platform;
    const video = { ...item.video, stream, width: stream.width, height: stream.height };
    shownQuality.current = stream.quality;
    setItem({ ...item, video, local: item.local && { ...item.local, file: null } } as Item);
    setProgress({});
    setResults({});
    setCopied(false);
    setLastSaved(null);
    setActionErr("");
    setBusy({ kind: "save", indices: [] });
    try {
      const f = await invoke<YSaved | BSaved>(`${platform}_save`, { video });
      if (currentKey.current !== key) return;
      setResults({ 0: { kind: "saved", file: f } });
      setLastSaved(f.path);
    } catch (e) {
      if (currentKey.current !== key) return;
      setActionErr(String(e));
      const back = await invoke<[YVideo | Video, YLocal | BLocal]>(`${platform}_resolve`, { link: video.url }).catch(() => null);
      if (!back || currentKey.current !== key) return;
      const [v, local] = back;
      shownQuality.current = v.stream.quality;
      setItem({ platform, video: v, local } as Item);
      setProgress(local.file ? { 0: { post_id: v.id, index: 0, stage: "done", received: local.file.bytes, total: local.file.bytes } } : {});
    } finally {
      setBusy(null);
    }
  }

  function clear() {
    seq.current++;
    currentKey.current = null;
    setLink("");
    setItem(null);
    setStatus("idle");
  }

  async function forget(h: Recent) {
    setActionErr("");
    try {
      await invoke("collector_forget", { platform: h.platform, id: h.id.slice(h.platform.length + 1) });
      forgotten.current.add(h.id);
      if (currentKey.current === h.id) clear();
    } catch (e) {
      setActionErr(String(e));
    }
    loadHistory();
  }

  /** 最近列表的右键菜单：用系统原生菜单，固定在点下的位置（不传坐标会跟着弹出瞬间的鼠标跑） */
  async function openMenu(h: Recent, at: LogicalPosition) {
    setMenuFor(h.id);
    try {
      const menu = await Menu.new({
        items: [
          { id: "recent-open", text: "打开原链接", action: () => void invoke("ask_open_url", { url: h.url }).catch((e) => setActionErr(String(e))) },
          { item: "Separator" },
          // 正在下载的这一条等下完再删
          { id: "recent-forget", text: "删除", enabled: !(busy && currentKey.current === h.id), action: () => void forget(h) },
        ],
      });
      await menu.popup(at);
      await menu.close();
    } finally {
      setMenuFor(null);
    }
  }

  const count = item?.platform === "x" ? item.post.media.length : item?.platform === "douyin" ? itemCount(item.work) : item ? 1 : 0;
  const watching = new Set<number>(busy ? (busy.indices.length ? busy.indices : [...Array(count).keys()]) : []);
  const watched = [...watching];
  const overall = watched.length ? watched.reduce((a, i) => a + fraction(progress[i]), 0) / watched.length : 0;
  const converting = watched.some((i) => progress[i]?.stage === "convert");
  const waitLabel = converting ? (item?.platform === "bili" || item?.platform === "youtube" ? "正在合成音视频" : "正在转成 GIF") : `准备中 ${Math.round(overall * 100)}%`;
  const saveLabel = busy?.kind === "save" ? waitLabel : lastSaved ? "在访达中显示" : count > 1 ? "全部保存到下载" : "保存到下载";
  const copyLabel = busy?.kind === "copy" ? waitLabel : copied ? "已复制" : count > 1 ? `复制全部 ${count} 项` : "复制到剪贴板";

  // 当前采集内容是否可直接交给「媒体工具」（视频 → 自动进视频剪辑；图片 → 自动进图片处理）
  const mediaTarget: { kind: "video" | "image"; path: string | null; title: string; index: number | null } | null = (() => {
    if (!item) return null;
    if (item.platform === "bili") return { kind: "video", path: item.local?.file?.path ?? lastSaved, title: item.video.title, index: null };
    if (item.platform === "youtube") return { kind: "video", path: item.local?.file?.path ?? lastSaved, title: item.video.title, index: null };
    if (item.platform === "douyin") {
      if (item.work.kind === "video") {
        return { kind: "video", path: item.local?.files?.[0]?.path ?? lastSaved, title: item.work.desc || item.work.id, index: 0 };
      }
      if (item.work.images.length > 0) {
        return { kind: "image", path: item.local?.files?.[0]?.path ?? lastSaved, title: item.work.desc || item.work.id, index: 0 };
      }
    }
    if (item.platform === "x") {
      const vIdx = item.post.media.findIndex((m) => m.kind === "video" || m.kind === "gif");
      if (vIdx >= 0) {
        return { kind: "video", path: item.local?.files?.[vIdx]?.path ?? lastSaved, title: item.post.author || item.post.id, index: vIdx };
      }
      const pIdx = item.post.media.findIndex((m) => m.kind === "photo");
      if (pIdx >= 0) {
        return { kind: "image", path: item.local?.files?.[pIdx]?.path ?? lastSaved, title: item.post.author || item.post.id, index: pIdx };
      }
    }
    return null;
  })();

  const [trimming, setTrimming] = useState(false);

  async function sendToMediaTool() {
    if (!mediaTarget || !item || busy || trimming) return;
    setActionErr("");
    const route = (p: string) => {
      if (mediaTarget.kind === "video") setPendingVideo(p, mediaTarget.title);
      else setPendingImage(p, mediaTarget.title);
      navigateTo("image");
    };
    if (mediaTarget.path) {
      route(mediaTarget.path);
      return;
    }
    setTrimming(true);
    try {
      let path: string | null = null;
      if (item.platform === "bili") {
        const f = await invoke<BSaved>("bili_save", { video: item.video });
        path = f.path;
      } else if (item.platform === "youtube") {
        const f = await invoke<YSaved>("youtube_save", { video: item.video });
        path = f.path;
      } else if (item.platform === "douyin") {
        const files = await invoke<DSaved[]>("douyin_save", { work: item.work, indices: [0] });
        path = files[0]?.path ?? null;
      } else if (item.platform === "x" && mediaTarget.index != null) {
        const files = await invoke<XSaved[]>("collector_save", { post: item.post, indices: [mediaTarget.index] });
        path = files[0]?.path ?? null;
      }
      if (path) {
        setLastSaved(path);
        route(path);
      }
    } catch (e) {
      setActionErr(String(e));
    } finally {
      setTrimming(false);
    }
  }

  const actions = (
    <div className={narrow ? "grid grid-cols-2 gap-[8px]" : "flex flex-col gap-[8px]"}>
      <RailButton
        onClick={() => (lastSaved ? invoke("collector_reveal", { path: lastSaved }) : run("save", []))}
        disabled={!item || !!busy || trimming}
        tone={lastSaved ? "ok" : undefined}
        working={busy?.kind === "save"}
        icon={busy?.kind === "save" ? <Loader2 size={15} className="animate-spin" /> : lastSaved ? <FolderOpen size={15} /> : <ArrowDownToLine size={15} />}
      >
        {saveLabel}
      </RailButton>
      <RailButton
        onClick={() => run("copy", [])}
        disabled={!item || !!busy || trimming}
        tone={copied ? "ok" : undefined}
        working={busy?.kind === "copy"}
        icon={busy?.kind === "copy" ? <Loader2 size={15} className="animate-spin" /> : copied ? <Check size={15} /> : <Copy size={15} />}
      >
        {copyLabel}
      </RailButton>
      {mediaTarget && (
        <RailButton
          onClick={() => void sendToMediaTool()}
          disabled={!!busy || trimming}
          working={trimming}
          icon={
            trimming ? (
              <Loader2 size={15} className="animate-spin" />
            ) : mediaTarget.kind === "video" ? (
              <Scissors size={15} />
            ) : (
              <Sparkles size={15} />
            )
          }
        >
          {trimming ? "正在准备素材…" : mediaTarget.kind === "video" ? "去剪辑视频" : "去处理图片"}
        </RailButton>
      )}
      {actionErr && (
        <div className="col-span-2 whitespace-pre-line text-body" style={{ color: "var(--fail)" }}>
          {actionErr}
        </div>
      )}
    </div>
  );

  const recentList = recent.length > 0 && (
    <div>
      <div className="mb-[4px] text-caption uppercase text-text-3">最近 {recent.length} 条</div>
      <AnimatePresence initial={false}>
        {recent.map((h) => {
          const current = currentKey.current === h.id && !!item;
          return (
            <motion.button
              key={h.id}
              type="button"
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: reduced ? 0 : 0.2, ease: [0.2, 0, 0, 1] }}
              onClick={() => !current && take(h.url)}
              onContextMenu={(e) => {
                e.preventDefault();
                void openMenu(h, new LogicalPosition(e.clientX, e.clientY));
              }}
              className={`-mx-[8px] flex h-[30px] w-[calc(100%+16px)] items-center gap-[8px] overflow-hidden rounded-[8px] px-[8px] text-left text-body transition-colors duration-fast ${
                current ? "bg-fill-selected" : menuFor === h.id ? "bg-fill-search" : "hover:bg-fill-search"
              }`}
            >
              <PlatformMark p={h.platform} />
              <span className="min-w-0 flex-1 truncate text-text">{h.label}</span>
              <span className="shrink-0 tabular-nums text-text-3">{collectedAt(h.ts)}</span>
            </motion.button>
          );
        })}
      </AnimatePresence>
    </div>
  );

  // 新卡片淡入完成后放开高度锁
  useEffect(() => {
    if (!lockH) return;
    const t = setTimeout(() => setLockH(0), 500);
    return () => clearTimeout(t);
  }, [lockH, item]);

  const itemKey = item ? (item.platform === "x" ? `x:${item.post.id}` : item.platform === "douyin" ? `douyin:${item.work.id}` : `${item.platform}:${item.video.id}`) : "skeleton";

  return (
    <PageLayout title={module.title}>
      <div ref={rootRef} className="flex items-start gap-[40px]">
        <div className="min-w-0 flex-1">
          <div
            className={`flex h-[44px] items-center gap-[10px] rounded-full bg-fill-search pl-[16px] pr-[6px] transition-shadow duration-fast focus-within:shadow-[0_0_0_3px_rgba(10,132,255,.25)] ${
              status === "error" ? "shadow-[0_0_0_1px_rgba(255,69,58,.6)]" : ""
            }`}
          >
            <Link2 size={16} className="shrink-0 text-text-3" />
            <input
              value={link}
              onChange={(e) => {
                setLink(e.target.value);
                if (status === "error") setStatus(item ? "ready" : "idle");
              }}
              onPaste={(e) => {
                const t = e.clipboardData.getData("text").trim();
                if (platformOf(t)) {
                  e.preventDefault();
                  take(t);
                }
              }}
              onKeyDown={(e) => e.key === "Enter" && link.trim() && resolve(link)}
              placeholder="粘贴作品链接"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-body text-text outline-none placeholder:text-text-3"
            />
            <span className="flex h-[32px] w-[32px] shrink-0 items-center justify-center">
              {status === "resolving" ? (
                <Loader2 size={15} className="animate-spin text-text-2" />
              ) : (
                // 同一个按钮：有链接时是「×」清空，空着时转 45° 变成「+」从剪贴板填入
                <button
                  type="button"
                  aria-label={link ? "清空" : "从剪贴板填入链接"}
                  title={link ? "清空" : "从剪贴板填入链接"}
                  onClick={() => {
                    if (!link) return void pasteFromClipboard();
                    clear();
                  }}
                  className={`flex h-[32px] w-[32px] items-center justify-center rounded-full transition-[color,background-color,transform] duration-fast ease-standard active:scale-90 ${
                    link ? "text-text-3 hover:text-text-2" : "text-text-2 hover:bg-fill-selected hover:text-text"
                  }`}
                >
                  <motion.span
                    initial={false}
                    animate={{ rotate: link ? 45 : 0 }}
                    transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 41, restDelta: 0.01 }}
                    className="flex h-[16px] w-[16px]"
                    style={{ willChange: "transform" }}
                  >
                    <Plus size={16} strokeWidth={2} />
                  </motion.span>
                </button>
              )}
            </span>
          </div>
          <AnimatePresence>
            {status === "error" && (
              <motion.div
                initial={reduced ? false : { opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                className="overflow-hidden"
              >
                <div className="pl-[16px] pt-[8px] whitespace-pre-line text-body leading-[20px]" style={{ color: "var(--fail)" }}>
                  {error}
                </div>
              </motion.div>
            )}
            {status === "resolving" && setup != null && (
              <motion.div
                initial={reduced ? false : { opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                className="overflow-hidden"
              >
                <div className="pl-[16px] pt-[8px] text-body tabular-nums text-text-2">第一次用 YouTube，正在准备解析组件 {setup}%</div>
              </motion.div>
            )}
          </AnimatePresence>

          {narrow && (
            <Reveal open={!!item}>
              <div className="pt-[16px]">{actions}</div>
            </Reveal>
          )}

          <div ref={cardRef} className={`relative ${narrow ? "mt-[24px]" : "mt-[32px]"}`} style={lockH ? { minHeight: lockH } : undefined}>
            <AnimatePresence mode="wait" initial={false}>
              {item ? (
                <motion.div
                  key={itemKey}
                  initial={reduced ? false : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.22, ease: [0.2, 0, 0, 1] }}
                >
                  {item.platform === "x" ? (
                    <>
                      <PostCard
                        post={item.post}
                        local={item.local}
                        active={active}
                        progress={progress}
                        watching={watching}
                        results={results}
                        busy={!!busy}
                        onSave={(i) => run("save", i)}
                        onCopy={(i) => run("copy", i)}
                      />
                      <FileList post={item.post} local={item.local} progress={progress} onSave={(i) => run("save", i)} onCopy={(i) => run("copy", i)} />
                    </>
                  ) : item.platform === "douyin" ? (
                    <>
                      <WorkCard
                        work={item.work}
                        local={item.local}
                        active={active}
                        progress={progress}
                        watching={watching}
                        results={results}
                        busy={!!busy}
                        onSave={(i) => run("save", i)}
                        onCopy={(i) => run("copy", i)}
                      />
                      <FileRows work={item.work} local={item.local} progress={progress} onSave={(i) => run("save", i)} onCopy={(i) => run("copy", i)} />
                    </>
                  ) : item.platform === "youtube" ? (
                    <>
                      <YtCard
                        video={item.video}
                        local={item.local}
                        active={active}
                        progress={progress[0]}
                        watching={watching.has(0)}
                        result={results[0]}
                        busy={!!busy}
                        onSave={() => run("save", [])}
                        onCopy={() => run("copy", [])}
                      />
                      <YtFileRows
                        video={item.video}
                        local={item.local}
                        progress={progress[0]}
                        busy={!!busy}
                        onSave={() => run("save", [])}
                        onCopy={() => run("copy", [])}
                        onPick={pickQuality}
                      />
                    </>
                  ) : (
                    <>
                      <VideoCard
                        video={item.video}
                        local={item.local}
                        active={active}
                        progress={progress[0]}
                        watching={watching.has(0)}
                        result={results[0]}
                        busy={!!busy}
                        onSave={() => run("save", [])}
                        onCopy={() => run("copy", [])}
                      />
                      <FileRow
                        video={item.video}
                        local={item.local}
                        progress={progress[0]}
                        busy={!!busy}
                        onSave={() => run("save", [])}
                        onCopy={() => run("copy", [])}
                        onPick={pickQuality}
                      />
                    </>
                  )}
                </motion.div>
              ) : (
                <motion.div key="skeleton" initial={false} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} className="relative">
                  <div className={`flex aspect-[16/9] w-full items-center justify-center rounded-[16px] bg-fill-search ${status === "resolving" ? "xc-shimmer" : ""}`}>
                    {status !== "resolving" && (
                      // 通用说法：以后加平台不用改这里
                      <div aria-hidden={false} className="pointer-events-none flex flex-col items-center gap-[6px] px-[20px] text-center">
                        <Link2 size={20} className="text-text-3" />
                        <div className="text-[15px] font-semibold leading-[20px] text-text">复制一个作品链接</div>
                        <div className="text-body text-text-2">回到这里会自动识别并获取，图片、视频都取最高规格</div>
                      </div>
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {narrow && recentList && <div className="mt-[32px]">{recentList}</div>}
        </div>

        {!narrow && (
          <aside className="sticky top-[96px] w-[clamp(240px,24%,300px)] shrink-0">
            <Reveal open={!!item}>
              <div className={recentList ? "pb-[32px]" : ""}>{actions}</div>
            </Reveal>
            {recentList}
          </aside>
        )}
      </div>
    </PageLayout>
  );
}

/** 没作品时操作按钮收起不占位；有作品时高度平滑展开（首尾帧和静止状态一致，不闪） */
function Reveal({ open, children }: { open: boolean; children: React.ReactNode }) {
  const reduce = useReducedMotion();
  return (
    <motion.div
      initial={false}
      animate={{ height: open ? "auto" : 0, opacity: open ? 1 : 0 }}
      transition={reduce ? { duration: 0 } : { height: { duration: 0.28, ease: [0.2, 0, 0, 1] }, opacity: { duration: 0.2 } }}
      style={{ overflow: "hidden", pointerEvents: open ? "auto" : "none" }}
      aria-hidden={!open}
    >
      {children}
    </motion.div>
  );
}
