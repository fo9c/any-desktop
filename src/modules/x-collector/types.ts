export interface MediaItem {
  kind: "photo" | "gif" | "video";
  width: number;
  height: number;
  /** width/height 是否就是下载文件的分辨率 */
  exact: boolean;
  orig_w: number;
  orig_h: number;
  url: string;
  thumb: string;
  ext: string;
  bitrate: number | null;
  duration_ms: number | null;
  alt: string | null;
}

export interface Post {
  id: string;
  url: string;
  author: string;
  name: string;
  avatar: string;
  verified: boolean;
  text: string;
  created_at: string;
  likes: number;
  replies: number;
  reply_to: string | null;
  media: MediaItem[];
}

export interface SavedFile {
  path: string;
  bytes: number;
  existed: boolean;
}

export interface HistoryEntry {
  ts: number;
  id: string;
  url: string;
  author: string;
}

export interface FileInfo {
  path: string;
  bytes: number;
}

/** 一条帖子在本地缓存里已有的东西（路径用 convertFileSrc 显示） */
export interface Local {
  avatar: string | null;
  thumbs: (string | null)[];
  files: (FileInfo | null)[];
  previews: (string | null)[];
  palette: [number, number, number][];
}

export interface Progress {
  post_id: string;
  index: number;
  stage: "download" | "convert" | "done" | "skipped";
  received: number;
  total: number | null;
}

/** 帖子链接里的 ID（与 Rust parse_id 一致） */
export function postIdOf(text: string): string | null {
  const t = text.trim();
  if (/^\d{1,25}$/.test(t)) return t;
  const m = t.match(/\/status(?:es)?\/(\d+)/);
  return m ? m[1] : null;
}

/** 0–1：下载进度；转换中和完成都算 1 */
export function fraction(p?: Progress) {
  if (!p) return 0;
  if (p.stage === "done" || p.stage === "convert") return 1;
  return p.total ? Math.min(1, p.received / p.total) : 0;
}

/** 每个媒体在保存 / 复制后的结果 */
export type TileResult = { kind: "saved"; file: SavedFile };

export const KIND_LABEL = { photo: "原图", gif: "GIF", video: "视频" } as const;

export const OUTPUT_LABEL = (m: MediaItem) =>
  m.kind === "gif" ? "GIF" : m.kind === "video" ? "MP4" : m.ext.toUpperCase();

export function duration(ms: number) {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** 规格短语：原图 2048×1666 / 视频 1280×720 · 0:04 / GIF 0:04 */
export function specOf(m: MediaItem) {
  const parts: string[] = [];
  if (m.exact) parts.push(`${m.width}×${m.height}`);
  if (m.duration_ms && m.kind !== "photo") parts.push(duration(m.duration_ms));
  return parts.join(" · ");
}

/** X 帖子底部的时间：上午9:06 · 2026年11月15日 */
export function postTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const t = d.toLocaleTimeString("zh-CN", { hour: "numeric", minute: "2-digit", hour12: true }).replace(" ", "");
  return `${t} · ${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

export function compactCount(n: number) {
  if (n >= 1e8) return `${(n / 1e8).toFixed(1).replace(/\.0$/, "")}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1).replace(/\.0$/, "")}万`;
  return String(n);
}
