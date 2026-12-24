import type { ModuleDef } from "../../core/types";

/** X 采集和 B 站采集合并后的入口（用户 2026-11-16 指定）；两个平台的后端和缓存仍各自独立 */
const manifest: ModuleDef = {
  id: "collector",
  title: "采集工具",
  icon: "Download",
  group: "tools",
  kind: "custom",
  builtin: true,
};

export default manifest;
