// 特殊摆放组件：只守外框（DESIGN.md §7），用户于 2026-11-15 指定
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { AnimatePresence, motion, useAnimationControls, useReducedMotion } from "motion/react";
import { Apple, Check, Coins, KeyRound, Loader2, Monitor, ShieldCheck } from "lucide-react";
import { PageLayout } from "../../ui";
import { useOnPageActivate } from "../../lib/pageActive";
import type { ModuleDef } from "../../core/types";
import {
  DEVICE_RE,
  expiryAfterHours,
  formatDate,
  issue,
  normalizeDevice,
  verifyCode,
  type Issued,
  type LicenseKind,
  type Verified,
} from "./lib";
import Segmented from "./Segmented";
import Ticket, { PasteSlot } from "./Ticket";

type Mode = LicenseKind | "verify";
type Direction = "credit" | "debit";

const inputBase =
  "h-[40px] w-full rounded-[10px] bg-fill-search px-3 text-body text-text outline-none transition-shadow duration-[150ms] placeholder:text-text-3 focus:shadow-[0_0_0_3px_rgba(10,132,255,.25)]";
const inputErr = "shadow-[0_0_0_1px_rgba(255,69,58,.6)]";

/** 胶囊选项：选中=反色（黑白）。 */
function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`h-[30px] shrink-0 rounded-full px-3 text-body font-medium transition-[background-color,color] duration-[150ms] ${
        on ? "bg-text text-bg" : "bg-fill-search text-text hover:[background-image:linear-gradient(var(--fill-selected),var(--fill-selected))]"
      }`}
    >
      {children}
    </button>
  );
}

/** 参数行：标签列 72px，行高固定 40，控件在行内垂直居中，不撑高。 */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <div className="flex items-center text-body font-medium text-text-2" style={{ height: 40 }}>{label}</div>
      <div className="flex min-w-0 items-center" style={{ height: 40 }}>{children}</div>
    </>
  );
}

function TextButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="text-body font-medium text-accent transition-opacity duration-[150ms] active:opacity-50" style={{ fontSize: 13 }}>
      {children}
    </button>
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const decimalsOf = (s: string) => (s.includes(".") ? s.split(".")[1].length : 0);

const DAY_PRESETS = ["1", "7", "30", "365"];
const EXP_PRESETS: { key: string; hours: number; label: string }[] = [
  { key: "10", hours: 10, label: "10 小时" },
  { key: "24", hours: 24, label: "1 天" },
  { key: "168", hours: 168, label: "7 天" },
  { key: "720", hours: 720, label: "30 天" },
];

type VerifyState =
  | { status: "idle" }
  | { status: "ok" | "expired"; verified: Verified };

const CODE_RE = /WHALE-[A-Za-z0-9_.\-]+/;

