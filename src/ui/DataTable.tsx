import type { ReactNode } from "react";
import Squircle from "./Squircle";

export interface Column<T> {
  key: string;
  title: string;
  render: (row: T) => ReactNode;
  align?: "left" | "right";
}

interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string | number;
  empty?: string;
}

function edge(i: number, n: number): string {
  return `${i === 0 ? "pl-inset" : ""} ${i === n - 1 ? "pr-inset" : ""}`;
}

/** 放在容器 Squircle(14) 里；第一列和最后一列与容器边缘 --inset（20）。 */
export default function DataTable<T>({ columns, rows, rowKey, empty = "暂无数据" }: DataTableProps<T>) {
  if (rows.length === 0) {
    return (
      <Squircle radius={14} className="bg-bg-sub px-inset py-3 text-body text-text-3">
        {empty}
      </Squircle>
    );
  }
  return (
    <Squircle radius={14} className="bg-bg-sub">
    <table className="w-full border-collapse text-body">
      <thead>
        <tr className="h-[32px] border-b-hair border-line">
          {columns.map((c, i) => (
            <th key={c.key} className={`font-normal text-caption text-text-3 ${edge(i, columns.length)} ${c.align === "right" ? "text-right" : "text-left"}`}>
              {c.title}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={rowKey(r)} className="h-[44px] border-b-hair border-line last:border-b-0">
            {columns.map((c, i) => (
              <td key={c.key} className={`tabular-nums text-text ${edge(i, columns.length)} ${c.align === "right" ? "text-right" : "text-left"}`}>
                {c.render(r)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
    </Squircle>
  );
}
