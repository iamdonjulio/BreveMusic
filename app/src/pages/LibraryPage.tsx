import { useQuery } from '@tanstack/react-query';
import { Activity, CheckSquare, Plus, Square, Tag, Wrench } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useParams } from 'react-router';
import { PageHeader } from '@/components/PageHeader';
import { desktop } from '@/desktop';
import { queryClient } from '@/lib/queryClient';
import { openCreatePlaylist } from '@/shell/CreatePlaylistDialog';
import { openBatchEditTags } from '@/shell/metadataDialogStore';
import { CircleLockup, SquareLockup, VideoLockup } from '@/components/music/Lockups';
import { EmptyState, LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { isLibrarySection, LIBRARY_SECTIONS } from '@/data/music/library';
import { useLibrary, useYouTubeReady } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { PlainSkeleton } from '@/skeletons/PageSkeletons';
import { toast } from '@/state/toast';
import { seeAllGrid, seeAllTracks } from './pageStyles';

function isBrokenOrUntagged(t: Track): boolean {
  const albumName = t.album?.name?.trim() ?? '';
  const artistName = t.artists[0]?.name?.trim() ?? '';
  return (
    !albumName ||
    /^(unknown album|unknown)$/i.test(albumName) ||
    !artistName ||
    /^(unknown artist|unknown)$/i.test(artistName) ||
    !t.thumbnail ||
    !t.durationSec ||
    t.durationSec < 55
  );
}

/** Asks for the next page when [target] scrolls into view. */
function useLoadMore(onVisible: (() => void) | null) {
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = target.current;
    if (!node || !onVisible) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && onVisible(), {
      rootMargin: '600px 0px',
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [onVisible]);
  return target;
}

/** A library section (prompt §5.3): Recently Played, Artists, Albums, Songs, Made for You, All Playlists. */
export default function LibraryPage() {
  const section = useParams().section ?? '';
  const { missing } = useYouTubeReady();
  const library = useLibrary(isLibrarySection(section) ? section : 'playlists');
  const [filterMissing, setFilterMissing] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [fixingDuration, setFixingDuration] = useState(false);
  const [audiometaProgress, setAudiometaProgress] = useState<{ done: number; total: number } | null>(null);

  const { data: audiometaConfig } = useQuery({
    queryKey: ['audiometa', 'config'],
    queryFn: () => desktop?.audiometa?.getConfig?.() ?? { configured: false },
    enabled: Boolean(desktop?.audiometa?.getConfig),
    staleTime: 30_000,
  });
  const loadMore = useLoadMore(
    library.hasNextPage && !library.isFetchingNextPage && !library.isFetchNextPageError
      ? () => void library.fetchNextPage()
      : null,
  );

  const grid = library.data?.pages.flatMap((page) => page.data.grid) ?? [];
  const tracks = library.data?.pages.flatMap((page) => page.data.tracks) ?? [];

  const brokenTracks = useMemo(
    () => (section === 'songs' ? tracks.filter(isBrokenOrUntagged) : []),
    [section, tracks],
  );
  const visibleTracks = section === 'songs' && filterMissing ? brokenTracks : tracks;
  const selectedTracks = useMemo(
    () => visibleTracks.filter((t) => selectedIds.has(t.videoId)),
    [visibleTracks, selectedIds],
  );

  if (!isLibrarySection(section)) return <Navigate to="/home" replace />;
  const title = LIBRARY_SECTIONS[section].title;
  if (missing) return <NeedsExtension what="your library" />;
  if (library.isError && !library.data) return <LoadError error={library.error} onRetry={() => void library.refetch()} />;
  if (!library.data) return <PlainSkeleton />;

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleFixDurations = async () => {
    if (!desktop?.library?.remeasureDuration || selectedTracks.length === 0) return;
    setFixingDuration(true);
    let fixed = 0;
    try {
      for (const t of selectedTracks) {
        const res = await desktop.library.remeasureDuration(t.videoId);
        if (res) fixed += 1;
      }
      await queryClient.invalidateQueries({ queryKey: ['music'] });
      toast(`Re-measured duration for ${fixed} of ${selectedTracks.length} songs`);
    } finally {
      setFixingDuration(false);
    }
  };

  const handleBatchAudiometa = async () => {
    if (!desktop?.audiometa?.batchEnrich || selectedTracks.length === 0) return;
    const ids = selectedTracks.slice(0, 50).map((t) => t.videoId);
    setAudiometaProgress({ done: 0, total: ids.length });
    const unsub = desktop.audiometa.onProgress((p) => setAudiometaProgress(p));
    try {
      const res = await desktop.audiometa.batchEnrich(ids);
      void queryClient.invalidateQueries({ queryKey: ['audio-features'] });
      if (res.rateLimited) {
        toast(`Audiometa rate limit reached after ${res.enriched} enriched (${res.skipped} skipped)`);
      } else {
        toast(`Audiometa: ${res.enriched} enriched, ${res.skipped} skipped, ${res.missed} not matched`);
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Audiometa enrichment failed');
    } finally {
      unsub();
      setAudiometaProgress(null);
    }
  };

  return (
    <>
      <PageHeader title={title} />
      {section === 'playlists' && (
        <div className="mx-(--body-gutter) mb-4 flex items-center justify-end">
          <button
            type="button"
            onClick={openCreatePlaylist}
            aria-label="New Playlist"
            title="New Playlist"
            className="inline-flex h-8 items-center gap-1.5 rounded-pill bg-quinary px-3 type-callout-emphasized text-primary transition-colors hover:bg-quaternary"
          >
            <Plus size={15} strokeWidth={2.2} />
            <span>New Playlist</span>
          </button>
        </div>
      )}
      {section === 'songs' && tracks.length > 0 && (
        <div className="mx-(--body-gutter) mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setFilterMissing(false)}
              className={`inline-flex h-8 items-center rounded-full px-3 type-callout transition-colors ${
                !filterMissing ? 'bg-white text-black font-semibold' : 'bg-quinary text-secondary hover:bg-quaternary hover:text-primary'
              }`}
            >
              All ({tracks.length})
            </button>
            <button
              type="button"
              onClick={() => setFilterMissing(true)}
              className={`inline-flex h-8 items-center rounded-full px-3 type-callout transition-colors ${
                filterMissing ? 'bg-white text-black font-semibold' : 'bg-quinary text-secondary hover:bg-quaternary hover:text-primary'
              }`}
              title="Songs missing album, artist, cover art, or valid length"
            >
              Missing Info ({brokenTracks.length})
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {selectMode && (
              <>
                <span className="type-callout text-secondary">{selectedTracks.length} selected</span>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set(visibleTracks.map((t) => t.videoId)))}
                  className="inline-flex h-8 items-center rounded-lg bg-quinary px-2.5 type-callout text-primary hover:bg-quaternary"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="inline-flex h-8 items-center rounded-lg bg-quinary px-2.5 type-callout text-secondary hover:bg-quaternary hover:text-primary"
                >
                  Clear
                </button>
                {desktop?.library?.remeasureDuration && (
                  <button
                    type="button"
                    disabled={selectedTracks.length === 0 || fixingDuration}
                    onClick={() => void handleFixDurations()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-quinary px-3 type-callout text-primary hover:bg-quaternary disabled:opacity-45"
                  >
                    <Wrench size={13} />
                    <span>{fixingDuration ? 'Measuring…' : 'Fix Duration'}</span>
                  </button>
                )}
                {audiometaConfig?.configured && desktop?.audiometa?.batchEnrich && (
                  <button
                    type="button"
                    disabled={selectedTracks.length === 0 || audiometaProgress !== null}
                    onClick={() => void handleBatchAudiometa()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-quinary px-3 type-callout text-primary hover:bg-quaternary disabled:opacity-45"
                    title="Max 50 tracks per run"
                  >
                    <Activity size={13} />
                    <span>
                      {audiometaProgress
                        ? `Enriching ${audiometaProgress.done} / ${audiometaProgress.total}...`
                        : 'Fetch Audio Features (Audiometa)'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={selectedTracks.length === 0}
                  onClick={() => openBatchEditTags(selectedTracks)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-white px-3 type-callout font-semibold text-black hover:bg-white/90 disabled:opacity-45"
                >
                  <Tag size={13} />
                  <span>Batch Edit</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setSelectMode((v) => !v);
                setSelectedIds(new Set());
              }}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 type-callout transition-colors ${
                selectMode ? 'bg-quaternary text-primary' : 'bg-quinary text-secondary hover:bg-quaternary hover:text-primary'
              }`}
            >
              {selectMode ? <CheckSquare size={14} /> : <Square size={14} />}
              <span>{selectMode ? 'Done Selecting' : 'Select'}</span>
            </button>
          </div>
        </div>
      )}
      {!grid.length && !visibleTracks.length && (
        <EmptyState title={filterMissing ? 'All songs look complete' : 'Nothing here yet'} />
      )}
      {grid.length > 0 && (
        <ul className={seeAllGrid} data-wide={grid.every((i) => i.wide) || undefined}>
          {grid.map((item, i) => (
            <li key={`${item.id}-${i}`}>
              {item.kind === 'artist' ? (
                <CircleLockup item={item} />
              ) : item.wide ? (
                <VideoLockup item={item} />
              ) : (
                <SquareLockup item={item} />
              )}
            </li>
          ))}
        </ul>
      )}
      {visibleTracks.length > 0 && (
        <div className={seeAllTracks}>
          <TrackList
            tracks={visibleTracks.map((t) =>
              selectMode && selectedIds.has(t.videoId) ? { ...t, title: `✓ ${t.title}` } : t,
            )}
            variant="playlist"
            source={{ title, type: 'library', id: section }}
            onPlayTrack={selectMode ? (track) => toggleSelected(track.videoId) : undefined}
            onNearEnd={
              library.hasNextPage && !library.isFetchingNextPage && !library.isFetchNextPageError
                ? () => void library.fetchNextPage()
                : undefined
            }
          />
        </div>
      )}
      {grid.length > 0 && <div ref={loadMore} aria-hidden="true" />}
      {library.isFetchNextPageError && <LoadMoreError onRetry={() => void library.fetchNextPage()} />}
    </>
  );
}
