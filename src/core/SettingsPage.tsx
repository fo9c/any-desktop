import { useState } from "react";
import { Archive, ChevronRight, Database, Images, FileText, FolderOpen, HardDrive, PackageX, Settings2, Trash2, Upload } from "lucide-react";
import { confirm, message, open as openDialog, save } from "@tauri-apps/plugin-dialog";
import { Button, GroupedList, MetricCard, PageLayout, Section } from "../ui";
import { dataApi, formatBytes, useStorageUsage } from "../services";
import { isWindows } from "../lib/platform";
import AccountsSection from "./AccountsSection";
import UpdaterSection from "./UpdaterSection";

export default function SettingsPage() {
  const { usage, refresh } = useStorageUsage();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function exportBackup() {
    const name = await dataApi.backupFileName();
    const dest = await save({ defaultPath: name, title: "导出备份", filters: [{ name: "Zip", extensions: ["zip"] }] });
    if (!dest) return;
    setBusy(true);
    try {
      const size = await dataApi.exportBackup(dest);
      setNote(`已导出到 ${dest}（${formatBytes(size)}）`);
    } catch (err) {
      setNote(`导出失败：${err}`);
    } finally {
      setBusy(false);
    }
  }

  async function importBackup() {
    const src = await openDialog({ title: "选择备份文件", multiple: false, filters: [{ name: "Zip", extensions: ["zip"] }] });
    if (typeof src !== "string") return;
    const ok = await confirm(`将从以下备份恢复数据库、配置和附件：\n${src}\n\n本机互联设备身份与配对信任会保留。恢复后将自动重启 Any。`, {
      title: "从备份导入恢复",
      kind: "warning",
      okLabel: "导入并重启",
      cancelLabel: "取消",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await dataApi.importBackup(src);
    } catch (err) {
      setNote(`导入失败：${err}`);
      setBusy(false);
    }
  }

  async function clearAll() {
    if (!usage) return;
    const ok = await confirm(`将删除整个数据文件夹：\n${usage.root}\n\n包括全部设置、监控数据、运行记录和日志。删除后重建空目录并重启 Any。`, {
      title: "清除所有数据",
      kind: "warning",
      okLabel: "清除并重启",
      cancelLabel: "取消",
    });
    if (ok) await dataApi.clearAll();
  }

  async function uninstall() {
    const plan = await dataApi.uninstallPlan();
    const win = isWindows();
    const list = [
      ...plan.paths,
      win ? "开机启动项：取消登录自启" : `开机启动项：先关闭，再删除 ${plan.launch_agent}`,
      win
        ? "应用本身：退出后请在系统「应用与功能」中移除"
        : `应用本身：${plan.app_bundle ?? "（开发版没有 .app）"} → 移到废纸篓`,
    ].join("\n");
    const ok = await confirm(`将删除以下内容，然后退出：\n\n${list}${plan.dev ? "\n\n（开发版：只打印路径，不会真的删除）" : ""}`, {
      title: "卸载 Any",
      kind: "warning",
      okLabel: "卸载",
      cancelLabel: "取消",
    });
    if (!ok) return;
    await dataApi.uninstall();
    if (plan.dev) await message("开发版只在终端里打印了要删除的路径，没有删除任何文件。", { title: "卸载（开发版）" });
  }

  const segments = usage
    ? [
        { key: "cache", label: "采集缓存", bytes: usage.cache, color: "var(--series-1)" },
        { key: "db", label: "数据库", bytes: usage.db, color: "var(--series-6)" },
        { key: "logs", label: "日志", bytes: usage.logs, color: "var(--series-4)" },
        { key: "config", label: "配置", bytes: usage.config, color: "var(--series-2)" },
        { key: "tmp", label: "临时文件", bytes: usage.tmp, color: "var(--series-3)" },
      ]
    : [];
  const segTotal = segments.reduce((a, b) => a + b.bytes, 0);

  return (
    <PageLayout title="设置">
      <AccountsSection />

      <UpdaterSection />

      <Section title="数据占用">
        <div className="flex flex-col gap-grid">
          <MetricCard label="总计" value={usage ? formatBytes(usage.total) : "—"} size="large" description={usage?.root ?? ""} />
          {usage && (
            <div
              className="flex flex-col rounded-card bg-bg-sub"
              style={{ padding: "16px 20px", gap: 12, boxShadow: "inset 0 0 0 0.5px var(--line)" }}
            >
              <div className="flex h-[8px] w-full overflow-hidden rounded-full bg-fill-search">
                {segTotal > 0 ? (
                  segments
                    .filter((s) => s.bytes > 0)
                    .map((s) => (
                      <div
                        key={s.key}
                        title={`${s.label}：${formatBytes(s.bytes)}`}
                        style={{
                          width: `${Math.max(1.5, (s.bytes / segTotal) * 100)}%`,
                          background: s.color,
                        }}
                      />
                    ))
                ) : (
                  <div className="h-full w-full bg-fill-search" />
                )}
              </div>
              <div
                className="flex flex-wrap items-center text-[11.5px] text-text-2"
                style={{ columnGap: 16, rowGap: 6 }}
              >
                {segments.map((s) => (
                  <span key={s.key} className="inline-flex items-center tabular-nums" style={{ gap: 6 }}>
                    <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: s.color }} />
                    <span>{s.label}</span>
                    <span className="text-text-3">{formatBytes(s.bytes)}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
          <GroupedList
            rows={[
              { icon: Images, title: "采集缓存（最近 10 条帖子的原文件）", value: usage ? formatBytes(usage.cache) : "—" },
              { icon: Database, title: "数据库", value: usage ? formatBytes(usage.db) : "—" },
              { icon: FileText, title: "日志", value: usage ? formatBytes(usage.logs) : "—" },
              { icon: Settings2, title: "配置", value: usage ? formatBytes(usage.config) : "—" },
              { icon: HardDrive, title: "临时文件", value: usage ? formatBytes(usage.tmp) : "—" },
            ]}
          />
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => dataApi.reveal()}>
              <FolderOpen size={14} />
              {!isWindows() && /Mac/i.test(navigator.platform) ? "在访达中显示" : "打开数据目录"}
            </Button>
            <Button variant="secondary" onClick={refresh}>
              刷新
            </Button>
          </div>
        </div>
      </Section>

      <Section title="数据管理">
        <GroupedList
          rows={[
            {
              icon: Archive,
              title: "导出备份",
              rightIcon: ChevronRight,
              onClick: busy ? undefined : exportBackup,
            },
            {
              icon: Upload,
              title: "从备份导入恢复",
              rightIcon: ChevronRight,
              onClick: busy ? undefined : importBackup,
            },
            {
              icon: Trash2,
              title: "清除所有数据",
              tone: "danger",
              onClick: clearAll,
            },
            {
              icon: PackageX,
              title: "卸载 Any",
              tone: "danger",
              onClick: uninstall,
            },
          ]}
        />
        {note && <div className="mt-2 select-text text-body text-text-2">{note}</div>}
      </Section>
    </PageLayout>
  );
}
