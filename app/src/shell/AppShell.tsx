import { Home, Search, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useDiscordPresence } from '@/playback/discordPresence';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { PrefetchLink } from '@/components/PrefetchLink';
import { config } from '@/config';
import { isMobileBrowser } from '@/lib/platform';
import { queryClient } from '@/lib/queryClient';
import { desktop } from '@/desktop';
import { useGlobalSearch } from '@/state/search';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { startConfigSync } from '@/desktopConfigSync';
import { useDesktopPlaybackSync } from '@/desktopPlaybackSync';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { Banner, bannerButtonClass } from './Banner';
import { MobileTopBar } from './MobileTopBar';
import { PlayerBar } from './PlayerBar';
import { SidePanel } from './SidePanel';
import { Sidebar } from './Sidebar';
import { WindowControls } from './WindowControls';
import { AddSongsToPlaylistDialog } from './AddSongsToPlaylistDialog';
import { AudioPipelineDialog } from './AudioPipelineDialog';
import { AutomixOverviewDialog } from './AutomixOverviewDialog';
import { CreatePlaylistDialog } from './CreatePlaylistDialog';
import { useBatchEditTagsStore, useEditTagsStore, useReenrichAlbumStore } from './metadataDialogStore';
import { SongInfoDialog } from './SongInfoDialog';
import { SoftwareUpdateHost } from './UpdateDialog';
import { Toaster } from '@/components/Toaster';
import { FullScreenPlayer } from './fullScreenLoader';
import { useRouteMemoryAndScroll } from './navigationMemory';

const LazyEditTagsDialog = lazy(() => import('./EditTagsDialog').then((m) => ({ default: m.EditTagsDialog })));
const LazyReenrichAlbumDialog = lazy(() =>
  import('./ReenrichAlbumDialog').then((m) => ({ default: m.ReenrichAlbumDialog })),
);
const LazyBatchEditTagsDialog = lazy(() =>
  import('./BatchEditTagsDialog').then((m) => ({ default: m.BatchEditTagsDialog })),
);

function LazyMetadataDialogHost() {
  const hasEdit = useEditTagsStore((s) => Boolean(s.track));
  const hasReenrich = useReenrichAlbumStore((s) => Boolean(s.target));
  const hasBatchEdit = useBatchEditTagsStore((s) => Boolean(s.tracks?.length));
  return (
    <>
      {hasEdit && (
        <Suspense fallback={null}>
          <LazyEditTagsDialog />
        </Suspense>
      )}
      {hasReenrich && (
        <Suspense fallback={null}>
          <LazyReenrichAlbumDialog />
        </Suspense>
      )}
      {hasBatchEdit && (
        <Suspense fallback={null}>
          <LazyBatchEditTagsDialog />
        </Suspense>
      )}
    </>
  );
}

const mobile = isMobileBrowser();

/**
 * The app frame (report §1): glass sidebar, the scrolling page, the floating
 * player pill, the side panel, and the bottom band when there is one.
 */
/** Separate component so phase changes do not re-render the shell or active page. */
function FullScreenHost() {
  const mounted = useUi((s) => s.fullScreenPhase !== 'closed');
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <FullScreenPlayer />
    </Suspense>
  );
}

