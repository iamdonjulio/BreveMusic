import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { CircleLockup, SquareLockup } from '@/components/music/Lockups';
import { Shelves, TrackShelf } from '@/components/music/ShelfView';
import { LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import {
  sourceAlbumToMusicItem,
  sourceArtistToMusicItem,
  sourceTrackToUiTrack,
} from '@/data/music/sourceAdapter';
import { useHome, useLibrary, useLibraryPlaylists, useYouTubeReady } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { desktop } from '@/desktop';
import { HomeSkeleton } from '@/skeletons/PageSkeletons';
import { ShelfSkeleton } from '@/skeletons/ShelfSkeleton';
import { useGlobalSearch } from '@/state/search';
import { seeAllGrid, seeAllTracks } from './pageStyles';

const RECENT_TITLE = 'Recently Played';
const RECENT_LIMIT = 20;
const RECENT_SOURCE = { title: RECENT_TITLE, type: 'home' as const };

function useRecentlyPlayed(): Track[] {
  const history = useLibrary('recent');
  const first = history.data?.pages[0]?.data.tracks ?? [];
  const seen = new Set<string>();
  return first.filter((t) => !seen.has(t.videoId) && seen.add(t.videoId)).slice(0, RECENT_LIMIT);
}

export default function HomePage() {
  const { missing } = useYouTubeReady();
  const home = useHome();
  const recent = useRecentlyPlayed();
  const playlists = useLibraryPlaylists();
  const sentinel = useRef<HTMLDivElement>(null);

  const query = useGlobalSearch((s) => s.query);
  const trimmedQuery = query.trim();

  const searchResults = useQuery({
    queryKey: ['music', 'home-search', trimmedQuery],
    queryFn: () =>
      desktop?.library
        ? desktop.library.search(trimmedQuery)
        : Promise.resolve({ tracks: [], albums: [], artists: [] }),
    enabled: trimmedQuery.length > 0,
    staleTime: 15_000,
  });

  const matchingPlaylists = useMemo(() => {
    if (!trimmedQuery) return [];
    const needle = trimmedQuery.toLowerCase();
    return (playlists.data ?? []).filter((p) => p.title.toLowerCase().includes(needle));
  }, [playlists.data, trimmedQuery]);

  const matchingTracks = useMemo(
    () => (searchResults.data?.tracks ?? []).map(sourceTrackToUiTrack),
    [searchResults.data?.tracks],
  );
  const matchingAlbums = useMemo(
    () => (searchResults.data?.albums ?? []).map(sourceAlbumToMusicItem),
    [searchResults.data?.albums],
  );
  const matchingArtists = useMemo(
    () => (searchResults.data?.artists ?? []).map(sourceArtistToMusicItem),
    [searchResults.data?.artists],
  );

  useEffect(() => {
    if (trimmedQuery) return;
    const el = sentinel.current;
    if (!el || !home.hasNextPage || home.isFetchNextPageError) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && !home.isFetchingNextPage) void home.fetchNextPage();
      },
      { root: document.getElementById('scrollable-page'), rootMargin: '600px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [trimmedQuery, home.hasNextPage, home.isFetchingNextPage, home.isFetchNextPageError, home.fetchNextPage]);

  if (missing) {
    return (
      <>
        <PageHeader title="Home" />
        <NeedsExtension />
      </>
    );
  }
  if (home.isError && !home.data) {
    return (
      <>
        <PageHeader title="Home" />
        <LoadError error={home.error} onRetry={() => void home.refetch()} />
      </>
    );
  }
  if (!home.data) return <HomeSkeleton />;

  const shelves = home.data.pages
    .flatMap((page) => page.data)
    .filter((shelf) => !(recent.length > 0 && shelf.title.trim().toLowerCase() === RECENT_TITLE.toLowerCase()));

  const hasSearchHits =
    matchingTracks.length > 0 ||
    matchingAlbums.length > 0 ||
    matchingArtists.length > 0 ||
    matchingPlaylists.length > 0;

  return (
    <>
      <PageHeader title={trimmedQuery ? `Results for “${trimmedQuery}”` : 'Home'} />

      {trimmedQuery ? (
        <div className="pb-10">
          {!searchResults.isPending && !hasSearchHits && (
            <p className="mx-(--body-gutter) py-10 text-center type-body text-secondary">
              No results found for “{trimmedQuery}”
            </p>
          )}

          {matchingTracks.length > 0 && (
            <section className="mb-8">
              <h2 className="mx-(--body-gutter) mb-2 type-title-2-emphasized text-primary">Songs</h2>
              <div className={seeAllTracks}>
                <TrackList
                  tracks={matchingTracks}
                  variant="playlist"
                  source={{ title: `Search: ${trimmedQuery}`, type: 'other' }}
                />
              </div>
            </section>
          )}

          {matchingAlbums.length > 0 && (
            <section className="mb-8">
              <h2 className="mx-(--body-gutter) mb-3 type-title-2-emphasized text-primary">Albums</h2>
              <ul className={seeAllGrid}>
                {matchingAlbums.map((item) => (
                  <li key={item.id}>
                    <SquareLockup item={item} />
                  </li>
                ))}
              </ul>
            </section>
          )}

          {matchingArtists.length > 0 && (
            <section className="mb-8">
              <h2 className="mx-(--body-gutter) mb-3 type-title-2-emphasized text-primary">Artists</h2>
              <ul className={seeAllGrid}>
                {matchingArtists.map((item) => (
                  <li key={item.id}>
                    <CircleLockup item={item} />
                  </li>
                ))}
              </ul>
            </section>
          )}

          {matchingPlaylists.length > 0 && (
            <section className="mb-8">
              <h2 className="mx-(--body-gutter) mb-3 type-title-2-emphasized text-primary">Playlists</h2>
              <ul className={seeAllGrid}>
                {matchingPlaylists.map((item) => (
                  <li key={item.id}>
                    <SquareLockup item={item} />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      ) : (
        <>
          {recent.length > 0 && <TrackShelf title={RECENT_TITLE} to="/library/recent" tracks={recent} source={RECENT_SOURCE} />}
          <Shelves shelves={shelves} />
          <div ref={sentinel} />
          {home.isFetchingNextPage && <ShelfSkeleton kind="square" />}
          {home.isFetchNextPageError && <LoadMoreError onRetry={() => void home.fetchNextPage()} />}
        </>
      )}
    </>
  );
}
