// 抖音采集的数据结构（与 src-tauri/src/services/douyin.rs 一一对应）

export interface Author {
  name: string;
  avatar: string;
  uid: string;
  sec_uid: string;
  followers: number;
  likes: number;
  verify: string;
}

export interface Stats {
  digg: number;
  comment: number;
  collect: number;
  share: number;
  recommend: number;
}

export interface Tier {
  label: string;
  codec: string;
  current: boolean;
}

export interface Stream {
  label: string;
  width: number;
  height: number;
  codec: string;
  kbps: number;
  bytes: number;
  urls: string[];
}

export interface VideoInfo {
  width: number;
  height: number;
  duration_ms: number;
  cover: string;
  stream: Stream;
  tiers: Tier[];
}

export interface Image {
  width: number;
  height: number;
  url: string;
  live: string | null;
  /** 动图：下载时转成 .gif */
  gif?: boolean;
}

export interface Music {
  title: string;
  author: string;
  duration: number;
  cover: string;
  url: string;
}

export interface Work {
  id: string;
  url: string;
  kind: "video" | "note";
  desc: string;
  /** 秒 */
  create_time: number;
  author: Author;
  stats: Stats;
  hashtags: string[];
  category: string[];
  mix: string | null;
  music: Music | null;
  video: VideoInfo | null;
  images: Image[];
}

export interface FileInfo {
  path: string;
  bytes: number;
}

export interface Local {
  avatar: string | null;
  thumbs: (string | null)[];
  files: (FileInfo | null)[];
  music: FileInfo | null;
  palette: [number, number, number][];
}

export interface HistoryEntry {
  ts: number;
  id: string;
  url: string;
  title: string;
}

export interface SavedFile {
  path: string;
  bytes: number;
  existed: boolean;
}

/** 识别抖音链接（作品页、modal_id、分享页、v.douyin.com 短链） */
export const DOUYIN_RE = /(?:^|[./])(?:douyin\.com|iesdouyin\.com)\//i;

/** 作品 ID（与 Rust parse_id 一致）；短链要等后端跳转后才知道，返回 null */
export function workKey(text: string): string | null {
  const m = text.match(/(?:\/(?:video|note|slides)\/|modal_id=|vid=)(\d{15,})/);
  return m ? m[1] : null;
}

/** 发布时间：2026年10月18日 19:00 */
export function publishTime(sec: number) {
  const d = new Date(sec * 1000);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export function clock(ms: number) {
  const sec = Math.round(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** 作品的媒体项数：视频 1，图文 = 图片数 */
export const itemCount = (w: Work) => (w.kind === "video" ? 1 : w.images.length);
