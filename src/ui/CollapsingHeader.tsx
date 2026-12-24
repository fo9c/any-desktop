import { useEffect, useRef } from "react";
import { useHeaderCollapseState } from "../lib/headerCollapse";
import { useScrollContainer } from "../lib/scrollContainer";

const HEADER_HEIGHT = 52;
const EFFECT_HEIGHT = 80;
const RAMP = 40;

// 渐进模糊：4 层 backdrop-filter，越强的模糊越集中在顶部
const BLUR_LAYERS: { blur: number; mask: string }[] = [
  { blur: 1, mask: "linear-gradient(to bottom, #000 0%, #000 60%, transparent 100%)" },
  { blur: 3, mask: "linear-gradient(to bottom, #000 0%, #000 45%, transparent 80%)" },
  { blur: 8, mask: "linear-gradient(to bottom, #000 0%, #000 30%, transparent 60%)" },
  { blur: 16, mask: "linear-gradient(to bottom, #000 0%, #000 15%, transparent 40%)" },
];

/** 顶栏：fixed，left 236、right 0、top 0，可交互/拖动高 52。下方 80px 效果层（渐进模糊 + 颜色渐变）随滚动连续淡入。 */
export default function CollapsingHeader() {
  const { titleEl, title } = useHeaderCollapseState();
  const scrollEl = useScrollContainer();
  const effectRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const effect = effectRef.current;
    const small = titleRef.current;
    if (!scrollEl || !effect || !small) return;
    let raf = 0;

    function update() {
      raf = 0;
      if (!scrollEl || !effect || !small) return;
      const scrollTop = scrollEl.scrollTop;
      let threshold = 0;
      if (titleEl && titleEl.isConnected) {
        const titleBottom = titleEl.getBoundingClientRect().bottom - scrollEl.getBoundingClientRect().top + scrollTop;
        threshold = titleBottom - HEADER_HEIGHT;
      }
      const p = Math.min(Math.max((scrollTop - threshold) / RAMP, 0), 1);
      effect.style.opacity = String(p);
      small.style.opacity = String(p);
      small.style.transform = `translateY(${(1 - p) * 4}px)`;
    }
    function schedule() {
      if (!raf) raf = requestAnimationFrame(update);
    }

    update();
    scrollEl.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(scrollEl);
    if (scrollEl.firstElementChild) ro.observe(scrollEl.firstElementChild);
    if (titleEl) ro.observe(titleEl);
    // 页面切换动画结束后标题位置会有几像素位移，再补算一次
    const t = window.setTimeout(schedule, 300);
    return () => {
      scrollEl.removeEventListener("scroll", schedule);
      ro.disconnect();
      window.clearTimeout(t);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [scrollEl, titleEl]);

  return (
    <div
      data-tauri-drag-region
      className="fixed z-20 flex h-[52px] items-center justify-center"
      style={{ left: 236, right: 0, top: 0 }}
    >
      <div
        ref={effectRef}
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0"
        style={{ height: EFFECT_HEIGHT, opacity: 0 }}
      >
        {BLUR_LAYERS.map((l) => (
          <div
            key={l.blur}
            className="absolute inset-0"
            style={{
              height: EFFECT_HEIGHT,
              backdropFilter: `blur(${l.blur}px)`,
              WebkitBackdropFilter: `blur(${l.blur}px)`,
              maskImage: l.mask,
              WebkitMaskImage: l.mask,
            }}
          />
        ))}
        <div
          className="absolute inset-0"
          style={{
            height: EFFECT_HEIGHT,
            background:
              "linear-gradient(to bottom, rgb(var(--bg-rgb) / 0.72) 0%, rgb(var(--bg-rgb) / 0.45) 50%, rgb(var(--bg-rgb) / 0) 100%)",
          }}
        />
      </div>
      <span
        ref={titleRef}
        data-tauri-drag-region
        className="relative text-text"
        style={{ fontSize: "13px", fontWeight: 600, opacity: 0, transform: "translateY(4px)" }}
      >
        {title}
      </span>
    </div>
  );
}
