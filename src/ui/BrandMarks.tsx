// 平台标识（自绘矢量，单色，跟随 currentColor），用在采集的最近列表、设置的账号授权里。
// 只作为「这条来自哪个平台」的识别符号，按界面图标的尺寸和粗细绘制，不使用官方配色。

interface MarkProps {
  size?: number;
  className?: string;
}

/** X：一粗一细两笔交叉 */
export function XMark({ size = 14, className }: MarkProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label="X" className={className} fill="currentColor">
      <path d="M3.2 3h5.3l12.3 18h-5.3z" />
      <path d="M20.6 3h-2.2l-5.6 6.4 1.2 1.7zM3.4 21h2.2l5.9-6.8-1.2-1.7z" />
    </svg>
  );
}

/** 哔哩哔哩：带两根天线的小电视，里面两只眼睛 */
export function BiliMark({ size = 14, className }: MarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-label="哔哩哔哩"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M7.5 3l2.6 3.2M16.5 3l-2.6 3.2" />
      <rect x="2.6" y="6.4" width="18.8" height="14" rx="3.6" />
      <path d="M8.6 11.6v2.6M15.4 11.6v2.6" />
    </svg>
  );
}

/** 抖音：一个音符（竖杆 + 右上弯钩 + 左下圆头） */
export function DouyinMark({ size = 14, className }: MarkProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label="抖音" className={className} fill="currentColor">
      <path d="M13.6 2.5h3.3c.3 2.3 1.8 3.9 4.1 4.1v3.2c-1.5 0-2.9-.5-4.1-1.3v6.7a6.2 6.2 0 1 1-6.2-6.2v3.3a2.9 2.9 0 1 0 2.9 2.9z" />
    </svg>
  );
}

/** YouTube：圆角横向屏幕，中间镂空一个播放三角 */
export function YouTubeMark({ size = 14, className }: MarkProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label="YouTube" className={className} fill="currentColor">
      <path
        fillRule="evenodd"
        d="M7 4.6h10c2.65 0 4.8 2.15 4.8 4.8v5.2c0 2.65-2.15 4.8-4.8 4.8H7c-2.65 0-4.8-2.15-4.8-4.8V9.4C2.2 6.75 4.35 4.6 7 4.6zm2.9 4.15v6.5l5.6-3.25z"
      />
    </svg>
  );
}
