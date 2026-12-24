import type { ReactNode } from "react";
import Squircle from "./Squircle";

interface FeatureCardProps {
  eyebrow: string;
  title: string;
  description: string;
  /** 右侧 96×96 插槽 */
  children?: ReactNode;
}

export default function FeatureCard({ eyebrow, title, description, children }: FeatureCardProps) {
  return (
    <Squircle radius={14} className="flex h-full items-center gap-4 bg-bg-sub p-inset">
      <div className="min-w-0 flex-1">
        <div className="text-caption text-text-2">{eyebrow}</div>
        <div className="mt-1 text-title text-text">{title}</div>
        <div className="mt-1 text-body text-text-2">{description}</div>
      </div>
      <div className="h-[96px] w-[96px] shrink-0">{children}</div>
    </Squircle>
  );
}
