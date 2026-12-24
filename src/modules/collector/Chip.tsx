// 采集工具里所有作品卡片共用的标签小卡片（B 站标签、原创 / 转载、抖音分类）：
// 高 22、圆角 6、左右留白 8、12 号字、浅底、无边框（用户 2026-11-17 定，以 B 站标签为准）。
import type { ReactNode } from "react";

export function TagChip({ children, hash, strong }: { children: ReactNode; /** 话题标签前加灰色 # */ hash?: boolean; /** 原创 / 转载这类属性：字色加深，和话题区分 */ strong?: boolean }) {
  return (
    <span
      className={`flex h-[22px] shrink-0 items-center whitespace-nowrap rounded-[6px] bg-fill-search px-[8px] text-[12px] leading-[16px] ${
        strong ? "font-medium text-text" : "text-text-2"
      }`}
    >
      {hash && <span className="mr-[1px] text-text-3">#</span>}
      {children}
    </span>
  );
}
