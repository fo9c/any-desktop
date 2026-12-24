// 采集工具认得哪些链接（页面和菜单栏小窗口共用）。新增平台时只改这里和各平台的 types。
import { postIdOf } from "../x-collector/types";
import { BILI_RE, videoKey } from "../bili-collector/types";
import { DOUYIN_RE, workKey } from "../douyin-collector/types";
import { YOUTUBE_RE, ytKey } from "../youtube-collector/types";

export const X_RE = /(?:x|twitter)\.com\/[^\s]*?\/status(?:es)?\/\d+/i;
export type Platform = "x" | "bili" | "douyin" | "youtube";

/** 链接属于哪个平台；纯数字按 X 帖子 ID 处理 */
export function platformOf(t: string): Platform | null {
  if (X_RE.test(t) || /^\d{10,25}$/.test(t.trim())) return "x";
  if (BILI_RE.test(t)) return "bili";
  if (DOUYIN_RE.test(t)) return "douyin";
  if (YOUTUBE_RE.test(t)) return "youtube";
  return null;
}

/** 同一条作品的唯一键（判断是不是正在看的那一条） */
export function keyOf(t: string): string | null {
  const p = platformOf(t);
  if (p === "x") return postIdOf(t) && `x:${postIdOf(t)}`;
  if (p === "bili") return videoKey(t) && `bili:${videoKey(t)}`;
  if (p === "douyin") return workKey(t) && `douyin:${workKey(t)}`;
  if (p === "youtube") return ytKey(t) && `youtube:${ytKey(t)}`;
  return null;
}

/** 剪贴板文字里是否有支持的作品链接（自动解析只认明确的链接，不认纯数字） */
export const isCollectable = (t: string) => X_RE.test(t) || BILI_RE.test(t) || DOUYIN_RE.test(t) || YOUTUBE_RE.test(t);
