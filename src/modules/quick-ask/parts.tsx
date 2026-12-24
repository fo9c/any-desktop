// 快速问答的小部件：站点图标、能力胶囊、交叉淡化的图标切换、复制按钮。
import { useEffect, useState, type ReactNode } from "react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Check, Copy } from "lucide-react";

const fade = "transition-opacity duration-fast ease-standard";

/** 两个图标叠放交叉淡化 */
export function IconSwap({ a, b, showB }: { a: ReactNode; b: ReactNode; showB: boolean }) {
  return (
    <span className="grid place-items-center">
      <span className={fade} style={{ gridArea: "1 / 1", opacity: showB ? 0 : 1 }}>{a}</span>
      <span className={fade} style={{ gridArea: "1 / 1", opacity: showB ? 1 : 0 }}>{b}</span>
    </span>
  );
}

/** 站点图标：加载失败或没有地址时，用站点首字母的圆片代替 */
export function Favicon({ src, host, size, ring }: { src?: string; host: string; size: number; ring?: boolean }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [src]);
  const style = { width: size, height: size, boxShadow: ring ? "0 0 0 1.5px var(--bg)" : undefined };
  if (!src || bad) {
    return (
      <span className="flex shrink-0 items-center justify-center rounded-full bg-fill-selected text-text-2" style={{ ...style, fontSize: Math.round(size * 0.6), lineHeight: 1 }}>
        {(host || "?").slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return <img src={src} alt="" width={size} height={size} onError={() => setBad(true)} className="shrink-0 rounded-full bg-bg-sub object-cover" style={style} draggable={false} />;
}

export const iconBtn =
  "flex h-[28px] w-[28px] items-center justify-center rounded-full text-inherit transition-[background-color,color,transform] duration-fast ease-standard hover:bg-fill-selected active:scale-90";

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 2500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button type="button" title={label} aria-label={label} onClick={() => writeText(text).then(() => setDone(true), () => {})} className={iconBtn}>
      <IconSwap a={<Copy size={14} />} b={<Check size={14} />} showB={done} />
    </button>
  );
}

/** 指令台底行的开关胶囊：关 = 28×28 正圆只有图标；开 = 浅蓝底 + 图标 + 文字。两态之间宽度和颜色平滑过渡 */
export function OnPill({ icon, label, on, onClick, title, tabIndex }: { icon: ReactNode; label: string; on: boolean; onClick: () => void; title: string; tabIndex?: number }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={on}
      tabIndex={tabIndex}
      onClick={onClick}
      className={`flex h-[28px] shrink-0 items-center overflow-hidden whitespace-nowrap rounded-[14px] text-[13px] transition-[background-color,color] duration-[200ms] ease-standard ${
        on ? "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-accent" : "bg-transparent text-text-3 hover:bg-fill-selected"
      }`}
    >
      {/* 图标位置始终不动（左 6 + 16 + 右 6 = 28 的正圆）；开时只把文字列从 0fr 向右展开 */}
      <span className="flex shrink-0 items-center px-[6px]">{icon}</span>
      <span className="grid min-w-0 transition-[grid-template-columns] duration-[250ms] ease-standard" style={{ gridTemplateColumns: on ? "1fr" : "0fr" }}>
        <span className="min-w-0 overflow-hidden">
          <span className={`block pr-[10px] transition-opacity duration-[200ms] ease-standard ${on ? "opacity-100" : "opacity-0"}`}>{label}</span>
        </span>
      </span>
    </button>
  );
}
