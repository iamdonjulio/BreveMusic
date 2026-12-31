import { useEffect, useRef, useState, type ReactNode } from 'react';

interface ScrollingTextProps {
  children: ReactNode;
  text?: string;
  className?: string;
}

/**
 * Single-line text label that truncates with ellipsis at rest, exposes a native
 * `title` tooltip, and on hover (~300ms delay) smoothly scrolls horizontally if
 * `scrollWidth > clientWidth` (respecting `prefers-reduced-motion`).
 */
export function ScrollingText({ children, text, className = '' }: ScrollingTextProps) {
  const outerRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const [scrolling, setScrolling] = useState(false);
  const [offsetPx, setOffsetPx] = useState(0);
  const [durationSec, setDurationSec] = useState(2);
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

  const tooltip = text ?? (typeof children === 'string' ? children : undefined);

  const onMouseEnter = () => {
    clearTimers();
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const overflow = inner.scrollWidth - outer.clientWidth;
    if (overflow <= 2) return;

    const secs = Math.min(6, Math.max(1.2, overflow / 40));
    delayTimer.current = setTimeout(() => {
      setDurationSec(secs);
      setOffsetPx(overflow + 8);
      setScrolling(true);
      resetTimer.current = setTimeout(() => {
        setScrolling(false);
        setOffsetPx(0);
      }, secs * 1000 + 850);
    }, 300);
  };

  const onMouseLeave = () => {
    clearTimers();
    setScrolling(false);
    setOffsetPx(0);
  };

  return (
    <span
      ref={outerRef}
      title={tooltip}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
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
