// 网站图标：边缘有底色的方形图标视为「满版」，铺满后按圆角裁切；透明图形放在白底里内缩；没有图标用首字。
import { useState } from "react";

const fullCache = new Map<string, boolean>();

function classify(img: HTMLImageElement): boolean {
  try {
    const n = 32;
    const c = document.createElement("canvas");
    c.width = c.height = n;
    const x = c.getContext("2d", { willReadFrequently: true })!;
    x.drawImage(img, 0, 0, n, n);
    const alpha = (a: number, b: number) => x.getImageData(a, b, 1, 1).data[3];
    return [[n / 2, 1], [n / 2, n - 2], [1, n / 2], [n - 2, n / 2]].every(([a, b]) => alpha(a, b) > 240);
  } catch {
    return false;
  }
}

const keyOf = (src: string) => `${src.length}:${src.slice(-48)}`;

interface Props {
  src: string | null;
  name: string;
  size: number;
  radius: number;
  /** 白底时图形的内缩 */
  pad?: number;
  className?: string;
}

export default function Logo({ src, name, size, radius, pad = Math.round(size * 0.15), className = "" }: Props) {
  const key = src ? keyOf(src) : "";
  const [full, setFull] = useState<boolean | undefined>(src ? fullCache.get(key) : undefined);
  const [broken, setBroken] = useState(false);
  const box = { width: size, height: size, borderRadius: radius };

  if (!src || broken) {
    const hue = [...name].reduce((a, c) => a + c.charCodeAt(0), 0) % 360;
    return (
      <span
        className={`sb-logo grid place-items-center font-semibold text-white ${className}`}
        style={{ ...box, background: `hsl(${hue} 50% 52%)`, fontSize: Math.round(size * 0.4) }}
      >
        {(name.trim()[0] ?? "?").toUpperCase()}
      </span>
    );
  }
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      className={`sb-logo ${full ? "sb-logo-full" : ""} ${className}`}
      style={{ ...box, padding: full ? 0 : pad, opacity: full === undefined ? 0 : 1 }}
      onLoad={(e) => {
        let v = fullCache.get(key);
        if (v === undefined) {
          v = classify(e.currentTarget);
          fullCache.set(key, v);
        }
        setFull(v);
      }}
      onError={() => setBroken(true)}
    />
  );
}
