import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { resolveMotionPlacement, type MotionLayout } from '@/data/apple/motion';
import type { AppleMotion } from '@/data/apple/motionArt';

export function MotionArtwork({
  motion,
  className,
  playing = true,
  layout = 'cover',
  focalPoint,
  onNaturalAspect,
}: {
  motion: AppleMotion;
  className?: string;
  playing?: boolean;
  layout?: MotionLayout;
  focalPoint?: string;
  onNaturalAspect?: (aspect: number | null) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [url, setUrl] = useState(motion.url);
  const [ready, setReady] = useState(false);
  const [inView, setInView] = useState(true);
  const [visible, setVisible] = useState(() => (typeof document === 'undefined' ? true : !document.hidden));
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  useEffect(() => {
    setUrl(motion.url);
    setReady(false);
    setNaturalSize(null);
    onNaturalAspect?.(null);
  }, [motion.url, onNaturalAspect]);

  useEffect(() => {
    const el = video.current;
    if (!el) return;
    const retry = () => {
      if (motion.fallbackUrl && url !== motion.fallbackUrl) setUrl(motion.fallbackUrl);
    };
    el.src = url;
    el.addEventListener('error', retry, { once: true });
    return () => {
      el.removeEventListener('error', retry);
      if (el.getAttribute('src')) {
        el.removeAttribute('src');
        el.load();
      }
    };
  }, [url, motion.fallbackUrl]);

  useEffect(() => {
    const el = video.current;
    if (!el) return;
    // One call can carry several changes for the element: the last is the current one.
    const seen = new IntersectionObserver((entries) => setInView(entries[entries.length - 1]!.isIntersecting));
    seen.observe(el);
    return () => seen.disconnect();
  }, []);

  useEffect(() => {
    const parent = video.current?.parentElement;
    if (!parent || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const rect = parent.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setContainerSize({ width: rect.width, height: rect.height });
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    const el = video.current;
    if (!el) return;
    if (playing && inView && visible) void el.play().catch(() => undefined);
    else el.pause();
  }, [playing, inView, visible, url]);

  const placement = naturalSize
    ? resolveMotionPlacement({
        videoWidth: naturalSize.width,
        videoHeight: naturalSize.height,
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
        layout,
        focalPoint,
      })
    : null;

  const videoStyle: CSSProperties = placement?.preserveCenteredBox
    ? {
        width: 'auto',
        height: '100%',
        maxWidth: 'none',
        aspectRatio: String(placement.naturalAspect),
        left: '50%',
        right: 'auto',
        transform: 'translateX(-50%)',
        objectFit: placement.objectFit,
        objectPosition: placement.objectPosition,
        maskImage: 'linear-gradient(90deg, transparent 0%, #000 18%, #000 82%, transparent 100%)',
        WebkitMaskImage: 'linear-gradient(90deg, transparent 0%, #000 18%, #000 82%, transparent 100%)',
      }
    : {
        objectFit: placement?.objectFit ?? 'cover',
        objectPosition: placement?.objectPosition ?? focalPoint ?? (layout === 'apple-hero' ? '50% 22%' : '50% 50%'),
      };

  const syncNaturalSize = (el: HTMLVideoElement) => {
    if (el.videoWidth > 0 && el.videoHeight > 0) {
      setNaturalSize((prev) =>
        prev && prev.width === el.videoWidth && prev.height === el.videoHeight
          ? prev
          : { width: el.videoWidth, height: el.videoHeight },
      );
      onNaturalAspect?.(el.videoWidth / el.videoHeight);
    }
  };

  return (
    <video
      ref={video}
      className={className}
      style={videoStyle}
      data-ready={ready || undefined}
      muted
      loop
      playsInline
      // Not just play(): setting a source (hls.attachMedia, after this) restarts the load, and
      // autoplay would start the clip again even after it was paused out of view.
      autoPlay={playing && inView}
      disablePictureInPicture
      aria-hidden="true"
      onLoadedMetadata={(e) => syncNaturalSize(e.currentTarget)}
      onResize={(e) => syncNaturalSize(e.currentTarget)}
      onPlaying={(e) => {
        syncNaturalSize(e.currentTarget);
        setReady(true);
      }}
    />
  );
}
