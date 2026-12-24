import { useEffect, useRef, useState } from "react";
import { smoothScrollTo } from "../lib/motion";
import { useScrollContainer } from "../lib/scrollContainer";

interface OverlayScrollbarProps {
  /** 距窗口顶部的像素数 */
  top: number;
  /** 距窗口底边的像素数 */
  bottom: number;
}

const THUMB_MIN_HEIGHT = 32;
const WIDTH_NORMAL = 6;
const WIDTH_ACTIVE = 10;
const HIT_ZONE_WIDTH = 16;
const TRACK_WIDTH = 14;
const HIDE_DELAY_MS = 1000;
const FADE_IN_MS = 120;
const FADE_OUT_MS = 300;

function metrics(el: HTMLElement) {
  const scrollTop = el.scrollTop;
  const scrollHeight = el.scrollHeight;
  const clientHeight = el.clientHeight;
  return {
    scrollTop,
    scrollHeight,
    clientHeight,
    maxScroll: scrollHeight - clientHeight,
  };
}

/** 叠加在窗口上的自定义滚动条（内容区滚动容器原生滚动，系统滚动条已隐藏）。原生回弹越界时滑块限制在轨道内。 */
export default function OverlayScrollbar({
  top,
  bottom,
}: OverlayScrollbarProps) {
  const scrollEl = useScrollContainer();
  const railRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);

  const [hasOverflow, setHasOverflow] = useState(false);
  const [hovering, setHovering] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [scrolling, setScrolling] = useState(false);

  const hideTimerRef = useRef<number | null>(null);
  const dragStartRef = useRef<{ pointerY: number; scrollTop: number } | null>(
    null,
  );

  const widened = hovering || dragging;
  const visible = hasOverflow && (scrolling || hovering || dragging);

  function recompute() {
    const rail = railRef.current;
    const thumb = thumbRef.current;
    if (!rail || !thumb || !scrollEl) return;
    const { scrollTop, scrollHeight, clientHeight, maxScroll } =
      metrics(scrollEl);
    const overflow = maxScroll > 1;
    setHasOverflow(overflow);
    if (!overflow) return;
    const trackHeight = rail.clientHeight;
    const thumbHeight = Math.max(
      THUMB_MIN_HEIGHT,
      (clientHeight / scrollHeight) * trackHeight,
    );
    const maxTop = trackHeight - thumbHeight;
    // 原生回弹时 scrollTop 可能短暂越界：直接夹在轨道内，不做压缩
    const ratio = Math.min(Math.max(scrollTop / maxScroll, 0), 1);
    const thumbTop = maxTop * ratio;
    thumb.style.height = `${thumbHeight}px`;
    thumb.style.transform = `translateX(-50%) translateY(${thumbTop}px)`;
  }

  useEffect(() => {
    function onScroll() {
      recompute();
      setScrolling(true);
      if (hideTimerRef.current != null)
        window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = window.setTimeout(
        () => setScrolling(false),
        HIDE_DELAY_MS,
      );
    }

    if (!scrollEl) return;
    let raf = 0;
    const scheduleRecompute = () => {
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          recompute();
        });
      }
    };
    recompute();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });

    const ro = new ResizeObserver(scheduleRecompute);
    ro.observe(scrollEl);
    if (scrollEl.firstElementChild) ro.observe(scrollEl.firstElementChild);

    return () => {
      scrollEl.removeEventListener("scroll", onScroll);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
      if (hideTimerRef.current != null)
        window.clearTimeout(hideTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollEl]);

  useEffect(() => {
    if (!dragging || !scrollEl) return;
    const el = scrollEl;
    function onMove(e: PointerEvent) {
      const rail = railRef.current;
      const thumb = thumbRef.current;
      const start = dragStartRef.current;
      if (!rail || !thumb || !start) return;
      const { maxScroll } = metrics(el);
      const trackHeight = rail.clientHeight;
      const thumbHeight = thumb.getBoundingClientRect().height;
      const maxTop = trackHeight - thumbHeight;
      const deltaY = e.clientY - start.pointerY;
      const deltaScroll = maxTop > 0 ? (deltaY / maxTop) * maxScroll : 0;
      el.scrollTop = Math.min(
        Math.max(start.scrollTop + deltaScroll, 0),
        maxScroll,
      );
    }
    function onUp() {
      setDragging(false);
      dragStartRef.current = null;
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [dragging, scrollEl]);

  function onThumbPointerDown(e: React.PointerEvent) {
    e.stopPropagation();
    if (!scrollEl) return;
    dragStartRef.current = {
      pointerY: e.clientY,
      scrollTop: scrollEl.scrollTop,
    };
    setDragging(true);
  }

  function onTrackClick(e: React.MouseEvent) {
    const rail = railRef.current;
    const thumb = thumbRef.current;
    if (!rail || !thumb || !scrollEl) return;
    if (e.target === thumb) return;
    const { maxScroll } = metrics(scrollEl);
    const railRect = rail.getBoundingClientRect();
    const thumbHeight = thumb.getBoundingClientRect().height;
    const trackHeight = rail.clientHeight;
    const maxTop = trackHeight - thumbHeight;
    const clickY = e.clientY - railRect.top - thumbHeight / 2;
    const targetTop = Math.min(Math.max(clickY, 0), maxTop);
    const targetScroll = maxTop > 0 ? (targetTop / maxTop) * maxScroll : 0;
    smoothScrollTo(scrollEl, targetScroll);
  }

  return (
    <div
      ref={railRef}
      className="fixed z-30"
      style={{
        top,
        bottom,
        right: 3,
        width: HIT_ZONE_WIDTH,
        pointerEvents: hasOverflow ? "auto" : "none",
      }}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onClick={onTrackClick}
    >
      <div
        className="absolute inset-y-0"
        style={{ right: 0, width: TRACK_WIDTH }}
      >
        <div
          className="absolute inset-0 rounded-full"
          style={{
            background: "var(--scrollbar-track)",
            opacity: widened ? 1 : 0,
            transition: `opacity 150ms var(--ease)`,
          }}
        />
        <div
          ref={thumbRef}
          onPointerDown={onThumbPointerDown}
          className="absolute rounded-full"
          style={{
            left: "50%",
            transform: "translateX(-50%)",
            width: widened ? WIDTH_ACTIVE : WIDTH_NORMAL,
            top: 0,
            background: widened
              ? "var(--scrollbar-thumb-active)"
              : "var(--scrollbar-thumb)",
            opacity: visible ? 1 : 0,
            transition: `width 150ms var(--ease), background-color 150ms var(--ease), opacity ${
              visible ? FADE_IN_MS : FADE_OUT_MS
            }ms linear`,
          }}
        />
      </div>
    </div>
  );
}
