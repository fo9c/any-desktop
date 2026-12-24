// 模块描述。Rust 端 src-tauri/src/services/modules.rs 里的 `Module` 与此一一对应。

export type Status = "ok" | "warn" | "fail" | "running";

export type ModuleGroup = "data" | "script" | "tools" | "connect" | "server";
export type ModuleKind = "metric" | "script" | "monitor" | "custom";

export type ModuleSource =
  | { type: "http-json"; url: string; pointer: string; unit?: string } // JSON Pointer 取数值
  | { type: "script"; path: string; timeoutSec?: number }
  | { type: "tcp"; host: string; port: number } // 用 TCP 连接耗时当延迟，不用 ICMP
  | { type: "http-check"; url: string }; // 状态码 + 耗时

export interface ModuleDef {
  id: string;
  title: string;
  /** lucide 图标名，例如 "Globe" */
  icon: string;
  group: ModuleGroup;
  kind: ModuleKind;
  builtin: boolean;
  refreshSec?: number;
  source?: ModuleSource;
}

/** "module-status" 事件 / get_statuses 的返回 */
export interface ModuleStatus {
  module_id: string;
  status: Status;
  value: number | null;
  ts: number;
  detail: string;
}

export interface LogLine {
  stream: "stdout" | "stderr";
  line: string;
  ts: number;
}

export const groupTitles: Record<ModuleGroup, string> = {
  // 按用途分（用户 2026-12-18 确认）：资产 = 订阅和账号，工具 = 点了才用的小工具，设备 = 跨端互联，监控 = 常驻测量
  data: "资产",
  script: "脚本",
  tools: "工具",
  connect: "设备",
  server: "监控",
};
