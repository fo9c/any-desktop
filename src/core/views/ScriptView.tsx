import type { ReactNode } from "react";
import { Play, Square } from "lucide-react";
import { Button, Console, DataTable, PageLayout, Section, StatusDot } from "../../ui";
import { useScriptRun, type ScriptRun } from "../../services";
import type { ModuleDef, Status } from "../types";
import ModuleHeader from "./ModuleHeader";

function fmtTime(ts: number) {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function runStatus(r: ScriptRun): { status: Status; text: string } {
  if (r.exit_code === 0) return { status: "ok", text: "成功" };
  if (r.stopped) return { status: "warn", text: "已停止" };
  if (r.timed_out) return { status: "fail", text: "超时" };
  return { status: "fail", text: `退出码 ${r.exit_code ?? "—"}` };
}

/** script 模块的通用界面。 */
export function ScriptView({ module, actions }: { module: ModuleDef; actions?: ReactNode }) {
  const { lines, running, exit, runs, run, stop } = useScriptRun(module.id);

  const footer = exit
    ? `进程退出，退出码 ${exit.code ?? "—"}，耗时 ${exit.duration_ms} ms${exit.timed_out ? "（超时）" : exit.stopped ? "（已停止）" : ""}`
    : undefined;

  return (
    <PageLayout title={module.title}>
      <ModuleHeader>
        {actions}
        {running && (
          <Button onClick={stop}>
            <Square size={11} />
            停止
          </Button>
        )}
        <Button variant="primary" disabled={running} onClick={run}>
          {running ? <StatusDot status="running" /> : <Play size={13} />}
          运行
        </Button>
      </ModuleHeader>
      <Section title="输出">
        <Console lines={lines} footer={footer} className="min-h-[200px]" />
      </Section>
      <Section title="最近运行">
        <DataTable
          columns={[
            { key: "t", title: "开始时间", render: (r) => fmtTime(r.started_ts) },
            {
              key: "s",
              title: "结果",
              render: (r) => {
                const s = runStatus(r);
                return (
                  <span className="flex items-center gap-2">
                    <StatusDot status={s.status} />
                    {s.text}
                  </span>
                );
              },
            },
            { key: "d", title: "耗时", align: "right", render: (r) => `${r.duration_ms} ms` },
          ]}
          rows={runs.slice(0, 10)}
          rowKey={(r) => r.id}
          empty="还没有运行过"
        />
      </Section>
    </PageLayout>
  );
}
