// 设置 → 账号授权：每个平台一块，里面是这个平台的登录详情。
// 哔哩哔哩：Any 作为一台独立设备扫码登录，不读取浏览器的登录状态。
// YouTube：Google 不允许在应用内嵌网页里登录，所以从用户自己的浏览器导入 youtube.com 的登录，只在不登录拿不到时使用。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Loader2, QrCode, RotateCw } from "lucide-react";
import { BiliMark, YouTubeMark } from "../ui/BrandMarks";
import { formatBytes } from "../services";
import { Button, Section } from "../ui";
import Squircle from "../ui/Squircle";
import ModelServicePanel from "./ModelServicePanel";
import { useOnPageActivate, usePageActive } from "../lib/pageActive";
import { motionTokens } from "../lib/motion";

interface Profile {
  mid: number;
  uname: string;
  level: number;
  vip: string | null;
  face: string | null;
}
interface Status {
  state: "none" | "ok" | "expired" | "offline";
  profile: Profile | null;
  saved_at: number | null;
}
type Qr = { key: string; svg: string; state: "waiting" | "scanned" | "expired" };

/** 展开 / 收起，以及展开后内容变化时，高度和透明度一起平滑过渡（不跳变，DESIGN.md §8） */
export function Disclosure({ open, children }: { open: boolean; children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  const [h, setH] = useState<number | "auto">("auto");
  const reduced = !!useReducedMotion();
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    setH(el.offsetHeight);
    const ro = new ResizeObserver(() => setH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <motion.div
      className="overflow-hidden"
      initial={false}
      animate={{ height: open ? h : 0, opacity: open ? 1 : 0 }}
      transition={reduced ? { duration: 0 } : motionTokens.mid}
      aria-hidden={!open}
      {...(open ? {} : { inert: "" })}
    >
      <motion.div
        ref={inner}
        initial={false}
        animate={{ y: open ? 0 : -6 }}
        transition={reduced ? { duration: 0 } : motionTokens.mid}
      >
        {children}
      </motion.div>
    </motion.div>
  );
}

/** 内容切换时交叉淡化 */
function Fade({ k, children }: { k: string; children: ReactNode }) {
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div key={k} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={motionTokens.fast}>
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

function fmtDate(ms: number) {
  const d = new Date(ms);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function BilibiliPanel({ status, onChange, visible }: { status: Status | null; onChange: (s: Status) => void; visible: boolean }) {
  const [qr, setQr] = useState<Qr | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const active = usePageActive();

  async function startQr() {
    setErr("");
    setBusy(true);
    try {
      const r = await invoke<{ key: string; svg: string }>("bili_qr_start");
      setQr({ ...r, state: "waiting" });
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  // 显示二维码期间每 1.5 秒问一次 B 站扫码进度；页面切走时暂停
  useEffect(() => {
    if (!qr || qr.state === "expired" || !active || !visible) return;
    let alive = true;
    const t = setInterval(async () => {
      try {
        const r = await invoke<{ state: Qr["state"] | "done"; status: Status | null }>("bili_qr_poll", { key: qr.key });
        if (!alive) return;
        if (r.state === "done") {
          setQr(null);
          if (r.status) onChange(r.status);
        } else if (r.state !== qr.state) {
          setQr({ ...qr, state: r.state });
        }
      } catch (e) {
        if (alive) setErr(String(e));
      }
    }, 1500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [qr, active, visible, onChange]);

  async function logout() {
    const ok = await confirm("将在 B 站注销 Any 这台设备，并删除本机保存的登录凭证。浏览器和手机上的登录不受影响。", {
      title: "退出哔哩哔哩",
      kind: "warning",
      okLabel: "退出登录",
      cancelLabel: "取消",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await invoke("bili_logout");
      onChange({ state: "none", profile: null, saved_at: null });
    } finally {
      setBusy(false);
    }
  }

  const p = status?.profile;
  const view = !status ? "loading" : qr ? "qr" : status.state === "none" ? "none" : "account";
  const needLogin = !!status && !qr && (status.state === "none" || status.state === "expired");

  return (
    <Squircle radius={14} className="bg-bg-sub">
      {/* 上栏：平台标识 + 名称，右侧是这个平台的操作（像 CC Switch 的授权中心） */}
      <div className="flex h-[52px] items-center px-inset">
        <span className="mr-[10px] flex w-[16px] shrink-0 justify-center text-text-2">
          <BiliMark size={16} />
        </span>
        <span className="min-w-0 flex-1 truncate text-headline text-text">哔哩哔哩</span>
        <span className="transition-opacity duration-fast ease-standard" style={{ opacity: needLogin ? 1 : 0, pointerEvents: needLogin ? "auto" : "none" }}>
          <Button onClick={startQr} disabled={busy}>
            <QrCode size={14} />
            {status?.state === "expired" ? "重新扫码" : "扫码登录"}
          </Button>
        </span>
      </div>
      <div className="mx-inset h-[0.5px] bg-line" />

      {/* 下栏：账号 / 二维码 / 未登录说明，切换时高度和内容平滑过渡 */}
      <Disclosure open>
        <div className="px-inset py-[16px]">
          <Fade k={view}>
            {view === "loading" && <LoadingRow />}

            {view === "none" && (
              <p className="text-body text-text-2">还没有登录哔哩哔哩账号。登录后下载视频可拿到 1080P，大会员可到 4K；Any 作为一台独立设备登录，不影响浏览器和手机上的登录。</p>
            )}

            {view === "qr" && qr && (
              <div className="flex items-center gap-[20px]">
                <div className="relative h-[136px] w-[136px] shrink-0 overflow-hidden rounded-[8px] bg-white p-[8px] shadow-[0_0_0_0.5px_var(--line)]">
                  <div className="h-full w-full [&>svg]:h-full [&>svg]:w-full" dangerouslySetInnerHTML={{ __html: qr.svg }} />
                  {/* 过期 / 已扫码：盖一层白雾，交叉淡入 */}
                  <div
                    className="absolute inset-0 flex items-center justify-center bg-[rgba(255,255,255,0.88)] transition-opacity duration-fast ease-standard"
                    style={{ opacity: qr.state === "waiting" ? 0 : 1 }}
                  >
                    {qr.state === "expired" ? (
                      <button type="button" onClick={startQr} className="flex flex-col items-center gap-[4px] text-body font-medium text-accent">
                        <RotateCw size={18} />
                        刷新
                      </button>
                    ) : (
                      <Loader2 size={20} className="animate-spin text-text-2" />
                    )}
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-headline text-text">
                    {qr.state === "waiting" ? "用哔哩哔哩 App 扫码" : qr.state === "scanned" ? "已扫码，请在手机上确认登录" : "二维码已过期"}
                  </div>
                  <div className="mt-[4px] text-body text-text-2">打开哔哩哔哩 App →「我的」右上角扫一扫。</div>
                  <div className="mt-[12px]">
                    <Button onClick={() => setQr(null)}>取消</Button>
                  </div>
                </div>
              </div>
            )}

            {view === "account" && status && (
              <div className="flex h-[40px] items-center gap-[12px]">
                <div className="h-[32px] w-[32px] shrink-0 overflow-hidden rounded-full bg-fill-search">
                  {p?.face && <img src={`${convertFileSrc(p.face, "xcache")}?v=${status.saved_at ?? 0}`} alt="" draggable={false} className="h-full w-full object-cover" />}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-[6px]">
                    <span className="truncate text-body font-semibold text-text">{p?.uname || "哔哩哔哩账号"}</span>
                    {p && <span className="shrink-0 rounded-[4px] bg-fill-search px-[5px] text-caption leading-[16px] text-text-2">LV{p.level}</span>}
                    {p?.vip && <span className="shrink-0 rounded-[4px] bg-[rgba(251,114,153,0.14)] px-[5px] text-caption leading-[16px] text-[#e5487c]">{p.vip}</span>}
                  </div>
                  <div className="mt-[2px] truncate text-body text-text-2">
                    {`${p?.vip ? "可下载 4K / 1080P+" : "可下载 1080P"}${status.saved_at ? ` · ${fmtDate(status.saved_at)} 登录` : ""}`}
                  </div>
                </div>
                {status.state !== "ok" && (
                  <span className="shrink-0 text-body" style={{ color: status.state === "expired" ? "var(--warn)" : "var(--text-3)" }}>
                    {status.state === "expired" ? "登录已失效" : "暂时连不上 B 站"}
                  </span>
                )}
                {status.state !== "expired" && (
                  <Button variant="destructive" onClick={logout} disabled={busy}>
                    退出登录
                  </Button>
                )}
              </div>
            )}
          </Fade>
          {err && <div className="mt-[8px] text-body" style={{ color: "var(--fail)" }}>{err}</div>}
        </div>
      </Disclosure>
    </Squircle>
  );
}

interface YtStatus {
  state: "none" | "ok";
  browser: string | null;
  saved_at: number | null;
  browsers: { id: string; name: string }[];
  version: string | null;
  bytes: number;
}

let ytCache: YtStatus | null = null;

function YouTubePanel() {
  const [st, setSt] = useState<YtStatus | null>(ytCache);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const set = useCallback((s: YtStatus) => {
    ytCache = s;
    setSt(s);
  }, []);
  const load = useCallback(() => {
    invoke<YtStatus>("yt_status").then(set, () => {});
  }, [set]);
  useEffect(load, [load]);
  useOnPageActivate(load);

  async function importFrom(id: string) {
    setErr("");
    setBusy(id);
    try {
      set(await invoke<YtStatus>("yt_import", { browser: id }));
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  }

  async function forget() {
    const ok = await confirm("删除 Any 里保存的 YouTube 登录。浏览器里的登录不受影响。", {
      title: "移除 YouTube 登录",
      kind: "warning",
      okLabel: "移除",
      cancelLabel: "取消",
    });
    if (!ok) return;
    set(await invoke<YtStatus>("yt_forget"));
  }

  const view = !st ? "loading" : st.state;
  const tool = !st ? "\u00a0" : st.version ? `解析组件 yt-dlp ${st.version} · ${formatBytes(st.bytes)}，每周自动更新` : "第一次获取 YouTube 视频时会自动下载解析组件（约 30 MB）";

  return (
    <Squircle radius={14} className="bg-bg-sub">
      <div className="flex h-[52px] items-center px-inset">
        <span className="mr-[10px] flex w-[16px] shrink-0 justify-center text-text-2">
          <YouTubeMark size={17} />
        </span>
        <span className="min-w-0 flex-1 truncate text-headline text-text">YouTube</span>
      </div>
      <div className="mx-inset h-[0.5px] bg-line" />
      <Disclosure open>
        <div className="px-inset py-[16px]">
          <Fade k={view}>
            {view === "loading" && <LoadingRow />}

            {view === "none" && st && (
              <div>
                <p className="text-body text-text-2">
                  不登录也能获取大多数视频。遇到年龄限制、会员专属或 YouTube 要求验证时，从已登录 YouTube 的浏览器导入登录：只导入 youtube.com 的登录，也只在需要时才用。
                </p>
                <div className="mt-[12px] flex flex-wrap gap-[8px]">
                  {st.browsers.map((b) => (
                    <Button key={b.id} onClick={() => importFrom(b.id)} disabled={!!busy}>
                      {busy === b.id && <Loader2 size={14} className="animate-spin" />}
                      从 {b.name} 导入
                    </Button>
                  ))}
                </div>
                {busy && <div className="mt-[8px] text-body text-text-3">如果弹出钥匙串提示，点「允许」。</div>}
              </div>
            )}

            {view === "ok" && st && (
              <div className="flex h-[40px] items-center gap-[12px]">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-body font-semibold text-text">已导入{st.browser ? ` ${st.browser} 里` : ""}的 YouTube 登录</div>
                  <div className="mt-[2px] truncate text-body text-text-2">
                    {`只在需要登录的视频上使用${st.saved_at ? ` · ${fmtDate(st.saved_at)} 导入` : ""}`}
                  </div>
                </div>
                <Button variant="destructive" onClick={forget}>
                  移除
                </Button>
              </div>
            )}
          </Fade>
          {err && <div className="mt-[8px] text-body" style={{ color: "var(--fail)" }}>{err}</div>}
          <div className="mt-[12px] text-caption text-text-3">{tool}</div>
        </div>
      </Disclosure>
    </Squircle>
  );
}

/** 上次拿到的登录状态：页面重新挂载时先显示它，避免「加载占位 → 账号行」的高度变化把下面的面板顶动 */
let biliCache: Status | null = null;

export default function AccountsSection() {
  const [status, setStatusRaw] = useState<Status | null>(biliCache);
  const setStatus = useCallback((s: Status) => {
    biliCache = s;
    setStatusRaw(s);
  }, []);
  const load = () => {
    invoke<Status>("bili_status").then(setStatus, () => setStatus({ state: "offline", profile: null, saved_at: null }));
  };
  useEffect(load, []);
  useOnPageActivate(load);

  return (
    <Section title="账号授权">
      <div className="flex flex-col gap-grid">
        <BilibiliPanel status={status} onChange={setStatus} visible />
        <YouTubePanel />
        <ModelServicePanel />
      </div>
    </Section>
  );
}

/** 首次查询登录状态（要联网问一次）时给出账号行的轮廓，不显示成空白 */
function LoadingRow() {
  return (
    <div className="flex h-[40px] items-center gap-[12px]" aria-hidden>
      <div className="xc-shimmer h-[32px] w-[32px] shrink-0 rounded-full bg-fill-search" />
      <div className="flex flex-col gap-[6px]">
        <div className="xc-shimmer h-[10px] w-[96px] rounded-full bg-fill-search" />
        <div className="xc-shimmer h-[10px] w-[160px] rounded-full bg-fill-search" />
      </div>
    </div>
  );
}
