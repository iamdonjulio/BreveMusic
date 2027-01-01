import { useEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react';

interface ScrollingTextProps {
  children: ReactNode;
  text?: string;
  className?: string;
  /** When true, smoothly marquees automatically whenever text overflows (pausing on hover/focus). */
  auto?: boolean;
}

/**
 * Single-line text label that truncates with ellipsis at rest, exposes a native
 * `title` tooltip, shows a subtle right-edge fade mask while scrolling, and on
 * hover or focus-within (~500ms delay) — or automatically when `auto` is true —
 * smoothly scrolls horizontally if `scrollWidth > clientWidth` (respecting `prefers-reduced-motion`).
 */
export function ScrollingText({ children, text, className = '', auto = false }: ScrollingTextProps) {
  const outerRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const [offsetPx, setOffsetPx] = useState(0);
  const [durationSec, setDurationSec] = useState(2);
  const [hoveredOrFocused, setHoveredOrFocused] = useState(false);
  const delayTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = () => {
    if (delayTimer.current) {
      clearTimeout(delayTimer.current);
      delayTimer.current = null;
    }
    if (resetTimer.current) {
      clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
  };

  useEffect(() => clearTimers, []);

  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const measure = () => {
      setOverflowing(inner.scrollWidth > outer.clientWidth + 2);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    return () => observer.disconnect();
  }, [text, children]);

  useEffect(() => {
    if (!auto) return;
    clearTimers();
    if (hoveredOrFocused) {
      setScrolling(false);
      setOffsetPx(0);
      return;
    }
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const overflow = inner.scrollWidth - outer.clientWidth;
    if (overflow <= 2) return;

    const secs = Math.min(8, Math.max(2.2, overflow / 32));
    const cycle = () => {
      delayTimer.current = setTimeout(() => {
        setDurationSec(secs);
        setOffsetPx(overflow + 8);
        setScrolling(true);
        resetTimer.current = setTimeout(() => {
          setScrolling(false);
          setOffsetPx(0);
          cycle();
        }, secs * 1000 + 1200);
      }, 1400);
    };
    cycle();
    return clearTimers;
  }, [auto, hoveredOrFocused, overflowing, text]);

  const tooltip = text ?? (typeof children === 'string' ? children : undefined);

  const startScroll = () => {
    setHoveredOrFocused(true);
    if (auto) return;
    clearTimers();
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const overflow = inner.scrollWidth - outer.clientWidth;
    if (overflow <= 2) {
      setOverflowing(false);
      return;
    }
    setOverflowing(true);

    const secs = Math.min(6, Math.max(1.2, overflow / 40));
    delayTimer.current = setTimeout(() => {
      setDurationSec(secs);
      setOffsetPx(overflow + 8);
      setScrolling(true);
      resetTimer.current = setTimeout(() => {
        setScrolling(false);
        setOffsetPx(0);
      }, secs * 1000 + 850);
    }, 500);
  };

  const stopScroll = () => {
    setHoveredOrFocused(false);
    if (auto) return;
    clearTimers();
    setScrolling(false);
    setOffsetPx(0);
  };

  const onBlur = (e: FocusEvent<HTMLSpanElement>) => {
    if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return;
    stopScroll();
  };

  const maskStyle =
    scrolling && overflowing
      ? {
          maskImage: 'linear-gradient(to right, black calc(100% - 20px), transparent)',
          WebkitMaskImage: 'linear-gradient(to right, black calc(100% - 20px), transparent)',
        }
      : undefined;

  return (
    <span
      ref={outerRef}
      title={tooltip}
      onMouseEnter={startScroll}
      onMouseLeave={stopScroll}
      onFocus={startScroll}
      onBlur={onBlur}
      style={maskStyle}
      className={`block w-full min-w-0 overflow-hidden whitespace-nowrap ${className}`}
    >
      <span
        ref={innerRef}
        className={`inline-block whitespace-nowrap align-bottom will-change-transform ${
          scrolling ? '' : 'max-w-full overflow-hidden text-ellipsis'
        }`}
        style={
          scrolling && offsetPx > 0
            ? {
                transform: `translateX(-${offsetPx}px)`,
                transition: `transform ${durationSec}s linear`,
              }
            : {
                transform: 'translateX(0px)',
                transition: 'transform 150ms ease-out',
              }
        }
      >
        {children}
      </span>
    </span>
  );
}