export default function LicenseView({ module }: { module: ModuleDef }) {
  const [mode, setMode] = useState<Mode>("software");

  // 各模式的表单与结果都保留在内存
  const [deviceId, setDeviceId] = useState("");
  const [daysPreset, setDaysPreset] = useState("30");
  const [customDays, setCustomDays] = useState("");
  const [direction, setDirection] = useState<Direction>("credit");
  const [amount, setAmount] = useState("1000");
  const [expPreset, setExpPreset] = useState<Record<LicenseKind, string>>({ software: "10", credits: "10" });
  const [expiry, setExpiry] = useState<Record<LicenseKind, string>>(() => ({ software: expiryAfterHours(10), credits: expiryAfterHours(10) }));
  const [results, setResults] = useState<Record<LicenseKind, Issued | null>>({ software: null, credits: null });
  const [stampKeys, setStampKeys] = useState<Record<LicenseKind, number>>({ software: 0, credits: 0 });
  const [busy, setBusy] = useState(false);
  const [sweepKey, setSweepKey] = useState(0);
  const [btnErr, setBtnErr] = useState<{ text: string; fields: string[] } | null>(null);
  const [textAnim, setTextAnim] = useState(false);
  const reduced = !!useReducedMotion();
  const btnShake = useAnimationControls();
  const animRaf = useRef(0);
  const deviceRef = useRef("");
  /** 设备栏文字动画的最终文本；动画中校验/签发以它为准 */
  const targetRef = useRef("");
  deviceRef.current = deviceId;
  const [btnOk, setBtnOk] = useState(false);
  const btnPulse = useAnimationControls();

  const [verifiedCode, setVerifiedCode] = useState("");
  const [vstate, setVstate] = useState<VerifyState>({ status: "idle" });
  const [revealKey, setRevealKey] = useState(0);
  const [slotShake, setSlotShake] = useState(0);
  const [clipHint, setClipHint] = useState<string | null>(null);
  const verifySeq = useRef(0);
  const hintTimer = useRef(0);
  const verifyBtnShake = useAnimationControls();

  const kind: LicenseKind = mode === "credits" ? "credits" : "software";

  // ---- 派生：表单有效性 ----
  const normDevice = normalizeDevice(deviceId);
  const deviceOk = DEVICE_RE.test(normDevice);
  const daysStr = daysPreset === "custom" ? customDays : daysPreset;
  const daysNum = Number(daysStr);
  const daysOk = daysStr.trim() !== "" && Number.isSafeInteger(daysNum) && daysNum >= 1 && daysNum <= 36500;
  const amountTrim = amount.trim();
  const micros = Math.round(Number(amountTrim) * 1e6);
  const amountOk = /^\d+(?:\.\d{1,6})?$/.test(amountTrim) && Number.isSafeInteger(micros) && micros > 0;
  const expStr = expiry[kind];
  const expMs = new Date(expStr).getTime();
  const expOk = expPreset[kind] !== "custom" || (Number.isFinite(expMs) && expMs > Date.now());
  const bad = (f: string) => !!btnErr?.fields.includes(f);

  /** 点击签发时的校验：返回出问题的字段和按钮上显示的短句（取第一个）。 */
  function validate(dev: string): { text: string; fields: string[] } | null {
    const items: [string, string][] = [];
    if (mode === "software") {
      if (!DEVICE_RE.test(normalizeDevice(dev))) items.push(["device", "设备 ID 不完整"]);
      if (!daysOk) items.push(["days", "请选择有效时长"]);
    } else if (!amountOk) items.push(["amount", "积分额度无效"]);
    if (!expOk) items.push(["exp", "截止时间需晚于现在"]);
    return items.length ? { text: items[0][1], fields: items.map((i) => i[0]) } : null;
  }

  const signedAmount = direction === "debit" ? `-${amountTrim}` : amountTrim;
  const dec = decimalsOf(amountTrim);
  const creditsValue = (amountOk ? micros / 1e6 : 0) * (direction === "debit" ? -1 : 1);
  const buttonText = mode === "software" ? "签发激活码" : direction === "debit" ? "签发扣减码" : "签发兑换码";

  const result = mode === "verify" ? null : results[mode];

  // ---- 修改任一字段：清空当前模式的结果 ----
  function touch(k: LicenseKind) {
    setResults((r) => (r[k] ? { ...r, [k]: null } : r));
    setBtnErr(null);
    setBtnOk(false);
  }
  const edit = (k: LicenseKind, fn: () => void) => { fn(); touch(k); };

  function pickExp(key: string) {
    edit(kind, () => {
      setExpPreset((p) => ({ ...p, [kind]: key }));
      const h = EXP_PRESETS.find((x) => x.key === key)?.hours;
      if (h) setExpiry((x) => ({ ...x, [kind]: expiryAfterHours(h) }));
    });
  }

  async function readClip(): Promise<string> {
    try {
      return ((await readText()) ?? "").trim();
    } catch {
      return "";
    }
  }

  /** 设备栏文字动画：fill 从左到右逐字出现 360ms；clear 从末尾逐字删除 240ms；期间只读。 */
  const runText = useCallback((mode: "fill" | "clear", to: string, from: string, onDone?: () => void) => {
    cancelAnimationFrame(animRaf.current);
    targetRef.current = mode === "fill" ? to : "";
    const finish = () => {
      setDeviceId(mode === "fill" ? to : "");
      setTextAnim(false);
      onDone?.();
    };
    const n = mode === "fill" ? to.length : from.length;
    if (reduced || n === 0) return finish();
    const total = mode === "fill" ? 360 : 240;
    setTextAnim(true);
    const t0 = performance.now();
    const tick = (now: number) => {
      const k = Math.min(n, Math.floor(((now - t0) / total) * n));
      if (k >= n) return finish();
      setDeviceId(mode === "fill" ? to.slice(0, k) : from.slice(0, n - k));
      animRaf.current = requestAnimationFrame(tick);
    };
    animRaf.current = requestAnimationFrame(tick);
  }, [reduced]);
  useEffect(() => () => cancelAnimationFrame(animRaf.current), []);

  function fillDevice(text: string) {
    touch("software");
    if (deviceRef.current) setDeviceId("");
    runText("fill", text, "");
  }
  function clearDevice() {
    touch("software");
    runText("clear", "", deviceRef.current);
  }
  const resetLocal = useCallback(async () => {
    try {
      const id = await invoke<string>("license_local_device_id");
      if (deviceRef.current === id) return;
      setResults((r) => (r.software ? { ...r, software: null } : r));
      setBtnErr(null);
      setDeviceId("");
      deviceRef.current = "";
      runText("fill", id, "");
    } catch {
      /* 读取失败：保持现状，用户可手动粘贴 */
    }
  }, [runText]);
  useEffect(() => { void resetLocal(); }, [resetLocal]);
  useOnPageActivate(() => { void resetLocal(); });

  async function submitIssue() {
    if (mode === "verify" || busy || btnOk) return;
    // 动画还在播：立即完成，并以目标值为准
    let dev = deviceId;
    if (textAnim) {
      cancelAnimationFrame(animRaf.current);
      dev = targetRef.current;
      deviceRef.current = dev;
      setDeviceId(dev);
      setTextAnim(false);
    }
    const problem = validate(dev);
    if (problem) {
      setBtnErr(problem);
      void btnShake.start({ x: [0, -6, 6, -4, 4, 0], transition: { duration: 0.32 } });
      return;
    }
    const k = mode;
    // 预设截止时间在签发时刻重新计算，保证晚于当前时间
    let exp = expiry[k];
    const h = EXP_PRESETS.find((x) => x.key === expPreset[k])?.hours;
    if (h) {
      exp = expiryAfterHours(h);
      setExpiry((x) => ({ ...x, [k]: exp }));
    }
    setBusy(true);
    try {
      const [item] = await Promise.all([
        issue({ kind: k, days: daysStr, amount: signedAmount, deviceId: dev, expiresAt: new Date(exp).toISOString() }),
        sleep(300),
      ]);
      setResults((r) => ({ ...r, [k]: item }));
      setStampKeys((s) => ({ ...s, [k]: s[k] + 1 }));
      try {
        try {
          await writeText(item.code);
        } catch {
          await navigator.clipboard.writeText(item.code);
        }
        setBtnOk(true);
      } catch {
        setBtnErr({ text: "复制失败", fields: [] });
        void btnShake.start({ x: [0, -6, 6, -4, 4, 0], transition: { duration: 0.32 } });
      }
    } catch (e) {
      const msg = String(e).replace(/^Error:\s*/, "");
      setBtnErr({ text: msg.includes("未配置签发私钥") ? "未配置签发私钥" : "签发失败", fields: [] });
      void btnShake.start({ x: [0, -6, 6, -4, 4, 0], transition: { duration: 0.32 } });
    } finally {
      setBusy(false);
    }
  }

  // ---- 验签：读剪贴板 → license_verify → 结果（无人为等待） ----
  /** manual=false：进入验签/页面激活时的静默尝试，失败回到空白票据位；manual=true：点击触发，失败抖动并临时提示。 */
  async function tryVerify(manual: boolean) {
    const seq = ++verifySeq.current;
    const m = (await readClip()).match(CODE_RE);
    let res: Verified | null = null;
    let err = "剪贴板里没有授权码";
    if (m) {
      if (m[0] === verifiedCode && vstate.status !== "idle") return; // 与上次相同：保持当前结果
      try {
        res = await verifyCode(m[0]);
      } catch (e) {
        err = String(e).replace(/^Error:\s*/, "");
      }
    }
    if (seq !== verifySeq.current) return;
    if (res && m) {
      setVerifiedCode(m[0]);
      setRevealKey((k) => k + 1);
      setVstate({ status: res.expired ? "expired" : "ok", verified: res });
      setClipHint(null);
      return;
    }
    if (!manual) {
      setVstate({ status: "idle" });
      setVerifiedCode("");
      return;
    }
    setClipHint(err.length > 16 ? `${err.slice(0, 15)}…` : err);
    window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setClipHint(null), 2000);
    if (vstate.status === "idle") setSlotShake((k) => k + 1);
    else void verifyBtnShake.start({ x: [0, -6, 6, -4, 4, 0], transition: { duration: 0.32 } });
  }
  useEffect(() => () => window.clearTimeout(hintTimer.current), []);
  useOnPageActivate(() => { if (mode === "verify") void tryVerify(false); });

  // ---- 票据数据 ----
  let ticket: ReactNode;
  if (mode === "verify") {
    if (vstate.status === "ok" || vstate.status === "expired") {
      const { verified } = vstate;
      const p = verified.payload;
      const expired = vstate.status === "expired";
      const amt = (p.amt ?? 0) / 1e6;
      ticket = (
        <motion.div
          role="button"
          tabIndex={0}
          animate={verifyBtnShake}
          onClick={() => void tryVerify(true)}
          className="group relative cursor-pointer"
        >
        <Ticket
          key={revealKey}
          reveal
          kind={verified.kind}
          value={verified.kind === "software" ? p.days ?? 0 : amt}
          decimals={decimalsOf(String(Math.abs(amt)))}
          device={p.deviceId ?? ""}
          exp={p.exp}
          code={verifiedCode}
          stamp={{ expired }}
          dim={expired}
        />
          {/* 点击票据 = 粘贴新的授权码；悬停给出提示，读取失败时显示原因 */}
          <div
            className={`pointer-events-none absolute left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full ${clipHint ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
            style={{ bottom: -32, padding: "4px 10px", fontSize: 12, fontWeight: 500, background: "var(--fill-search)", color: clipHint ? "var(--fail)" : "var(--text-2)", transition: "opacity 240ms var(--ease), color 150ms var(--ease)" }}
          >
            {clipHint ?? "点击粘贴新的授权码"}
          </div>
        </motion.div>
      );
    } else {
      ticket = (
        <PasteSlot
          phase="idle"
          hint={clipHint}
          shakeKey={slotShake}
          onClick={() => void tryVerify(true)}
        />
      );
    }
  } else {
    ticket = (
      <Ticket
        kind={mode}
        value={mode === "software" ? (daysOk ? daysNum : 0) : creditsValue}
        decimals={dec}
        device={mode === "software" ? normDevice || deviceId.trim() : ""}
        exp={Number.isFinite(expMs) ? expMs : null}
        code={result?.code ?? null}
        stamp={result ? {} : null}
        decode
        stampKey={stampKeys[mode]}
        sweepKey={sweepKey}
      />
    );
  }

  const devicePlatform = /^WO-MAC-/.test(normDevice) ? "Mac" : /^WO-WIN-/.test(normDevice) ? "Windows" : "";

  return (
    <PageLayout title={module.title}>
      <div>
        <Segmented
          id="license-mode"
          value={mode}
          onChange={(m) => {
            if (m === mode) return;
            setMode(m);
            setBtnErr(null);
            setBtnOk(false);
            setSweepKey((k) => k + 1);
            if (m === "software") void resetLocal();
            if (m === "verify") void tryVerify(false);
          }}
          items={[
            { value: "software", label: "软件激活", icon: KeyRound },
            { value: "credits", label: "积分", icon: Coins },
            { value: "verify", label: "验签", icon: ShieldCheck },
          ]}
        />

        <div className="mt-6">{ticket}</div>

        {mode !== "verify" ? (
          <>
            {/* 参数行 */}
            <div className="grid" style={{ marginTop: 32, gridTemplateColumns: "72px minmax(0,1fr)", columnGap: 16, rowGap: 20 }}>
              {mode === "software" ? (
                <>
                  <Row label="设备">
                    <div className="relative w-full">
                      <input
                        className={`${inputBase} font-mono ${bad("device") ? inputErr : ""}`}
                        style={{ fontSize: 13, paddingRight: 136 }}
                        value={deviceId}
                        readOnly={textAnim}
                        placeholder="粘贴 WO-MAC-1-… 或 WO-WIN-1-…"
                        spellCheck={false}
                        autoComplete="off"
                        onChange={(e) => edit("software", () => { targetRef.current = e.target.value; setDeviceId(e.target.value); })}
                      />
                      <div className="absolute inset-y-0 right-3 flex items-center" style={{ gap: 8 }}>
                        {deviceOk && (
                          <span className="flex items-center gap-1 text-caption text-text-2" style={{ fontWeight: 500 }}>
                            <Check size={14} strokeWidth={2.5} color="var(--ok)" />
                            {devicePlatform === "Mac" ? <Apple size={12} /> : <Monitor size={12} />}
                            {devicePlatform}
                          </span>
                        )}
                                                  <motion.span
                            key={deviceId === "" ? "paste" : "clear"}
                            initial={{ opacity: 0, y: 4 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.12 }}
                            className="flex"
                          >
                            {deviceId === "" ? (
                              <TextButton onClick={() => { if (!textAnim) void readClip().then((t) => { if (t) fillDevice(t); }); }}>粘贴</TextButton>
                            ) : (
                              <TextButton onClick={() => { if (!textAnim) clearDevice(); }}>清除</TextButton>
                            )}
                          </motion.span>
                      </div>
                    </div>
                  </Row>
                  <Row label="时长">
                    <div className="flex items-center gap-2">
                      {DAY_PRESETS.map((d) => (
                        <Chip key={d} on={daysPreset === d} onClick={() => edit("software", () => setDaysPreset(d))}>{d} 天</Chip>
                      ))}
                      <Chip on={daysPreset === "custom"} onClick={() => edit("software", () => setDaysPreset("custom"))}>自定义</Chip>
                      <AnimatePresence initial={false}>
                        {daysPreset === "custom" && (
                          <motion.div
                            key="custom-days"
                            initial={{ width: 0, opacity: 0 }}
                            animate={{ width: 96, opacity: 1 }}
                            exit={{ width: 0, opacity: 0 }}
                            transition={{ duration: 0.2, ease: [0.2, 0, 0, 1] }}
                            style={{ overflow: "hidden", padding: 3, margin: -3 }}
                          >
                            <input
                              autoFocus
                              type="number"
                              min={1}
                              max={36500}
                              step={1}
                              className={`${inputBase} tabular-nums ${bad("days") ? inputErr : ""}`}
                              style={{ height: 30, width: 90 }}
                              value={customDays}
                              placeholder="天数"
                              onChange={(e) => edit("software", () => setCustomDays(e.target.value))}
                            />
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  </Row>
                </>
              ) : (
                <>
                  <Row label="额度">
                    <div className="flex items-center gap-2">
                      <input
                        className={`${inputBase} tabular-nums ${bad("amount") ? inputErr : ""}`}
                        style={{ width: 200, fontSize: 15 }}
                        value={amount}
                        inputMode="decimal"
                        autoComplete="off"
                        placeholder="正数"
                        onChange={(e) => edit("credits", () => setAmount(e.target.value))}
                      />
                      {["100", "500", "1000"].map((v) => (
                        <Chip key={v} on={amountOk && micros === Number(v) * 1e6} onClick={() => edit("credits", () => setAmount(v))}>
                          {Number(v).toLocaleString("en-US")}
                        </Chip>
                      ))}
                    </div>
                  </Row>
                  <Row label="方向">
                    <Segmented
                      id="license-direction"
                      size="sm"
                      value={direction}
                      onChange={(d) => edit("credits", () => { setDirection(d); setSweepKey((k) => k + 1); })}
                      items={[{ value: "credit", label: "充值" }, { value: "debit", label: "扣减" }]}
                    />
                  </Row>
                </>
              )}
              <Row label="截止">
                <div className="flex items-center gap-2">
                  {EXP_PRESETS.map((p) => (
                    <Chip key={p.key} on={expPreset[kind] === p.key} onClick={() => pickExp(p.key)}>{p.label}</Chip>
                  ))}
                  <Chip on={expPreset[kind] === "custom"} onClick={() => edit(kind, () => setExpPreset((x) => ({ ...x, [kind]: "custom" })))}>自定义</Chip>
                  <AnimatePresence initial={false}>
                    {expPreset[kind] === "custom" && (
                      <motion.div
                        key="custom-exp"
                        initial={{ width: 0, opacity: 0 }}
                        animate={{ width: 200, opacity: 1 }}
                        exit={{ width: 0, opacity: 0 }}
                        transition={{ duration: 0.2, ease: [0.2, 0, 0, 1] }}
                        style={{ overflow: "hidden", padding: 3, margin: -3 }}
                      >
                        <input
                          type="datetime-local"
                          className={`${inputBase} tabular-nums ${bad("exp") ? inputErr : ""}`}
                          style={{ height: 30, width: 194 }}
                          value={expStr}
                          onChange={(e) => edit(kind, () => setExpiry((x) => ({ ...x, [kind]: e.target.value })))}
                        />
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </Row>
            </div>

            {/* 操作区 */}
            <div style={{ marginTop: 28 }}>
              <motion.div animate={btnShake}>
                <motion.div animate={btnPulse}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void submitIssue()}
                    onPointerLeave={() => { setBtnErr(null); setBtnOk(false); }}
                    className={`license-btn ${btnErr ? "is-err" : btnOk ? "is-ok" : ""} flex h-[44px] w-full items-center justify-center gap-2 rounded-[12px] text-[15px] font-semibold disabled:cursor-default`}
                  >
                    {/* 文字位置固定：加载圈和对勾绝对定位在文字左侧，不推动文字；也不做文字淡入，
                        避免 WebKit 在文字移位时残留旧帧造成重影。 */}
                    <span className="relative inline-flex items-center">
                      {busy && !btnErr && !btnOk && <Loader2 size={16} className="absolute right-full animate-spin" style={{ marginRight: 8 }} />}
                      {btnOk && !btnErr && <Check size={16} strokeWidth={2.5} className="absolute right-full" style={{ marginRight: 8 }} />}
                      {btnErr ? btnErr.text : btnOk ? "已签发并复制" : buttonText}
                    </span>
                  </button>
                </motion.div>
              </motion.div>
            </div>
          </>
        ) : (
          <>
            {(vstate.status === "ok" || vstate.status === "expired") && (
              <div style={{ marginTop: 48 }}>
                <div className="flex flex-col text-body" style={{ gap: 10 }}>
                  {[
                    <Detail key="jti" i={0} k="编号" mono v={vstate.verified.payload.jti} />,
                    <Detail key="iss" i={1} k="签发方" v={String(vstate.verified.payload.iss)} />,
                    <Detail key="iat" i={2} k="签发时间" v={formatDate(vstate.verified.payload.iat)} />,
                    <Detail key="exp" i={3} k="兑换截止" v={formatDate(vstate.verified.payload.exp)} />,
                    ...(vstate.verified.kind === "software"
                      ? [<Detail key="dev" i={4} k="设备" mono v={vstate.verified.payload.deviceId ?? "无设备绑定信息"} />]
                      : []),
                  ]}
                </div>
                <motion.div
                  className="text-caption text-text-3"
                  style={{ marginTop: 16, fontWeight: 400, fontSize: 11 }}
                  initial={reduced ? false : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.25, delay: reduced ? 0 : 0.2 + 5 * 0.04, ease: [0.2, 0, 0, 1] }}
                >
                  验签只判断内容和截止时间，无法判断是否已在平台兑换。
                </motion.div>
              </div>
            )}

          </>
        )}
      </div>
    </PageLayout>
  );
}

function Detail({ k, v, mono, i }: { k: string; v: string; mono?: boolean; i: number }) {
  const reduced = !!useReducedMotion();
  return (
    <motion.div
      className="grid"
      style={{ gridTemplateColumns: "72px minmax(0,1fr)", columnGap: 16, fontSize: 13 }}
      initial={reduced ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, delay: reduced ? 0 : 0.2 + i * 0.04, ease: [0.2, 0, 0, 1] }}
    >
      <div className="text-text-2">{k}</div>
      <div className={`min-w-0 select-text break-all text-text ${mono ? "font-mono" : ""}`}>{v}</div>
    </motion.div>
  );
}
