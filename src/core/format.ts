// 把模块 + 状态转成一行可读的文字，供今天页、侧边栏、托盘共用。
import type { ModuleDef, ModuleStatus } from "./types";
import { formatAgo, formatNumber } from "../services";

export function valueText(m: ModuleDef, s?: ModuleStatus): string {
  if (m.kind === "custom") return "";
  if (!s) return m.kind === "script" ? "未运行" : "等待数据";
  if (s.status === "running") return "运行中";
  if (m.kind === "script") return `${s.detail} · ${formatAgo(s.ts)}`;
  if (s.value == null) return s.detail || "失败";
  if (m.kind === "monitor") return `${Math.round(s.value)} ms`;
  const unit = m.source?.type === "http-json" ? m.source.unit : undefined;
  return `${formatNumber(s.value)}${unit ? ` ${unit}` : ""}`;
}

/** 今天页 / 托盘用的汇总。 */
export function summarize(modules: ModuleDef[], statuses: Record<string, ModuleStatus>) {
  const tracked = modules.filter((m) => m.kind !== "custom");
  const failing = tracked.filter((m) => statuses[m.id]?.status === "fail");
  const warning = tracked.filter((m) => statuses[m.id]?.status === "warn");
  const ok = tracked.filter((m) => statuses[m.id]?.status === "ok");
  return { tracked, failing, warning, ok };
}
