export interface Stat {
  view: number;
  danmaku: number;
  like: number;
  coin: number;
  favorite: number;
  /** 评论、分享：旧缓存里没有 */
  reply?: number | null;
  share?: number | null;
}

export interface Tier {
  id: number;
  label: string;
  available: boolean;
  /** 拿不到的原因：需要登录 / 大会员 */
  lock: string | null;
  /** 这一档会用的编码（AVC 优先，其次 HEVC、AV1）；拿不到的档位没有 */
  codec?: string | null;
  /** 这一档要下载的流；拿不到的档位和旧缓存里没有 */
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
}

export interface Video {
  id: string;
  bvid: string;
  page: number;
  pages: number;
  part: string | null;
  url: string;
  title: string;
  up: string;
  up_face: string;
  up_level: number;
  /** 1 原创 / 2 转载 */
  copyright: number;
  /** 秒 */
  pubdate: number;
  /** 秒 */
  duration: number;
  width: number;
  height: number;
  cover: string;
  stat: Stat;
  tags: string[];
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

/** 识别 B 站视频链接（和 Rust parse_target 一致：BV 号 / av 号 / b23.tv 短链） */
export const BILI_RE = /(BV1[0-9A-Za-z]{9})|bilibili\.com\/video\/av\d+|b23\.tv\/\w+/;

/** 用来判断「是不是正在看的那一条」：BV 号 + 分 P */
export function videoKey(text: string): string | null {
  const m = text.match(/BV1[0-9A-Za-z]{9}/);
  if (!m) return null;
  const p = text.match(/[?&]p=(\d+)/);
  const page = p ? Number(p[1]) : 1;
  return page > 1 ? `${m[0]}_p${page}` : m[0];
}

/** 投稿时间：2026年10月31日 19:05（和抖音的发布时间同一格式） */
export function pubDate(sec: number) {
  const d = new Date(sec * 1000);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export function clock(sec: number) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}
