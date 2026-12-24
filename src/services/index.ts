// 前端调用 Rust 的封装与 hooks。业务数据和界面偏好都在 Rust 的数据根目录里，前端不使用任何浏览器存储。
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useOnPageActivate } from "../lib/pageActive";
import type { LogLine, ModuleDef, ModuleStatus } from "../core/types";

// ---------- 通用：订阅事件 ----------
function useEvent<T>(name: string, handler: (payload: T) => void) {
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    listen<T>(name, (e) => handler(e.payload)).then((f) => {
      if (alive) off = f;
      else f();
    });
    return () => {
      alive = false;
      off?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);
}

// ---------- 模块注册表 ----------
export const modulesApi = {
  syncBuiltins: (modules: ModuleDef[]) => invoke("sync_builtins", { modules }),
};

// ---------- 模块状态 ----------
const statusStore = (() => {
  let map: Record<string, ModuleStatus> = {};
  const subs = new Set<() => void>();
  const emit = () => subs.forEach((f) => f());
  let started = false;
  const load = () =>
    invoke<ModuleStatus[]>("get_statuses").then((list) => {
      map = Object.fromEntries(list.map((s) => [s.module_id, s]));
      emit();
    });
  return {
    subscribe(f: () => void) {
      subs.add(f);
      if (!started) {
        started = true;
        load();
        listen<ModuleStatus>("module-status", (e) => {
          map = { ...map, [e.payload.module_id]: e.payload };
          emit();
        });
        listen("modules-changed", () => load());
      }
      return () => subs.delete(f);
    },
    get: () => map,
  };
})();

export function useAllStatuses(): Record<string, ModuleStatus> {
  return useSyncExternalStore(statusStore.subscribe, statusStore.get);
}

export function useModuleStatus(id: string): ModuleStatus | undefined {
  return useAllStatuses()[id];
}

// ---------- 时间序列 ----------
export type SeriesRange = "1h" | "24h" | "7d" | "90d";
export interface SeriesPoint {
  ts: number;
  value: number | null;
  max: number | null;
  ok_rate: number;
}

export function useSeries(id: string, range: SeriesRange = "24h"): SeriesPoint[] {
  const [points, setPoints] = useState<SeriesPoint[]>([]);
  const load = useCallback(
    (silent = false) => {
      invoke<SeriesPoint[]>("get_series", { moduleId: id, range })
        .then(setPoints)
        .catch(() => {
          if (!silent) setPoints([]);
        });
    },
    [id, range],
  );
  useEffect(() => load(), [load]);
  // 页面回到前台时静默刷新（保留旧数据）
  useOnPageActivate(() => load(true));
  // 本模块有新检测结果时重新取
  useEvent<ModuleStatus>("module-status", (s) => {
    if (s.module_id === id) load();
  });
  return points;
}

// ---------- 脚本 ----------
export interface ScriptRun {
  id: number;
  started_ts: number;
  duration_ms: number;
  exit_code: number | null;
  timed_out: boolean;
  stopped: boolean;
  output: LogLine[];
}

interface ExitPayload {
  module_id: string;
  code: number | null;
  duration_ms: number;
  timed_out: boolean;
  stopped: boolean;
}

export function useScriptRun(id: string) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [running, setRunning] = useState(false);
  const [exit, setExit] = useState<ExitPayload | null>(null);
  const [runs, setRuns] = useState<ScriptRun[]>([]);

  const loadRuns = useCallback(
    () =>
      invoke<[ScriptRun[], boolean]>("list_script_runs", { moduleId: id, limit: 20 }).then(([list, isRunning]) => {
        setRuns(list);
        setRunning(isRunning);
        return list;
      }),
    [id],
  );

  // 进入页面时显示最近一次运行的输出
  useEffect(() => {
    setLines([]);
    setExit(null);
    loadRuns().then((list) => {
      const last = list[0];
      if (last) {
        setLines(last.output);
        setExit({ module_id: id, code: last.exit_code, duration_ms: last.duration_ms, timed_out: last.timed_out, stopped: last.stopped });
      }
    });
  }, [id, loadRuns]);

  // 页面回到前台时静默刷新运行记录
  useOnPageActivate(() => {
    loadRuns();
  });

  useEvent<LogLine & { module_id: string }>("script-output", (p) => {
    if (p.module_id === id) setLines((prev) => [...prev, { stream: p.stream, line: p.line, ts: p.ts }]);
  });
  useEvent<ExitPayload>("script-exit", (p) => {
    if (p.module_id !== id) return;
    setExit(p);
    setRunning(false);
    loadRuns();
  });

  const run = useCallback(async () => {
    setLines([]);
    setExit(null);
    setRunning(true);
    try {
      await invoke("run_script", { moduleId: id });
    } catch (err) {
      setLines((prev) => [...prev, { stream: "stderr", line: String(err), ts: Date.now() }]);
      setRunning(false);
    }
  }, [id]);

  const stop = useCallback(() => invoke<boolean>("stop_script", { moduleId: id }), [id]);

  return { lines, running, exit, runs, run, stop };
}

// ---------- 数据占用与管理 ----------
export interface StorageUsage {
  root: string;
  total: number;
  db: number;
  logs: number;
  config: number;
  tmp: number;
  cache: number;
}

export function useStorageUsage() {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const refresh = useCallback(() => {
    invoke<StorageUsage>("storage_usage").then(setUsage);
  }, []);
  useEffect(refresh, [refresh]);
  useOnPageActivate(refresh);
  return { usage, refresh };
}

export interface UninstallPlan {
  paths: string[];
  launch_agent: string;
  app_bundle: string | null;
  dev: boolean;
}

export const dataApi = {
  reveal: () => invoke("reveal_data_root"),
  backupFileName: () => invoke<string>("backup_file_name"),
  exportBackup: (dest: string) => invoke<number>("export_backup", { dest }),
  importBackup: (src: string) => invoke("import_backup", { src }),
  clearAll: () => invoke("clear_all_data"),
  uninstallPlan: () => invoke<UninstallPlan>("get_uninstall_plan"),
  uninstall: () => invoke<string[]>("uninstall"),
};

export function useStorageWarning(): number | null {
  const [bytes, setBytes] = useState<number | null>(null);
  useEvent<{ bytes: number }>("storage-warning", (p) => setBytes(p.bytes));
  return bytes;
}

// ---------- 格式化 ----------
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatAgo(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86400)} 天前`;
}

export function formatNumber(v: number): string {
  if (Math.abs(v) >= 1000) return Math.round(v).toLocaleString("zh-CN");
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}
