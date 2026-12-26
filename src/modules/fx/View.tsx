// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-12-11 指定
// 汇率：左边是标准的两币种换算（大字显示 1 单位等于多少，两行金额都能改，中间一键对调），
// 下方是这对货币的历史走势（1 周 / 1 个月 / 1 年 / 5 年 / 最长），悬停看某一天的汇率。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpDown, Check, ChevronDown, Copy, RotateCw, Search } from "lucide-react";
import type { ModuleDef } from "../../core/types";
import { isWindows } from "../../lib/platform";
import { PageLayout, Squircle } from "../../ui";
import Segmented from "../license/Segmented";

type Range = "1w" | "1m" | "1y" | "5y" | "max";
interface Prefs {
  from: string;
  to: string;
  /** 以 from 计的金额 */
  amount: number;
  range: Range;
  /** 上次拿到的汇率：断网时先用它 */
  last?: { pair: string; rate: number; date: string };
}
interface Rate {
  rate: number;
  date: string;
}
/** 显示中的汇率带上它属于哪一对货币，换币种时不会拿错 */
type PairRate = Rate & { pair: string };
type Point = [string, number];
interface FxTable {
  ts: number;
  date: string;
  rates: Record<string, number>;
}
interface FxCacheSnapshot {
  table_ts: number;
  table_date: string;
  rates: Record<string, number>;
  history: Record<string, { ts: number; points: Point[] }>;
}

/** 常用货币：中文名 + 旗帜（数据源都有这些币种的汇率和几十年的历史） */
const CURRENCIES: Record<string, [string, string]> = {
  CNY: ["人民币", "🇨🇳"],
  USD: ["美元", "🇺🇸"],
  HKD: ["港币", "🇭🇰"],
  EUR: ["欧元", "🇪🇺"],
  JPY: ["日元", "🇯🇵"],
  GBP: ["英镑", "🇬🇧"],
  KRW: ["韩元", "🇰🇷"],
  SGD: ["新加坡元", "🇸🇬"],
  TWD: ["新台币", "🇹🇼"],
  MOP: ["澳门元", "🇲🇴"],
  AUD: ["澳元", "🇦🇺"],
  NZD: ["新西兰元", "🇳🇿"],
  CAD: ["加元", "🇨🇦"],
  CHF: ["瑞士法郎", "🇨🇭"],
  SEK: ["瑞典克朗", "🇸🇪"],
  NOK: ["挪威克朗", "🇳🇴"],
  DKK: ["丹麦克朗", "🇩🇰"],
  MYR: ["马来西亚林吉特", "🇲🇾"],
  THB: ["泰铢", "🇹🇭"],
  VND: ["越南盾", "🇻🇳"],
  IDR: ["印尼盾", "🇮🇩"],
  PHP: ["菲律宾比索", "🇵🇭"],
  INR: ["印度卢比", "🇮🇳"],
  AED: ["阿联酋迪拉姆", "🇦🇪"],
  SAR: ["沙特里亚尔", "🇸🇦"],
  QAR: ["卡塔尔里亚尔", "🇶🇦"],
  ILS: ["以色列谢克尔", "🇮🇱"],
  TRY: ["土耳其里拉", "🇹🇷"],
  RUB: ["俄罗斯卢布", "🇷🇺"],
  BRL: ["巴西雷亚尔", "🇧🇷"],
  MXN: ["墨西哥比索", "🇲🇽"],
  ZAR: ["南非兰特", "🇿🇦"],
  PLN: ["波兰兹罗提", "🇵🇱"],
  CZK: ["捷克克朗", "🇨🇿"],
  HUF: ["匈牙利福林", "🇭🇺"],
  KZT: ["哈萨克斯坦坚戈", "🇰🇿"],
  PKR: ["巴基斯坦卢比", "🇵🇰"],
  EGP: ["埃及镑", "🇪🇬"],
  ARS: ["阿根廷比索", "🇦🇷"],
  CLP: ["智利比索", "🇨🇱"],
};
const RANGES: { value: Range; label: string; long: string }[] = [
  { value: "1w", label: "1周", long: "近 1 周" },
  { value: "1m", label: "1个月", long: "近 1 个月" },
  { value: "1y", label: "1年", long: "近 1 年" },
  { value: "5y", label: "5年", long: "近 5 年" },
  { value: "max", label: "最长", long: "有记录以来" },
];
const DEFAULT: Prefs = { from: "USD", to: "CNY", amount: 1, range: "1m" };
const EASE = [0.2, 0, 0, 1] as const;
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const nameOf = (c: string) => CURRENCIES[c]?.[0] ?? c;
const flagOf = (c: string) => CURRENCIES[c]?.[1] ?? "🏳️";

