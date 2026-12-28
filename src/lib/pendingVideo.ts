/** 从采集工具或其他页面一键把视频交给「媒体工具 → 视频剪辑」 */
export interface PendingVideo {
  path: string;
  name?: string;
}

let pending: PendingVideo | null = null;
const subs = new Set<() => void>();

export function setPendingVideo(path: string, name?: string): void {
  pending = { path, name };
  subs.forEach((f) => f());
}

export function peekPendingVideo(): PendingVideo | null {
  return pending;
}

export function takePendingVideo(): PendingVideo | null {
  const v = pending;
  pending = null;
  return v;
}

export function onPendingVideo(f: () => void): () => void {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
}
