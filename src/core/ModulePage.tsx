import type { ModuleDef } from "./types";
import { customViews } from "./registry";
import ModuleErrorBoundary from "./ModuleErrorBoundary";
import { MetricView } from "./views/MetricView";
import { MonitorView } from "./views/MonitorView";
import { ScriptView } from "./views/ScriptView";

function Body({ module, actions }: { module: ModuleDef; actions?: React.ReactNode }) {
  switch (module.kind) {
    case "metric":
      return <MetricView module={module} actions={actions} />;
    case "monitor":
      return <MonitorView module={module} actions={actions} />;
    case "script":
      return <ScriptView module={module} actions={actions} />;
    case "custom": {
      const View = customViews[module.id];
      if (!View) throw new Error(`没有找到自定义界面：${module.id}`);
      return <View module={module} />;
    }
  }
}

/** 单个模块页：按 kind 选通用界面。标题与边距由各界面的 PageLayout 统一负责。 */
export default function ModulePage({ module }: { module: ModuleDef }) {
  return (
    <ModuleErrorBoundary moduleId={module.id} title={module.title}>
      <Body module={module} />
    </ModuleErrorBoundary>
  );
}