/** 跨平台币种标识：macOS 显示彩色国旗，Windows 避免国旗 Emoji 退化为字母改用精致等宽代码徽章 */
function CurrencyBadge({ code, size = "md" }: { code: string; size?: "sm" | "md" }) {
  if (!isWindows()) {
    return <span className={size === "sm" ? "text-[16px] leading-[20px]" : "text-[18px] leading-[22px]"}>{flagOf(code)}</span>;
  }
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-[6px] bg-fill-search font-mono font-semibold text-text-2"
      style={{
        height: size === "sm" ? 20 : 22,
        minWidth: size === "sm" ? 32 : 36,
        padding: "0 5px",
        fontSize: size === "sm" ? 10.5 : 11,
        letterSpacing: "0.02em",
      }}
    >
      {code}
    </span>
  );
}

// 页面重新挂载时先显示上次的数据（DESIGN.md §8.1）；全币种表与走势均落盘在 cache/fx_cache.json
let cachedPrefs: Prefs | null = null;
let cachedTable: FxTable = {
  ts: 0,
  date: "",
  rates: {
    USD: 1, CNY: 7.25, HKD: 7.78, EUR: 0.92, JPY: 156, GBP: 0.79, KRW: 1430, SGD: 1.35, TWD: 32.6, MOP: 8.01,
    AUD: 1.59, NZD: 1.75, CAD: 1.43, CHF: 0.89, SEK: 10.9, NOK: 11.2, DKK: 7.05, MYR: 4.48, THB: 34.2, VND: 25400,
    IDR: 16100, PHP: 58.2, INR: 85.2, AED: 3.6725, SAR: 3.75, QAR: 3.64, ILS: 3.65, TRY: 35.2, RUB: 99, BRL: 6.1,
    MXN: 20.2, ZAR: 18.4, PLN: 4.08, CZK: 24, HUF: 392, KZT: 520, PKR: 278, EGP: 50.5, ARS: 1020, CLP: 985,
  },
};
const histCache = new Map<string, { at: number; points: Point[] }>();
const HIST_TTL = 6 * 3600_000;

function calcFromTable(table: FxTable, from: string, to: string): PairRate | null {
  if (from === to) return { pair: `${from}-${to}`, rate: 1, date: table.date };
  const rf = table.rates[from];
  const rt = table.rates[to];
  if (rf > 0 && rt > 0) return { pair: `${from}-${to}`, rate: rt / rf, date: table.date };
  return null;
}

function hydrateHistory(history: Record<string, { ts: number; points: Point[] }> | undefined) {
  if (!history) return;
  for (const [k, v] of Object.entries(history)) {
    if (Array.isArray(v?.points) && v.points.length > 1) {
      const prev = histCache.get(k);
      if (!prev || v.ts >= prev.at) histCache.set(k, { at: v.ts, points: v.points });
    }
  }
}

/** 「2万」「20k」「1,234.5」都认 */
function parseAmount(s: string): number | null {
  const t = s.replace(/[,，\s]/g, "").toLowerCase();
  if (t === "") return 0;
  const m = t.match(/^(\d*\.?\d*)(万|w|k|千)?$/);
  if (!m || !m[1] || m[1] === ".") return null;
  const k = m[2] === "万" || m[2] === "w" ? 10000 : m[2] === "k" || m[2] === "千" ? 1000 : 1;
  return parseFloat(m[1]) * k;
}

