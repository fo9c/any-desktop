// 采集工具作品卡片的共用排版（X / B 站 / 抖音以及以后的平台都只用这里，规范见 DESIGN.md §7.1）。
// 卡片按「块」排列，每块标明类型，间距由 CardStack 统一给，卡片里不再手写 mt-[...]。
// 间距按「看得见的距离」算（用户 2026-11-17 定）：文字行高会在字的上下多出空白（17/24 多 3.5，15/20 多 2.5），
// 头像、画面、标签小卡片则是贴边的。组件按上下两块各自多出的空白自动扣掉，让看上去的距离一致：
//   - 块与块之间：看上去 16
//   - 同一组次要信息（meta）连续两行：看上去 8
//   - 最后一块到文件区分割线：20（由 FileSection 负责）
// 字号也集中在 T 里：作者名 15 粗体、名字下一行 15 灰、正文 17/24、次要信息 15 灰、数据 15 灰 + 13 线条图标。
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { compactCount } from "../x-collector/types";

export type BlockKind = "author" | "text" | "media" | "meta" | "stats" | "tags";

/** 看上去的间距 */
export const GAP = { tight: 8, block: 16 } as const;

/** 每类块上、下边缘多出的空白（行高减字号的一半）；贴边的块是 0 */
const AIR: Record<BlockKind, [number, number]> = {
  author: [4.5, 4.5], // 头像 44、两行文字 40 居中：文字比行边各缩进 2，再加行高空白 2.5（看间距以文字为准，不以圆形头像边为准）
  text: [3.5, 3.5], // 17 / 24
  media: [0, 0],
  meta: [2.5, 2.5], // 15 / 20
  stats: [2.5, 2.5], // 15 / 20
  tags: [0, 0], // 小卡片有底色，边缘可见
};

/** 卡片里的文字样式（只从这里取） */
export const T = {
  name: "truncate text-[15px] font-bold leading-[20px] text-text",
  sub: "truncate text-[15px] leading-[20px] tabular-nums text-text-2",
  body: "whitespace-pre-wrap break-words text-[17px] leading-[24px] text-text",
  meta: "text-[15px] leading-[20px] tabular-nums text-text-2",
} as const;

interface BlockProps {
  kind: BlockKind;
  /** 这一块和默认不同时覆盖上下空白，例如抖音竖屏的作者块只有一行名字（15/20 → 2.5） */
  air?: [number, number];
  className?: string;
  children: ReactNode;
}

/** 卡片里的一块：只是标记，由 CardStack 渲染 */
export function Block(_: BlockProps): ReactElement | null {
  return null;
}

function gap(prev: BlockProps | undefined, cur: BlockProps) {
  if (!prev) return 0;
  const target = prev.kind === "meta" && cur.kind === "meta" ? GAP.tight : GAP.block;
  const below = (prev.air ?? AIR[prev.kind])[1];
  const above = (cur.air ?? AIR[cur.kind])[0];
  return Math.max(0, target - below - above);
}

/** 按块类型自动加间距；条件渲染的块（false / null）自动跳过，不会留下多余间距 */
export function CardStack({ children }: { children: ReactNode }) {
  const blocks = Children.toArray(children).filter((c): c is ReactElement<BlockProps> => isValidElement(c) && c.type === Block);
  return (
    <>
      {blocks.map((b, i) => (
        // 文字块（作者、正文、附注、数据、标签）可以选中复制；媒体块不能，免得拖动、点按时误选
        <div key={b.key ?? i} className={`${b.props.kind === "media" ? "" : "select-text"} ${b.props.className ?? ""}`} style={{ marginTop: gap(blocks[i - 1]?.props, b.props) }}>
          {b.props.children}
        </div>
      ))}
    </>
  );
}

/** 作者行：头像 44 + 名字（可带徽记）/ 名字下一行（可省略） */
export function AuthorRow({ avatar, name, badge, sub }: { avatar?: string | null; name: string; badge?: ReactNode; sub?: ReactNode }) {
  return (
    <div className="flex items-center gap-[12px]">
      <div className="h-[44px] w-[44px] shrink-0 overflow-hidden rounded-full bg-fill-search">
        {avatar && <img src={avatar} alt="" draggable={false} className="sdr h-full w-full object-cover" />}
      </div>
      <div className="min-w-0">
        <div className="flex items-center gap-[6px]">
          <span className={T.name}>{name}</span>
          {badge}
        </div>
        {sub != null && <div className={T.sub}>{sub}</div>}
      </div>
    </div>
  );
}

export interface Stat {
  icon: LucideIcon;
  n: number;
  label: string;
}

/** 数据行：15 灰、线条图标 13、间距 16，放不下时折行；lead 是排在最前面的文字（X 的发帖时间） */
export function StatRow({ items, lead }: { items: Stat[]; lead?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px] whitespace-nowrap text-[15px] leading-[20px] tabular-nums text-text-2">
      {lead != null && <span>{lead}</span>}
      {items.map(({ icon: Icon, n, label }) => (
        <span key={label} title={label} className="flex items-center gap-[5px]">
          <Icon size={13} strokeWidth={2} />
          {compactCount(n)}
        </span>
      ))}
    </div>
  );
}

/** 标签栏：小卡片横排，间距 6 */
export function TagRow({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap gap-[6px]">{children}</div>;
}
