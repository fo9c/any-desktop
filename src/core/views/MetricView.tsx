import { useState, type ReactNode } from "react";
import { DataTable, GroupedList, MetricCard, PageLayout, Section, Select, StatusDot } from "../../ui";
import { formatAgo, formatNumber, useModuleStatus, useSeries, type SeriesRange } from "../../services";
import type { ModuleDef } from "../types";
import ModuleHeader from "./ModuleHeader";
import { iconByName } from "../../ui/Icon";

const ranges: { value: SeriesRange; label: string }[] = [
  { value: "24h", label: "最近 24 小时" },
  { value: "7d", label: "最近 7 天" },
  { value: "90d", label: "最近 90 天" },
];

function fmtTime(ts: number) {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** metric 模块（http-json）的通用界面。 */
export function MetricView({ module, actions }: { module: ModuleDef; actions?: ReactNode }) {
  const [range, setRange] = useState<SeriesRange>("7d");
  const status = useModuleStatus(module.id);
  const series = useSeries(module.id, range);
  const src = module.source?.type === "http-json" ? module.source : undefined;

  return (
    <PageLayout title={module.title}>
      <ModuleHeader>{actions}</ModuleHeader>
      <MetricCard
        label={status ? `最新 · ${formatAgo(status.ts)}` : "最新"}
        value={status?.value != null ? formatNumber(status.value) : "—"}
        unit={status?.value != null ? src?.unit : undefined}
        sparkline={series.map((p) => p.value)}
        description={status?.status === "ok" ? undefined : status?.detail || "等待第一次刷新"}
      />
      <Section title="配置">
        <GroupedList
          rows={[
            { icon: iconByName("Globe"), title: "网址", value: src?.url ?? "" },
            { icon: iconByName(module.icon), title: "JSON Pointer", value: src?.pointer ?? "" },
            {
              icon: iconByName("Activity"),
              title: "刷新间隔",
              value: `${module.refreshSec ?? 3600} 秒`,
              accessory: status && <StatusDot status={status.status} />,
            },
          ]}
        />
      </Section>
      <Section title="历史" action={<Select value={range} options={ranges} onChange={setRange} />}>
      <DataTable
        columns={[
          { key: "t", title: "时间", render: (p) => fmtTime(p.ts) },
          { key: "v", title: "数值", align: "right", render: (p) => (p.value != null ? formatNumber(p.value) : "—") },
        ]}
        rows={[...series].reverse().slice(0, 50)}
        rowKey={(p) => p.ts}
        empty="还没有数据"
      />
      </Section>
    </PageLayout>
  );
}
