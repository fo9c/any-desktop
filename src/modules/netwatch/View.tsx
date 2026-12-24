import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { RefreshCw } from "lucide-react";
import { Button, PageLayout, Section } from "../../ui";
import type { ModuleDef } from "../../core/types";
import { useOnPageActivate, usePageActive } from "../../lib/pageActive";
import Segmented from "../license/Segmented";
import EnvCard from "./EnvCard";
import SiteCards from "./SiteCards";
import TimelinePanel from "./TimelinePanel";
import type { Overview, Range, SiteEvent, Timeline } from "./types";

export default function NetwatchView({ module }: { module: ModuleDef }) {
  const active = usePageActive();
  const [ov, setOv] = useState<Overview | null>(null);
  const [tl, setTl] = useState<Timeline | null>(null);
  const [range, setRange] = useState<Range>("24h");
  // 立即测试后等待逐站结果的站点（数字置灰）；busy = 一轮正在进行
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const timers = useRef<number[]>([]);
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const activeRef = useRef(active);
  activeRef.current = active;

  const refresh = useCallback(() => {
    invoke<Overview>("netwatch_overview").then(setOv).catch(() => {});
    invoke<Timeline>("netwatch_timeline", { range: rangeRef.current }).then(setTl).catch(() => {});
  }, []);

  // 首次加载 + 事件刷新；页面不在前台时忽略事件，回到前台再静默刷新
  useEffect(() => {
    refresh();
    let alive = true;
    let off: (() => void) | undefined;
    listen("netwatch-update", () => {
      if (activeRef.current) refresh();
    }).then((f) => {
      if (alive) off = f;
      else f();
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [refresh]);
  useOnPageActivate(refresh);

  // 逐站推送：每个站测完立刻换掉该卡的数字
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    let busyTimer = 0;
    listen<SiteEvent>("netwatch-site", (e) => {
      if (!activeRef.current) return;
      const { id, ...last } = e.payload;
      setOv((o) => (o ? { ...o, sites: o.sites.map((s) => (s.id === id ? { ...s, last } : s)) } : o));
      setPending((p) => {
        if (!p.has(id)) return p;
        const n = new Set(p);
        n.delete(id);
        return n;
      });
      setBusy(true);
      window.clearTimeout(busyTimer);
      busyTimer = window.setTimeout(() => setBusy(false), 30_000);
    }).then((f) => {
      if (alive) off = f;
      else f();
    });
    // 整轮结束：清掉等待状态
    let off2: (() => void) | undefined;
    listen("netwatch-update", () => {
      window.clearTimeout(busyTimer);
      setBusy(false);
      setPending(new Set());
    }).then((f) => {
      if (alive) off2 = f;
      else f();
    });
    return () => {
      alive = false;
      window.clearTimeout(busyTimer);
      off?.();
      off2?.();
    };
  }, []);
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);

  const probe = () => {
    if (busy) return;
    setBusy(true);
    setPending(new Set(ov?.sites.map((s) => s.id) ?? []));
    // 15 秒内没收到的站恢复原色、保持旧值；整轮兜底 30 秒
    timers.current.push(window.setTimeout(() => setPending(new Set()), 15_000));
    timers.current.push(window.setTimeout(() => setBusy(false), 30_000));
    invoke("netwatch_probe_now").catch(() => {});
  };

  useEffect(() => {
    invoke<Timeline>("netwatch_timeline", { range }).then(setTl).catch(() => {});
  }, [range]);

  const setEnabled = (enabled: boolean) => {
    setOv((o) => (o ? { ...o, enabled } : o));
    invoke("netwatch_set_enabled", { enabled }).then(refresh).catch(refresh);
  };

  const enabled = ov?.enabled ?? true;

  return (
    <PageLayout
      title={module.title}
      actions={
        <>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            onClick={() => setEnabled(!enabled)}
            className="flex items-center gap-2 text-body text-text"
          >
            后台测速
            <span
              className="relative h-[20px] w-[34px] shrink-0 rounded-full transition-colors duration-fast ease-standard"
              style={{ background: enabled ? "var(--accent)" : "color-mix(in srgb, var(--text) 18%, transparent)" }}
            >
              <span
                className="absolute left-[2px] top-[2px] h-[16px] w-[16px] rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.25)] transition-transform duration-fast ease-standard"
                style={{ transform: enabled ? "translateX(14px)" : "none" }}
              />
            </span>
          </button>
          <Button disabled={!enabled} onClick={probe}>
            <RefreshCw size={14} style={busy ? { animation: "spin 0.8s linear infinite" } : undefined} />
            立即测试
          </Button>
        </>
      }
    >
      {ov && <EnvCard ov={ov} onRenamed={refresh} />}

      <Section title="常用网站">{ov && <SiteCards sites={ov.sites} pending={pending} />}</Section>

      <Section
        title="时间轴"
        action={
          <Segmented
            size="sm"
            items={[
              { value: "24h", label: "24 小时" },
              { value: "7d", label: "7 天" },
            ]}
            value={range}
            onChange={setRange}
          />
        }
      >
        <TimelinePanel tl={tl} range={range} />
      </Section>
    </PageLayout>
  );
}
