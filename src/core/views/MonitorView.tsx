import { useState, type ReactNode } from "react";
import { DataTable, FeatureCard, GroupedList, MetricCard, PageLayout, Section, Select, StatusDot } from "../../ui";
import { formatAgo, useModuleStatus, useSeries, type SeriesRange } from "../../services";
import type { ModuleDef } from "../types";
import ModuleHeader from "./ModuleHeader";
import { iconByName } from "../../ui/Icon";

const ranges: { value: SeriesRange; label: string }[] = [
  { value: "1h", label: "最近 1 小时" },
  { value: "24h", label: "最近 24 小时" },
  { value: "7d", label: "最近 7 天" },
  { value: "90d", label: "最近 90 天" },
];

function fmtTime(ts: number) {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** monitor 模块（tcp / http-check）的通用界面。 */
export function MonitorView({ module, actions }: { module: ModuleDef; actions?: ReactNode }) {
  const [range, setRange] = useState<SeriesRange>("24h");
  const status = useModuleStatus(module.id);
  const series = useSeries(module.id, range);
  const values = series.map((p) => p.value);
  const okPoints = series.filter((p) => p.value != null);
  const avgOk = series.length ? series.reduce((s, p) => s + p.ok_rate, 0) / series.length : null;
  const target = module.source?.type === "tcp" ? `${module.source.host}:${module.source.port}` : module.source?.type === "http-check" ? module.source.url : "";
  const avg = okPoints.length ? okPoints.reduce((s, p) => s + (p.value ?? 0), 0) / okPoints.length : null;

  return (
    <PageLayout title={module.title}>
      <ModuleHeader>{actions}</ModuleHeader>
      <MetricCard
        label={status ? `当前 · ${formatAgo(status.ts)}` : "当前"}
        value={status?.value != null ? String(Math.round(status.value)) : "—"}
        unit={status?.value != null ? "ms" : undefined}
        sparkline={values}
        description={status?.detail || "等待第一次检测"}
      />
      <div className="grid grid-cols-2 gap-grid">
        <FeatureCard eyebrow="平均延迟" title={avg != null ? `${Math.round(avg)} ms` : "—"} description={ranges.find((r) => r.value === range)!.label} />
        <FeatureCard
          eyebrow="成功率"
          title={avgOk != null ? `${(avgOk * 100).toFixed(1)}%` : "—"}
          description={`${series.length} 个数据点`}
        />
      </div>
      <Section title="配置">
        <GroupedList
          rows={[
            { icon: iconByName(module.icon), title: "检测目标", value: target },
            {
              icon: iconByName("Activity"),
              title: "检测间隔",
              value: `${module.refreshSec ?? 60} 秒`,
              accessory: status && <StatusDot status={status.status} />,
            },
          ]}
        />
      </Section>
      <Section title="历史" action={<Select value={range} options={ranges} onChange={setRange} />}>
      <DataTable
        columns={[
          { key: "t", title: "时间", render: (p) => fmtTime(p.ts) },
          { key: "v", title: "延迟", align: "right", render: (p) => (p.value != null ? `${Math.round(p.value)} ms` : "—") },
          { key: "m", title: "最大", align: "right", render: (p) => (p.max != null ? `${Math.round(p.max)} ms` : "—") },
          { key: "r", title: "成功率", align: "right", render: (p) => `${Math.round(p.ok_rate * 100)}%` },
        ]}
        rows={[...series].reverse().slice(0, 50)}
        rowKey={(p) => p.ts}
        empty="还没有数据"
      />
      </Section>
    </PageLayout>
  );
}