function fmtAmount(v: number) {
  if (!isFinite(v)) return "";
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: v !== 0 && Math.abs(v) < 1 ? 4 : 2 }).format(v);
}

function fmtRate(r: number) {
  if (!isFinite(r)) return "—";
  if (r < 1) return new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 4 }).format(r);
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: r >= 100 ? 2 : 4 }).format(r);
}

function day(d: string, withYear = false) {
  const [y, m, dd] = d.split("-").map(Number);
  return withYear ? `${y}年${m}月${dd}日` : `${m}月${dd}日`;
}

export default function FxView({ module }: { module: ModuleDef }) {
  const [prefs, setPrefsState] = useState<Prefs>(cachedPrefs ?? DEFAULT);
  const pair = `${prefs.from}-${prefs.to}`;
  const [table, setTable] = useState<FxTable>(cachedTable);
  const [cacheSeq, setCacheSeq] = useState(0);
  const [rateErr, setRateErr] = useState("");
  const [stale, setStale] = useState(false);
  const [loadingRate, setLoadingRate] = useState(false);
  const [editing, setEditing] = useState<{ side: "from" | "to"; text: string } | null>(null);
  const [copiedSide, setCopiedSide] = useState<"from" | "to" | null>(null);
  const copyTimer = useRef<number | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();

  const copyAmount = (side: "from" | "to", val: number) => {
    if (!isFinite(val)) return;
    const raw = String(Math.round(val * 10000) / 10000);
    navigator.clipboard?.writeText(raw).catch(() => {});
    setCopiedSide(side);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedSide(null), 1400);
  };
  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);
  const rootRef = useRef<HTMLDivElement>(null);
  // 换算区左右两栏，内容区不到 640（最小窗口）才上下排；走势图始终在下方占满宽度
  const [stackTop, setStackTop] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setStackTop(e.contentRect.width < 640));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [ready, setReady] = useState(!!cachedPrefs);

  const setPrefs = (p: Prefs) => {
    cachedPrefs = p;
    setPrefsState(p);
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void invoke("fx_prefs_set", { prefs: p }).catch(() => {}), 400);
  };

  async function refreshTable(force = false) {
    setLoadingRate(true);
    try {
      const tbl = await invoke<FxTable>("fx_table_refresh", { force });
      if (tbl?.rates && Object.keys(tbl.rates).length > 0) {
        cachedTable = tbl;
        setTable(tbl);
        setRateErr("");
        setStale(false);
      }
    } catch (e) {
      // 有本地基准汇率时不显示刺眼错误，只在完全没数据时提示
      if (cachedTable.ts === 0) setRateErr(String(e));
      setStale(true);
    } finally {
      setLoadingRate(false);
    }
  }

  useEffect(() => {
    let alive = true;
    // 1. 立即同步加载磁盘持久化缓存（<1ms）与偏好，做到首帧秒出数字与走势
    Promise.all([
      cachedPrefs ? Promise.resolve(cachedPrefs) : invoke<Prefs | null>("fx_prefs_get").catch(() => null),
      invoke<FxCacheSnapshot>("fx_cache_get").catch(() => null),
    ]).then(([p, snap]) => {
      if (!alive) return;
      if (p && CURRENCIES[p.from] && CURRENCIES[p.to]) {
        const v = { ...DEFAULT, ...p };
        cachedPrefs = v;
        setPrefsState(v);
      } else if (!cachedPrefs) {
        cachedPrefs = DEFAULT;
      }
      if (snap?.rates && Object.keys(snap.rates).length > 0) {
        cachedTable = { ts: snap.table_ts, date: snap.table_date, rates: snap.rates };
        setTable(cachedTable);
      }
      hydrateHistory(snap?.history);
      setCacheSeq((n) => n + 1);
      setReady(true);
      // 2. 后台静默无缝刷新最新全币种汇率表（30 分钟内直接命中本地不发网络）
      void refreshTable(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  const rate: PairRate | null = useMemo(() => {
    const fromTable = calcFromTable(table, prefs.from, prefs.to);
    if (fromTable) return fromTable;
    if (prefs.last && prefs.last.pair === pair) return { pair, rate: prefs.last.rate, date: prefs.last.date };
    return null;
  }, [table, prefs.from, prefs.to, prefs.last, pair]);

  const r = rate?.rate ?? NaN;
  const fromAmount = prefs.amount;
  const toAmount = prefs.amount * r;

  function swap() {
    setEditing(null);
    const next = { ...prefs, from: prefs.to, to: prefs.from, amount: isFinite(toAmount) ? Math.round(toAmount * 100) / 100 : prefs.amount };
    setPrefs(next);
  }

  function pick(side: "from" | "to", code: string) {
    setEditing(null);
    const other = side === "from" ? prefs.to : prefs.from;
    if (code === other) return swap();
    setPrefs({ ...prefs, [side]: code });
  }

  const row = (side: "from" | "to") => {
    const code = prefs[side];
    const v = side === "from" ? fromAmount : toAmount;
    const isEditing = editing?.side === side;
    const isCopied = copiedSide === side;
    return (
      <Squircle radius={14} className="group/fxrow flex h-[64px] items-center bg-bg-sub pl-[8px] pr-[8px]">
        <input
          value={isEditing ? editing.text : fmtAmount(v)}
          placeholder={rateErr ? "" : "正在换算…"}
          inputMode="decimal"
          spellCheck={false}
          aria-label={`${nameOf(code)}金额`}
          onFocus={(e) => {
            setEditing({ side, text: isFinite(v) ? String(Math.round(v * 10000) / 10000) : "" });
            requestAnimationFrame(() => e.target.select());
          }}
          onBlur={() => setEditing(null)}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          onChange={(e) => {
            const text = e.target.value;
            setEditing({ side, text });
            const n = parseAmount(text);
            if (n == null) return;
            if (side === "from") setPrefs({ ...prefs, amount: n });
            else if (isFinite(r) && r > 0) setPrefs({ ...prefs, amount: n / r });
          }}
          className="h-[48px] min-w-0 flex-1 rounded-[10px] bg-transparent px-[12px] text-[22px] font-semibold leading-[28px] tabular-nums text-text outline-none placeholder:text-[15px] placeholder:font-normal placeholder:text-text-3"
        />
        {isFinite(v) && (
          <button
            type="button"
            title={isCopied ? "已复制金额" : "复制金额"}
            aria-label="复制金额"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => copyAmount(side, v)}
            className={`mr-[2px] flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-[8px] transition-opacity duration-fast hover:bg-fill-selected ${
              isCopied ? "opacity-100 text-ok" : "opacity-0 text-text-3 hover:text-text group-hover/fxrow:opacity-100"
            }`}
          >
            {isCopied ? <Check size={14} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.8} />}
          </button>
        )}
        <CurrencyPicker value={code} onPick={(c) => pick(side, c)} />
      </Squircle>
    );
  };

  const converter = (
    // 横排：左边「1 X 等于多少 Y」，右边两行换算；左栏标签贴齐上行顶边、来源贴齐下行底边
    <section className={stackTop ? "flex flex-col gap-[24px]" : "grid grid-cols-2 items-stretch gap-[48px]"}>
      <div className="flex min-w-0 flex-col justify-between">
        <div>
      <div className="text-headline font-normal text-text-2">
        1 {nameOf(prefs.from)} 等于
      </div>
      <div className="mt-[4px] flex min-h-[48px] items-baseline gap-[10px]">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={`${pair}:${fmtRate(r)}`}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: reduced() ? 0 : 0.22, ease: EASE }}
            className="text-[40px] font-semibold leading-[48px] tracking-[-0.01em] tabular-nums text-text"
          >
            {rate ? fmtRate(r) : rateErr ? "—" : <span className="xc-shimmer inline-block h-[36px] w-[150px] translate-y-[4px] rounded-[8px] bg-fill-search" />}
          </motion.span>
        </AnimatePresence>
        <span className="text-[24px] font-semibold leading-[30px] text-text">{nameOf(prefs.to)}</span>
      </div>
        </div>
      <div className={`flex min-h-[20px] ${stackTop ? "mt-[8px]" : ""} items-center gap-[12px] text-body text-text-3`}>
        {rateErr && !rate ? (
          <span style={{ color: "var(--fail)" }}>没拿到汇率：{rateErr}</span>
        ) : (
          <>
            {rate?.date ? (
              <span>{stale ? `离线使用 ${day(rate.date)} 缓存汇率` : `${day(rate.date)} 参考汇率`}</span>
            ) : (
              <span>本地实时换算</span>
            )}
          </>
        )}
        <button
          type="button"
          onClick={() => void refreshTable(true)}
          disabled={loadingRate}
          aria-label="刷新汇率"
          title="手动刷新汇率"
          className="-ml-[4px] flex h-[24px] w-[24px] items-center justify-center rounded-full text-text-3 hover:bg-fill-selected hover:text-text-2"
        >
          <RotateCw size={12.5} className={loadingRate ? "animate-spin" : ""} />
        </button>
      </div>
      </div>
      <div className="relative flex min-w-0 flex-col gap-[8px]">
        {row("from")}
        {row("to")}
        {/* 对调：压在两行交界处正中 */}
        <motion.button
          type="button"
          onClick={swap}
          aria-label="对调两种货币"
          title="对调"
          whileTap={reduced() ? undefined : { scale: 0.9 }}
          // 居中偏移交给 motion 的 x/y：用 Tailwind 的 translate 会在点按动画后被 motion 写的 transform 覆盖，按钮就歪了
          style={{ x: "-50%", y: "-50%" }}
          className="absolute left-1/2 top-1/2 flex h-[36px] w-[36px] items-center justify-center rounded-full bg-[var(--bg)] text-accent shadow-[0_0_0_4px_var(--bg),0_0_0_4.5px_var(--line)] transition-colors duration-fast hover:bg-bg-sub"
        >
          <ArrowUpDown size={16} />
        </motion.button>
      </div>
    </section>
  );

  return (
    <PageLayout title={module.title}>
      <div ref={rootRef} className="flex flex-col gap-[48px]">
        {converter}
        <Trend from={prefs.from} to={prefs.to} range={prefs.range} onRange={(range) => setPrefs({ ...prefs, range })} ready={ready} cacheSeq={cacheSeq} />
      </div>
    </PageLayout>
  );
}