function TopSearchBar() {
  const navigate = useNavigate();
  const location = useLocation();
  const query = useGlobalSearch((s) => s.query);
  const setQuery = useGlobalSearch((s) => s.setQuery);
  const clear = useGlobalSearch((s) => s.clear);

  return (
    <div className="pointer-events-none fixed top-2 right-0 left-(--web-navigation-width) z-[calc(var(--z-web-chrome)+1)] flex justify-center px-28 max-sm:hidden">
      <div
        className="pointer-events-auto flex items-center gap-2"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <button
          type="button"
          onClick={() => {
            clear();
            if (location.pathname !== '/home') navigate('/home');
          }}
          aria-label="Home"
          title="Home"
          className="grid size-9 shrink-0 place-items-center rounded-full border border-white/12 bg-quinary text-secondary transition-colors hover:bg-quaternary hover:text-primary"
        >
          <Home size={16} />
        </button>
        <div className="flex h-9 w-[min(460px,42vw)] max-w-[460px] items-center gap-2 rounded-full border border-white/14 bg-quinary px-3.5 transition-colors focus-within:border-white/35 focus-within:bg-quaternary">
          <Search size={15} className="shrink-0 text-secondary" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => {
              const next = e.target.value;
              setQuery(next);
              if (next.trim() && location.pathname !== '/home') {
                navigate('/home');
              }
            }}
            placeholder="What do you want to play?"
            aria-label="What do you want to play?"
            className="min-w-0 flex-1 appearance-none border-0 bg-transparent type-callout text-primary outline-none placeholder:text-tertiary"
          />
          {query && (
            <button
              type="button"
              onClick={clear}
              aria-label="Clear search"
              className="grid size-5 shrink-0 place-items-center rounded-full text-secondary hover:bg-white/12 hover:text-primary"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function AppShell() {
  const navigate = useNavigate();
  useKeyboardShortcuts();
  useDiscordPresence();
  // Desktop app: mirror settings into the user's Music folder config file.
  useEffect(() => startConfigSync(), []);
  // Refresh local library queries when a background scan completes (e.g. Sync on launch).
  useEffect(
    () =>
      desktop?.library?.onScanProgress((p) => {
        if (p.phase === 'done') {
          void queryClient.invalidateQueries({ queryKey: ['music'] });
        }
      }),
    [],
  );
  useEffect(
    () =>
      desktop?.library?.onDurationUpdated?.(() => {
        void queryClient.invalidateQueries({ queryKey: ['music'] });
      }),
    [],
  );
  useEffect(
    () =>
      desktop?.library?.onSourceCleared?.(({ removedIds }) => {
        const removedSet = new Set(removedIds);
        const state = usePlayer.getState();
        if (state.nowPlaying?.videoId && removedSet.has(state.nowPlaying.videoId)) {
          if (state.status === 'playing' || state.status === 'loading' || state.status === 'buffering') {
            state.togglePlay();
          }
          const remainingQueue = state.queue.filter((e) => !removedSet.has(e.track.videoId));
          usePlayer.setState({
            nowPlaying: null,
            queue: remainingQueue,
            index: -1,
            status: 'idle',
          });
        } else if (removedSet.size > 0 && state.queue.some((e) => removedSet.has(e.track.videoId))) {
          const currentEntry = state.queue[state.index];
          const remainingQueue = state.queue.filter((e) => !removedSet.has(e.track.videoId));
          const nextIdx = currentEntry ? remainingQueue.indexOf(currentEntry) : -1;
          usePlayer.setState({ queue: remainingQueue, index: nextIdx });
        }
        void queryClient.invalidateQueries({ queryKey: ['music'] });
        void queryClient.invalidateQueries({ queryKey: ['audio-features'] });
      }),
    [],
  );
  // Desktop app: persist & restore last played track + timestamp (local or YouTube account).
  useDesktopPlaybackSync(navigate);
  const bannerDismissed = useUi((s) => s.installBannerDismissed);
  const dismissBanner = useUi((s) => s.dismissInstallBanner);
  const fullScreen = useUi((s) => s.fullScreen);
  const [fullScreenMounted, setFullScreenMounted] = useState(fullScreen);
  if (fullScreen && !fullScreenMounted) setFullScreenMounted(true);
  useEffect(() => { if (!fullScreen) setFullScreenMounted(false); }, [fullScreen]);


  const scrollRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useRouteMemoryAndScroll(scrollRef, contentRef);

  // Scale and dim the underlying page imperatively while the full-screen player or a modal is open.
  const canvasRef = useRef<HTMLDivElement>(null);
  const depthRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const apply = (phase: string, modalDepth: number) => {
      const canvas = canvasRef.current;
      const depth = depthRef.current;
      if (!canvas || !depth) return;
      const pushedBack = phase === 'open' || modalDepth > 0;
      const depthActive = phase !== 'closed' || modalDepth > 0;
      canvas.classList.toggle('bg-black', depthActive);
      depth.style.transition = pushedBack
        ? 'transform 0.48s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.36s ease-out'
        : 'transform 0.42s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.32s ease-out';
      depth.style.transform = pushedBack ? 'translate3d(0, 0, 0) scale(0.92)' : 'translate3d(0, 0, 0) scale(1)';
      depth.style.opacity = pushedBack ? '0.55' : '1';
      depth.style.borderRadius = depthActive ? '22px' : '0px';
    };
    const init = useUi.getState();
    apply(init.fullScreenPhase, init.modalDepth);
    return useUi.subscribe((s, prev) => {
      if (s.fullScreenPhase !== prev.fullScreenPhase || s.modalDepth !== prev.modalDepth) {
        apply(s.fullScreenPhase, s.modalDepth);
      }
    });
  }, []);

  let banner = null;
  if (mobile) {
    banner = (
      <Banner
        title="Breve Music is designed for desktop."
        detail="Use the desktop app to index and stream your local or rclone library."
        action={
          <PrefetchLink className={bannerButtonClass} to="/settings/sources">
            Sources
          </PrefetchLink>
        }
      />
    );
  }

  return (
    <div className="grid h-full grid-rows-[minmax(0,1fr)_auto]">
      {/* Frameless window drag region for the desktop app. */}
      {config.desktop && (
        <div
          className="fixed inset-x-0 top-0 z-(--z-web-chrome) h-8"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        />
      )}
      <WindowControls />
      <TopSearchBar />
      <div ref={canvasRef} className="relative min-h-0 overflow-hidden">
        <div
          ref={depthRef}
          className="absolute inset-0 origin-center overflow-hidden bg-page [contain:strict]"
          style={{
            transform: 'translate3d(0, 0, 0) scale(1)',
            opacity: 1,
            borderRadius: '0px',
            willChange: 'transform, opacity',
          }}
        >
          <Sidebar />
          <MobileTopBar />
          <main
            ref={scrollRef}
            id="scrollable-page"
            className="absolute inset-0 overflow-x-hidden overflow-y-auto overscroll-contain pt-10 pl-(--web-navigation-width) will-change-[scroll-position] [contain:strict] [scrollbar-gutter:stable] data-tint:bg-(--page-tint) data-tint:transition-[background-color] data-tint:duration-300 data-tint:ease-in max-sm:pt-(--mobile-top-bar-height) max-sm:pl-0"
          >
            <div ref={contentRef} className="min-h-full pb-[calc(var(--player-pill-height)+var(--player-bottom-offset)+40px)]">
              <Outlet />
            </div>
          </main>
          {/* Fade page tint out into the app background as it approaches and passes under the sidebar. */}
          <div
            className="pointer-events-none absolute inset-y-0 left-0 z-(--z-default) w-(--web-navigation-width) bg-[linear-gradient(90deg_in_oklab,var(--pageBG)_0%,var(--pageBG)_12%,color-mix(in_oklab,var(--pageBG)_99.0%,transparent)_17.5%,color-mix(in_oklab,var(--pageBG)_96.2%,transparent)_23.0%,color-mix(in_oklab,var(--pageBG)_91.6%,transparent)_28.5%,color-mix(in_oklab,var(--pageBG)_85.4%,transparent)_34.0%,color-mix(in_oklab,var(--pageBG)_77.8%,transparent)_39.5%,color-mix(in_oklab,var(--pageBG)_69.1%,transparent)_45.0%,color-mix(in_oklab,var(--pageBG)_59.8%,transparent)_50.5%,color-mix(in_oklab,var(--pageBG)_50.0%,transparent)_56.0%,color-mix(in_oklab,var(--pageBG)_40.2%,transparent)_61.5%,color-mix(in_oklab,var(--pageBG)_30.9%,transparent)_67.0%,color-mix(in_oklab,var(--pageBG)_22.2%,transparent)_72.5%,color-mix(in_oklab,var(--pageBG)_14.6%,transparent)_78.0%,color-mix(in_oklab,var(--pageBG)_8.4%,transparent)_83.5%,color-mix(in_oklab,var(--pageBG)_3.8%,transparent)_89.0%,color-mix(in_oklab,var(--pageBG)_1.0%,transparent)_94.5%,transparent_100%)] max-sm:hidden"
            aria-hidden="true"
          />
          <SidePanel />
        </div>
        <PlayerBar />
      </div>
      {banner}
<FullScreenHost />
      <AudioPipelineDialog />
      <AutomixOverviewDialog />
      <SongInfoDialog />
      <LazyMetadataDialogHost />
      <CreatePlaylistDialog />
      <AddSongsToPlaylistDialog />
      {config.desktop && <SoftwareUpdateHost />}
      <Toaster />
    </div>
  );
}








