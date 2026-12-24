import type { Status } from "../core/types";

const color: Record<Status, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  fail: "bg-fail",
  running: "",
};

export default function StatusDot({ status }: { status: Status }) {
  if (status === "running") {
    return (
      <span
        aria-label="running"
        className="inline-block h-[6px] w-[6px] shrink-0 rounded-full border-[1.5px] border-accent border-t-transparent"
        style={{ animation: "spin 0.8s linear infinite" }}
      />
    );
  }
  return <span aria-label={status} className={`inline-block h-[6px] w-[6px] shrink-0 rounded-full ${color[status]}`} />;
}
