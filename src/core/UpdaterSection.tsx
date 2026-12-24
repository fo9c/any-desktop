import { useCallback, useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Download, RefreshCw } from "lucide-react";
import { Button, GroupedList, Section } from "../ui";

type State =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; update: Update }
  | { kind: "downloading"; percent: number | null; version: string }
  | { kind: "restarting"; version: string }
  | { kind: "error"; message: string };

export default function UpdaterSection() {
  const [version, setVersion] = useState<string>("—");
  const [state, setState] = useState<State>({ kind: "idle" });

  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
  }, []);

  const checkForUpdate = useCallback(async (silent = false) => {
    if (!silent) setState({ kind: "checking" });
    try {
      const update = await check();
      if (update) {
        setState({ kind: "available", update });
      } else {
        setState((prev) => (silent && prev.kind === "available" ? prev : { kind: "latest" }));
      }
    } catch (err) {
      if (!silent) {
        setState({ kind: "error", message: `检查更新失败：${err}` });
      }
    }
  }, []);

  useEffect(() => {
    const isProd = Boolean((import.meta as { env?: { PROD?: boolean } }).env?.PROD);
    if (isProd) {
      void checkForUpdate(true);
    }
  }, [checkForUpdate]);

  const installUpdate = useCallback(async () => {
    if (state.kind !== "available") return;
    const { update } = state;
    let total = 0;
    let downloaded = 0;
    setState({ kind: "downloading", percent: null, version: update.version });
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
          downloaded = 0;
          setState({ kind: "downloading", percent: total > 0 ? 0 : null, version: update.version });
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
          setState({ kind: "downloading", percent, version: update.version });
        } else if (event.event === "Finished") {
          setState({ kind: "restarting", version: update.version });
        }
      });
      setState({ kind: "restarting", version: update.version });
      await relaunch();
    } catch (err) {
      setState({ kind: "error", message: `更新失败：${err}` });
    }
  }, [state]);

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
        {state.kind === "available" && state.update.body && (
          <div className="whitespace-pre-wrap text-body text-text-2">{state.update.body}</div>
        )}
        {state.kind === "error" && <div className="select-text text-body text-fail">{state.message}</div>}
        <div className="flex gap-2">
          {state.kind === "available" && (
            <Button variant="primary" onClick={installUpdate} disabled={busy}>
              <Download size={14} />
              更新到 v{state.update.version} 并重启
            </Button>
          )}
          <Button variant="secondary" onClick={() => checkForUpdate(false)} disabled={busy}>
            <RefreshCw size={14} />
            {state.kind === "checking" ? "检查中…" : "检查更新"}
          </Button>
        </div>
      </div>
    </Section>
  );
}
