import { useEffect, useRef } from "react";
import type { LogLine } from "../core/types";
import Squircle from "./Squircle";

interface ConsoleProps {
  lines: LogLine[];
  /** 底部附加行，例如退出码 */
  footer?: string;
  className?: string;
}

function fmt(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export default function Console({ lines, footer, className = "" }: ConsoleProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [lines.length, footer]);

  return (
    <Squircle radius={14} className={`bg-bg-sub ${className}`}>
      <div
        ref={ref}
        className="h-full overflow-auto p-inset font-mono text-mono select-text"
      >
        {lines.length === 0 && !footer && <div className="font-sans text-body text-text-3">运行后在这里显示输出</div>}
        {lines.map((l, i) => (
          <div key={i} className="flex gap-3 whitespace-pre-wrap">
            <span className="shrink-0 text-text-3">{fmt(l.ts)}</span>
            <span className={l.stream === "stderr" ? "text-fail" : "text-text"}>{l.line}</span>
          </div>
        ))}
        {footer && <div className="mt-2 text-text-2">{footer}</div>}
      </div>
    </Squircle>
  );
}
