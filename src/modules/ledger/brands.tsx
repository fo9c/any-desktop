// 社交账号的平台标志：按平台名自动认出品牌，用 simple-icons 收录的官方图形和品牌色（全部本地，不联网）。
// Google 用官方四色「G」；黑色标志（Apple、抖音、X…）跟随文字色，深色模式下也清楚。
import {
  siAlipay,
  siApple,
  siBaidu,
  siBilibili,
  siDiscord,
  siDouban,
  siFacebook,
  siGithub,
  siInstagram,
  siKuaishou,
  siLine,
  siNeteasecloudmusic,
  siPaypal,
  siQq,
  siSinaweibo,
  siSteam,
  siTaobao,
  siTelegram,
  siTiktok,
  siWechat,
  siWhatsapp,
  siX,
  siXiaohongshu,
  siZhihu,
} from "simple-icons";

type Glyph = { path: string; hex: string };
export interface Brand {
  /** 认平台名用的写法（小写、去空格后比较） */
  names: string[];
  icon: Glyph | "google";
}

const GOOGLE_BLUE = "4285F4";

const BRANDS: Brand[] = [
  { names: ["微信", "wechat", "weixin"], icon: siWechat },
  { names: ["qq"], icon: siQq },
  { names: ["微博", "新浪微博", "weibo"], icon: siSinaweibo },
  { names: ["支付宝", "alipay"], icon: siAlipay },
  { names: ["淘宝", "taobao", "天猫"], icon: siTaobao },
  { names: ["抖音", "douyin", "tiktok"], icon: siTiktok },
  { names: ["小红书", "xiaohongshu", "rednote"], icon: siXiaohongshu },
  { names: ["知乎", "zhihu"], icon: siZhihu },
  { names: ["b站", "哔哩哔哩", "bilibili"], icon: siBilibili },
  { names: ["快手", "kuaishou"], icon: siKuaishou },
  { names: ["豆瓣", "douban"], icon: siDouban },
  { names: ["网易云音乐", "网易云"], icon: siNeteasecloudmusic },
  { names: ["百度", "baidu"], icon: siBaidu },
  { names: ["apple", "appleid", "苹果"], icon: siApple },
  { names: ["google", "谷歌"], icon: "google" },
  { names: ["telegram", "电报"], icon: siTelegram },
  { names: ["discord"], icon: siDiscord },
  { names: ["x", "twitter", "推特"], icon: siX },
  { names: ["github"], icon: siGithub },
  { names: ["steam"], icon: siSteam },
  { names: ["line"], icon: siLine },
  { names: ["whatsapp"], icon: siWhatsapp },
  { names: ["facebook", "脸书"], icon: siFacebook },
  { names: ["instagram", "ins"], icon: siInstagram },
  { names: ["paypal"], icon: siPaypal },
];

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, "");

/** 平台名 → 品牌；先完全相同，再看是否以某个写法开头（如「微信小号」） */
export function brandOf(platform: string | undefined): Brand | undefined {
  const p = norm(platform ?? "");
  if (!p) return undefined;
  return BRANDS.find((b) => b.names.includes(p)) ?? BRANDS.find((b) => b.names.some((n) => n.length > 1 && p.startsWith(n)));
}

function isDark(hex: string) {
  const n = parseInt(hex, 16);
  return 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255) < 60;
}

/** 品牌色：用于圆环、连线、小圆点 */
export function brandColor(b: Brand) {
  const hex = b.icon === "google" ? GOOGLE_BLUE : b.icon.hex;
  return isDark(hex) ? "var(--text)" : `#${hex}`;
}

/** 品牌图形，size 为边长；24 网格内居中，放进圆环里光学上是正的 */
export function BrandMark({ brand, size }: { brand: Brand; size: number }) {
  if (brand.icon === "google")
    return (
      <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden>
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
      </svg>
    );
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} style={{ color: brandColor(brand) }} aria-hidden>
      <path d={brand.icon.path} fill="currentColor" />
    </svg>
  );
}
