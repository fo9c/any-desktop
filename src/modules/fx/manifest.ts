import type { ModuleDef } from "../../core/types";

/** 工具栏（用户 2026-12-11 点名新增「工具」一栏） */
const manifest: ModuleDef = {
  id: "fx",
  title: "汇率计算",
  icon: "ArrowLeftRight",
  group: "tools",
  kind: "custom",
  builtin: true,
};

export default manifest;
