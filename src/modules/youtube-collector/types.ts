// YouTube 采集的数据类型（和 Rust services/youtube.rs 一致）。页面本体在 modules/collector/View.tsx。
export interface Stat {
  view: number;
  like: number | null;
  comment: number | null;
}

export interface Tier {
  id: number;
  label: string;
  available: boolean;
  lock: string | null;
  codec: string | null;
  /** 这一档要下载的流；旧缓存里没有 */
  stream?: Stream | null;
}

export interface Stream {
  quality: number;
  label: string;
  width: number;
  height: number;
  codec: string;
  vkbps: number;
  fps: string;
  akbps: number;
  est_bytes: number;
  video_format: string;
  audio_format: string | null;
}

export interface Video {
  id: string;
  url: string;
  title: string;
  channel: string;
  handle: string | null;
  channel_url: string;
  subscribers: number | null;
  verified: boolean;
  /** 秒 */
  pubdate: number;
  /** 秒 */
  duration: number;
  width: number;
  height: number;
  cover: string;
  stat: Stat;
  tags: string[];
  shorts: boolean;
  was_live: boolean;
  stream: Stream;
  tiers: Tier[];
}

export interface FileInfo {
  path: string;
  bytes: number;
}

export interface Local {
  avatar: string | null;
  cover: string | null;
  file: FileInfo | null;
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

/** 识别 YouTube 视频链接（和 Rust parse_id 一致：watch?v= / youtu.be / shorts / live / embed） */
export const YOUTUBE_RE = /youtu\.be\/[\w-]{11}|youtube\.com\/(?:shorts\/|live\/|embed\/|v\/|watch\?(?:[^\s]*&)?v=)[\w-]{11}/i;

/** 11 位视频 ID */
export function ytKey(text: string): string | null {
  const m = text.match(/youtu\.be\/([\w-]{11})|youtube\.com\/(?:shorts\/|live\/|embed\/|v\/)([\w-]{11})|[?&]v=([\w-]{11})/i);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}
