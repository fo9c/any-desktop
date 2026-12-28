/** 从采集工具或其他页面一键把图片或视频交给「媒体工具」，自动进入对应处理界面 */
export interface PendingMedia {
  kind: "image" | "video";
  path: string;
  name?: string;
}

let pending: PendingMedia | null = null;
const subs = new Set<() => void>();

export function setPendingMedia(kind: "image" | "video", path: string, name?: string): void {
  pending = { kind, path, name };
  subs.forEach((f) => f());
}

export function setPendingVideo(path: string, name?: string): void {
  setPendingMedia("video", path, name);
}

export function setPendingImage(path: string, name?: string): void {
  setPendingMedia("image", path, name);
}

export function peekPendingMedia(): PendingMedia | null {
  return pending;
}

export function takePendingMedia(): PendingMedia | null {
  const v = pending;
  pending = null;
  return v;
}

export function onPendingMedia(f: () => void): () => void {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
}

// 兼容别名
export const peekPendingVideo = peekPendingMedia;
export const takePendingVideo = takePendingMedia;
export const onPendingVideo = onPendingMedia;
