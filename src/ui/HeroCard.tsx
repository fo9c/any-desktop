import type { ReactNode } from "react";
import Squircle from "./Squircle";

interface HeroCardProps {
  eyebrow: string;
  title: string;
  description: string;
  /** 右侧渐变的起止色，由调用方传入 */
  gradient: [string, string];
  children?: ReactNode;
}

export default function HeroCard({ eyebrow, title, description, gradient, children }: HeroCardProps) {
  return (
    <Squircle radius={18} className="flex h-[240px] w-full bg-bg-sub">
      <div className="flex w-[40%] flex-col p-inset">
        <div className="text-caption text-text-2">{eyebrow}</div>
        <div className="mt-2 text-large-title text-text">{title}</div>
        <div className="mt-auto text-body text-text-2">{description}</div>
      </div>
      <div
        className="relative w-[60%]"
        style={{ backgroundImage: `linear-gradient(135deg, ${gradient[0]}, ${gradient[1]})` }}
      >
        {children}
      </div>
    </Squircle>
  );
}