/** 选币种：旗帜 + 中文名，点开是带搜索的列表 */
function CurrencyPicker({ value, onPick }: { value: string; onPick: (c: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // 列表挂到 body 上（输入行是 Squircle，会裁掉溢出的内容），位置按按钮算
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = ref.current?.getBoundingClientRect();
      if (r) setAt({ top: r.bottom + 6, right: window.innerWidth - r.right });
    };
    place();
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !panelRef.current?.contains(t)) setOpen(false);
    };
    const onScroll = (e: Event) => {
      // 在币种下拉列表内部滚动时绝对不能关闭弹层，只有外部页面滚动才收起
      if (panelRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const close = () => setOpen(false);
    window.addEventListener("pointerdown", down);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  const list = Object.keys(CURRENCIES).filter((c) => {
    const k = q.trim();
    return !k || c.toLowerCase().includes(k.toLowerCase()) || CURRENCIES[c][0].includes(k);
  });

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => {
          setQ("");
          setOpen((o) => !o);
        }}
        className={`flex h-[40px] items-center gap-[8px] rounded-full pl-[10px] pr-[10px] text-body font-medium text-text transition-colors duration-fast hover:bg-fill-selected ${open ? "bg-fill-selected" : ""}`}
      >
        <CurrencyBadge code={value} size="md" />
        <span className="whitespace-nowrap">{nameOf(value)}</span>
        <ChevronDown size={14} className={`text-text-3 transition-transform duration-fast ${open ? "rotate-180" : ""}`} />
      </button>
      {createPortal(
      <AnimatePresence>
        {open && at && (
          <motion.div
            ref={panelRef}
            initial={reduced() ? false : { opacity: 0, scale: 0.97, y: -4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={reduced() ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, scale: 0.97, y: -4 }}
            transition={{ duration: 0.16, ease: EASE }}
            style={{ transformOrigin: "top right", top: at.top, right: at.right }}
            className="fixed z-50 w-[264px] overflow-hidden rounded-[14px] bg-[var(--bg)] shadow-[0_8px_32px_rgba(0,0,0,0.14),0_0_0_0.5px_var(--line)]"
          >
            <div className="p-[8px]">
              <div className="flex h-[32px] items-center gap-[8px] rounded-[8px] bg-fill-search px-[10px]">
                <Search size={14} className="text-text-3" />
                <input
                  autoFocus
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="搜索货币或代码"
                  spellCheck={false}
                  className="min-w-0 flex-1 bg-transparent text-body text-text outline-none placeholder:text-text-3"
                />
              </div>
            </div>
            <div className="max-h-[300px] overflow-y-auto px-[4px] pb-[4px]">
              {list.length === 0 && <div className="px-[12px] py-[10px] text-body text-text-3">没有匹配的货币</div>}
              {list.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onPick(c);
                  }}
                  className={`flex h-[36px] w-full items-center gap-[10px] rounded-[10px] px-[10px] text-left text-body transition-colors duration-fast hover:bg-fill-search ${c === value ? "text-accent" : "text-text"}`}
                >
                  <CurrencyBadge code={c} size="sm" />
                  <span className="min-w-0 flex-1 truncate">{nameOf(c)}</span>
                  <span className="tabular-nums text-text-3">{c}</span>
                </button>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>,
      document.body,
      )}
    </div>
  );
}

/** 走势：优先秒出本地/反向/长周期切片缓存，后台无缝刷新不置灰闪烁。 */
function Trend({ from, to, range, onRange, ready, cacheSeq }: { from: string; to: string; range: Range; onRange: (r: Range) => void; ready: boolean; cacheSeq: number }) {
  const key = `${from}-${to}-${range}`;
  const lookup = (k: string): { points: Point[]; fresh: boolean } | null => {
    const now = Date.now();
    const c = histCache.get(k);
    if (c && c.points.length > 1) return { points: c.points, fresh: now - c.at < HIST_TTL };
    const [f, t, rg] = k.split("-");
    const inv = histCache.get(`${t}-${f}-${rg}`);
    if (inv && inv.points.length > 1) {
      return { points: inv.points.map(([d, v]) => [d, 1 / v] as Point), fresh: now - inv.at < HIST_TTL };
    }
    // 1w / 1m 可直接从已缓存的 1y 曲线切片秒出
    if (rg === "1w" || rg === "1m") {
      const days = rg === "1w" ? 7 : 31;
      const d0 = new Date(now - days * 86400_000);
      const cut = `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, "0")}-${String(d0.getDate()).padStart(2, "0")}`;
      const yDirect = histCache.get(`${f}-${t}-1y`);
      if (yDirect) {
        const sliced = yDirect.points.filter(([d]) => d >= cut);
        if (sliced.length > 1) return { points: sliced, fresh: now - yDirect.at < HIST_TTL };
      }
      const yInv = histCache.get(`${t}-${f}-1y`);
      if (yInv) {
        const sliced = yInv.points.filter(([d]) => d >= cut).map(([d, v]) => [d, 1 / v] as Point);
        if (sliced.length > 1) return { points: sliced, fresh: now - yInv.at < HIST_TTL };
      }
    }
    return null;
  };
  const [points, setPoints] = useState<Point[] | null>(() => lookup(key)?.points ?? null);
  const [shownKey, setShownKey] = useState(key);
  const [err, setErr] = useState("");
  const seq = useRef(0);

  async function load(k: string, force = false) {
    const my = ++seq.current;
    const hit = lookup(k);
    if (hit) {
      setPoints(hit.points);
      setShownKey(k);
      setErr("");
      if (hit.fresh && !force) return;
    }
    setErr("");
    try {
      const p = await invoke<Point[]>("fx_history", { from, to, range, force });
      if (p.length > 1) {
        histCache.set(k, { at: Date.now(), points: p });
        while (histCache.size > 48) histCache.delete(histCache.keys().next().value as string);
      }
      if (my !== seq.current) return;
      setPoints(p);
      setShownKey(k);
    } catch (e) {
      if (my === seq.current && !hit) setErr(String(e));
    }
  }

  useEffect(() => {
    if (ready && from !== to) void load(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready, cacheSeq]);

  const pairChanged = !shownKey.startsWith(`${from}-${to}-`);
  // 新范围还在后台静默拉取时，图上保持原样不置灰、不闪烁
  const shownRange = (shownKey.split("-")[2] ?? range) as Range;
  const pts = points && !pairChanged ? points : null;
  const first = pts?.[0]?.[1];
  const last = pts?.[pts.length - 1]?.[1];
  const diff = first != null && last != null ? last - first : null;
  const pct = diff != null && first ? (diff / first) * 100 : null;
  const tone = diff == null || Math.abs(pct ?? 0) < 0.005 ? "flat" : diff > 0 ? "up" : "down";
  // 涨红跌绿（国内习惯）
  const color = tone === "up" ? "var(--fail)" : tone === "down" ? "var(--ok)" : "var(--text-3)";
  const sign = (v: number) => (v > 0 ? "+" : v < 0 ? "−" : "");

  return (
    <section className="min-w-0">
      <div className="flex min-h-[30px] flex-wrap items-center justify-between gap-x-[16px] gap-y-[8px]">
        <div className="flex min-h-[20px] items-baseline gap-[10px] text-body tabular-nums">
          {diff != null && pct != null ? (
            <>
              <span className="font-semibold" style={{ color }}>
                {sign(diff)}
                {fmtRate(Math.abs(diff))}
              </span>
              <span className="font-semibold" style={{ color }}>
                {sign(pct)}
                {Math.abs(pct).toFixed(2)}%
              </span>
              <span className="text-text-3">{RANGES.find((x) => x.value === shownRange)?.long}</span>
            </>
          ) : (
            <span className="text-text-3">{err ? "" : ""}</span>
          )}
        </div>
        <Segmented size="sm" items={RANGES.map(({ value, label }) => ({ value, label }))} value={range} onChange={onRange} />
      </div>
      <div className="relative mt-[8px] h-[280px]">
        <AnimatePresence initial={false}>
          {pts && pts.length > 1 ? (
            <motion.div
              key={shownKey}
              className="absolute inset-0"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduced() ? 0 : 0.24, ease: EASE }}
            >
              <Chart points={pts} color={color} range={shownRange} />
            </motion.div>
          ) : (
            <motion.div
              key="empty"
              className="absolute inset-0 flex items-center justify-center rounded-[14px] bg-fill-search"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduced() ? 0 : 0.2 }}
            >
              {err ? (
                <span className="flex items-center gap-[8px] text-body" style={{ color: "var(--fail)" }}>
                  没拿到走势：{err}
                  <button type="button" onClick={() => void load(key, true)} className="rounded-full px-[8px] py-[2px] text-accent hover:bg-fill-selected">
                    重试
                  </button>
                </span>
              ) : pts && pts.length <= 1 ? (
                <span className="text-body text-text-3">这段时间没有数据</span>
              ) : (
                <div className="xc-sweep absolute inset-0 rounded-[14px]" />
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </section>
  );
}

/** 「好看」的刻度：1、2、2.5、5 × 10^n */
function niceTicks(min: number, max: number, count = 4) {
  const span = max - min || Math.abs(max) * 0.01 || 1;
  const raw = span / count;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toPrecision(12)));
  return { lo, hi, ticks, step };
}

