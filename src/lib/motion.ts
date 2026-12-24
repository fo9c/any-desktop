// 从 tokens.css 读取动效令牌，供 motion 使用（motion 需要数值，不能直接吃 CSS 变量）。
function readVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function ms(name: string): number {
  return parseFloat(readVar(name)) / 1000;
}

function bezier(name: string): [number, number, number, number] {
  const m = readVar(name).match(/cubic-bezier\(([^)]+)\)/);
  const nums = m ? m[1].split(",").map((n) => parseFloat(n)) : [0.2, 0, 0, 1];
  return nums as [number, number, number, number];
}

export const motionTokens = {
  get fast() {
    return { duration: ms("--dur-fast"), ease: bezier("--ease") };
  },
  get mid() {
    return { duration: ms("--dur-mid"), ease: bezier("--ease") };
  },
};

/** 由四个控制点构造一个 cubic-bezier 缓动函数：输入 0..1 的时间比例，输出 0..1 的进度比例。 */
function cubicBezierEase(p1x: number, p1y: number, p2x: number, p2y: number) {
  const A = (a1: number, a2: number) => 1.0 - 3.0 * a2 + 3.0 * a1;
  const B = (a1: number, a2: number) => 3.0 * a2 - 6.0 * a1;
  const C = (a1: number) => 3.0 * a1;
  const calc = (t: number, a1: number, a2: number) => ((A(a1, a2) * t + B(a1, a2)) * t + C(a1)) * t;
  const slope = (t: number, a1: number, a2: number) => 3.0 * A(a1, a2) * t * t + 2.0 * B(a1, a2) * t + C(a1);
  function tForX(x: number) {
    let t = x;
    for (let i = 0; i < 8; i++) {
      const dx = calc(t, p1x, p2x) - x;
      if (Math.abs(dx) < 1e-6) return t;
      const d = slope(t, p1x, p2x);
      if (Math.abs(d) < 1e-6) break;
      t -= dx / d;
    }
    return t;
  }
  return (x: number) => calc(tForX(x), p1y, p2y);
}

/** 用 tokens.css 里的 --ease 曲线，按 --dur-mid（250ms）手动给 scrollTop 做平滑动画（点击轨道跳转用）。 */
export function smoothScrollTo(el: HTMLElement, targetTop: number) {
  const [x1, y1, x2, y2] = bezier("--ease");
  const ease = cubicBezierEase(x1, y1, x2, y2);
  const duration = ms("--dur-mid") * 1000;
  const start = el.scrollTop;
  const change = targetTop - start;
  if (Math.abs(change) < 1) return;
  const startTime = performance.now();
  function step(now: number) {
    const t = Math.min((now - startTime) / duration, 1);
    el.scrollTop = start + change * ease(t);
    if (t < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}
