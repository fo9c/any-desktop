// 常用网站的平台标志，一律用官方图形：
// - Google 用官方四色「G」（Google 登录按钮里的标准路径）；
// - YouTube 用官方红底白三角；
// - 其余用 simple-icons 收录的官方标志路径和官方品牌色；黑色标志（X、GitHub、维基百科）跟随文字色，深色模式下也清楚。
import { siBaidu, siBilibili, siGithub, siTelegram, siWikipedia, siX, siYoutube } from "simple-icons";

type Icon = { path: string; hex: string };
const MONO: Record<string, Icon> = {
  github: siGithub,
  x: siX,
  telegram: siTelegram,
  wikipedia: siWikipedia,
  baidu: siBaidu,
  bilibili: siBilibili,
};

function isDark(hex: string): boolean {
  const n = parseInt(hex, 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 60;
}

function GoogleG({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 48 48" width={size} height={size} className="shrink-0" aria-hidden>
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

function YouTubeMark({ size }: { size: number }) {
  // 官方图形：红色圆角播放框 + 白色三角（三角垫在镂空处下面）
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} className="shrink-0" aria-hidden>
      <path d="M9.5 8.5v7l6.3-3.5z" fill="#fff" />
      <path d={siYoutube.path} fill={`#${siYoutube.hex}`} />
    </svg>
  );
}

/** 平台标志，size 为边长。 */
export function SiteLogo({ id, size = 18 }: { id: string; size?: number }) {
  if (id === "google") return <GoogleG size={size} />;
  if (id === "youtube") return <YouTubeMark size={size} />;
  const ic = MONO[id];
  if (!ic) return null;
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} className="shrink-0" style={{ color: isDark(ic.hex) ? "var(--text)" : `#${ic.hex}` }} aria-hidden>
      <path d={ic.path} fill="currentColor" />
    </svg>
  );
}
