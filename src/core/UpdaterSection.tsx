import { Download, RefreshCw } from "lucide-react";
import { Button, GroupedList, Section } from "../ui";
import { checkForUpdate, installUpdate, useUpdater } from "./updaterStore";

export default function UpdaterSection() {
  const { version, state } = useUpdater();

  const statusText = (() => {
    switch (state.kind) {
      case "idle":
        return "自动从 GitHub Releases 检查";
      case "checking":
        return "正在检查…";
      case "latest":
        return "已是最新版本";
      case "available":
        return `发现新版本 v${state.update.version}`;
      case "downloading":
        return state.percent != null ? `正在下载 v${state.version}（${state.percent}%）…` : `正在下载 v${state.version}…`;
      case "restarting":
        return `v${state.version} 安装完成，正在重启…`;
      case "error":
        return "检查或更新失败";
    }
  })();

  const busy = state.kind === "checking" || state.kind === "downloading" || state.kind === "restarting";
  const showBar = state.kind === "downloading" || state.kind === "restarting";
  const pct = state.kind === "restarting" ? 100 : state.kind === "downloading" ? state.percent : null;

  return (
    <Section title="应用更新">
      <div className="flex flex-col gap-grid">
        <GroupedList
          rows={[
            {
              icon: RefreshCw,
              title: `当前版本 v${version}`,
              value: statusText,
            },
          ]}
        />
        {showBar && (
          <div className="h-[5px] w-full overflow-hidden rounded-full bg-fill-search">
            <div
              className="h-full rounded-full transition-[width] duration-150 ease-standard"
              style={{
                width: pct != null ? `${Math.max(4, pct)}%` : "38%",
                background: "var(--accent)",
                animation: pct == null ? "xc-sweep 1.2s ease-in-out infinite" : undefined,
              }}
            />
          </div>
        )}
        {state.kind === "available" && state.update.body && (
          <div className="whitespace-pre-wrap text-body text-text-2">{state.update.body}</div>
        )}
        {state.kind === "error" && <div className="select-text text-body text-fail">{state.message}</div>}
        <div className="flex gap-2">
          {state.kind === "available" && (
            <Button variant="primary" onClick={() => void installUpdate()} disabled={busy}>
              <Download size={14} />
              更新到 v{state.update.version} 并重启
            </Button>
          )}
          <Button variant="secondary" onClick={() => void checkForUpdate(false)} disabled={busy}>
            <RefreshCw size={14} className={state.kind === "checking" ? "lan-spin" : ""} />
            检查更新
          </Button>
        </div>
      </div>
    </Section>
  );
}