function Chart({ points, color, range }: { points: Point[]; color: string; range: Range }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const H = 280;
  const padL = 56;
  const padR = 8;
  const padT = 44; // 顶上留出悬停提示的位置
  const padB = 28;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const geo = useMemo(() => {
    const vals = points.map((p) => p[1]);
    const { lo, hi, ticks, step } = niceTicks(Math.min(...vals), Math.max(...vals));
    const iw = Math.max(1, w - padL - padR);
    const ih = H - padT - padB;
    const x = (i: number) => padL + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw);
    const y = (v: number) => padT + (1 - (v - lo) / (hi - lo || 1)) * ih;
    const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
    const area = `${line}L${x(points.length - 1).toFixed(1)},${padT + ih}L${x(0).toFixed(1)},${padT + ih}Z`;
    const decimals = Math.max(0, -Math.floor(Math.log10(step)));
    // 横轴取 3 个日期（两端往里收一点，不贴边）
    const xi = [0.12, 0.5, 0.88].map((f) => Math.round(f * (points.length - 1)));
    return { ticks, x, y, line, area, decimals, xi, ih };
  }, [points, w]);

  const label = (d: string) => {
    const [yy, mm, dd] = d.split("-").map(Number);
    if (range === "1w" || range === "1m") return `${mm}月${dd}日`;
    if (range === "1y") return `${yy}年${mm}月`;
    return `${yy}年`;
  };

  const onMove = (e: React.PointerEvent) => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    const iw = Math.max(1, w - padL - padR);
    const f = (e.clientX - rect.left - padL) / iw;
    setHover(Math.min(points.length - 1, Math.max(0, Math.round(f * (points.length - 1)))));
  };

  const gid = `fx-fill-${range}`;
  const hp = hover != null ? points[hover] : null;
  const end = points.length - 1;
  return (
    <div ref={ref} className="relative h-full w-full" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      {w > 0 && (
        <svg width={w} height={H} className="block overflow-visible">
          <defs>
            <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.18} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          {geo.ticks.map((t) => (
            <g key={t}>
              <line x1={padL} x2={w - padR} y1={geo.y(t)} y2={geo.y(t)} stroke="var(--line)" strokeWidth={1} />
              <text x={padL - 10} y={geo.y(t)} dy="0.35em" textAnchor="end" className="fill-[var(--text-3)] text-[11px] tabular-nums">
                {t.toFixed(geo.decimals)}
              </text>
            </g>
          ))}
          {geo.xi.map((i) => (
            <text key={i} x={geo.x(i)} y={H - 8} textAnchor="middle" className="fill-[var(--text-3)] text-[11px] tabular-nums">
              {label(points[i][0])}
            </text>
          ))}
          <path d={geo.area} fill={`url(#${gid})`} />
          <path d={geo.line} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {hp ? (
            <g>
              <line x1={geo.x(hover!)} x2={geo.x(hover!)} y1={padT} y2={padT + geo.ih} stroke="var(--text-3)" strokeWidth={1} strokeDasharray="3 3" />
              <circle cx={geo.x(hover!)} cy={geo.y(hp[1])} r={4.5} fill={color} stroke="var(--bg)" strokeWidth={2} />
            </g>
          ) : (
            <circle cx={geo.x(end)} cy={geo.y(points[end][1])} r={4} fill={color} stroke="var(--bg)" strokeWidth={2} />
          )}
        </svg>
      )}
      {hp && (
        <div
          className="pointer-events-none absolute top-0 whitespace-nowrap rounded-[8px] bg-[var(--bg)] px-[10px] py-[6px] text-body tabular-nums shadow-[0_4px_16px_rgba(0,0,0,0.12),0_0_0_0.5px_var(--line)]"
          style={{
            left: Math.min(Math.max(geo.x(hover!), padL + 60), w - padR - 60),
            transform: "translateX(-50%)",
          }}
        >
          <span className="font-semibold text-text">{fmtRate(hp[1])}</span>
          <span className="ml-[8px] text-text-3">{range === "5y" || range === "max" ? `${hp[0].slice(0, 4)}年${Number(hp[0].slice(5, 7))}月` : day(hp[0], true)}</span>
        </div>
      )}
    </div>
  );
}
