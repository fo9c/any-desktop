// 授权码的 payload 组装与输入校验（移植自网页工具 license-core.mjs 的 prepareLicense）。签名与验签在 Rust 端。
import { invoke } from "@tauri-apps/api/core";

export type LicenseKind = "credits" | "software";

export interface PrepareInput {
  kind: LicenseKind;
  amount?: string;
  days?: string | number;
  expiresAt: string | number | Date;
  deviceId?: string;
}

export interface Payload {
  v: 1;
  jti: string;
  iat: number;
  exp: number;
  iss: string;
  amt?: number;
  max?: number;
  kind?: "software";
  days?: number;
  deviceId?: string;
}

export interface Issued {
  code: string;
  kind: LicenseKind;
  payload: Payload;
}

export interface Verified {
  kind: LicenseKind;
  payload: Payload;
  expired: boolean;
}

export const DEVICE_RE = /^WO-(MAC|WIN)-1-[A-F0-9]{64}$/;
export const normalizeDevice = (s: string) => s.replace(/\s/g, "").toUpperCase();

export function prepareLicense(input: PrepareInput, now = Date.now()): { prefix: string; payload: Payload } {
  const exp = new Date(input.expiresAt).getTime();
  if (!Number.isSafeInteger(exp) || exp <= now) throw new Error("兑换截止时间必须晚于当前时间");
  const common = { v: 1 as const, jti: crypto.randomUUID(), iat: now, exp, iss: "jingyu-ai" };
  if (input.kind === "credits") {
    const raw = String(input.amount ?? "").trim();
    if (!/^-?\d+(?:\.\d{1,6})?$/.test(raw)) throw new Error("积分须为非零数，正数充值、负数扣减，最多 6 位小数");
    const amt = Math.round(Number(raw) * 1e6);
    if (!Number.isSafeInteger(amt) || amt === 0) throw new Error("积分额度超出允许范围");
    return { prefix: "WHALE-L1", payload: { ...common, amt, max: 1 } };
  }
  const days = Number(input.days);
  if (!Number.isSafeInteger(days) || days < 1 || days > 36500) throw new Error("授权天数须为 1–36500 的整数");
  const deviceId = normalizeDevice(String(input.deviceId ?? ""));
  if (!DEVICE_RE.test(deviceId)) throw new Error("请填写完整的 Mac 或 Windows 本机 ID");
  return { prefix: "WHALE-A1", payload: { ...common, kind: "software", days, deviceId } };
}

const b64url = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
};

/** 签发一张码：签名的是 payload JSON 字节，签发后再用 Rust 验签一遍。 */
export async function issue(input: PrepareInput): Promise<Issued> {
  const { prefix, payload } = prepareLicense(input);
  const json = JSON.stringify(payload);
  const signature = await invoke<string>("license_sign", { payloadJson: json });
  const code = `${prefix}.${b64url(json)}.${signature}`;
  await verifyCode(code);
  return { code, kind: input.kind, payload };
}

export function verifyCode(code: string): Promise<Verified> {
  return invoke<Verified>("license_verify", { code });
}

export const formatDate = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

/** datetime-local 控件用的本地时间字符串（现在 + 若干小时）。 */
export function expiryAfterHours(hours: number): string {
  const d = new Date(Date.now() + hours * 3600000);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

export const creditsText = (amt: number) => `${amt / 1e6} 积分`;
