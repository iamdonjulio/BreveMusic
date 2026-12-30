import { Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { AlbumActions, useTrackListControls } from '@/components/music/AlbumActions';
import { DetailHeader } from '@/components/music/DetailHeader';
import { playList, shuffleList } from '@/components/music/play';
import { LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { drainPlaylist, usePlaylist, useYouTubeReady } from '@/data/music/queries';
import { desktop } from '@/desktop';
import { useArtworkColor } from '@/lib/artworkColor';
import { queryClient } from '@/lib/queryClient';
import { usePageTint } from '@/lib/usePageTint';
import { openAddSongsToPlaylist } from '@/shell/AddSongsToPlaylistDialog';
import { PlaylistSkeleton } from '@/skeletons/PageSkeletons';
import { toast } from '@/state/toast';
import { detailFooter } from './pageStyles';

/** A playlist (report §14): header, then the artwork track list, loading on as you scroll. */
export default function PlaylistPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { missing } = useYouTubeReady();
  const playlist = usePlaylist(id);
  const header = playlist.data?.pages[0]?.header ?? null;
  usePageTint(useArtworkColor(header?.thumbnail));

  const tracks = useMemo(() => playlist.data?.pages.flatMap((page) => page.tracks) ?? [], [playlist.data?.pages]);
  const controls = useTrackListControls(tracks);

  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = playlist;
  const onNearEnd = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  useEffect(() => {
    if (!id || !playlist.data?.pages.length || !hasNextPage || isFetchNextPageError) return;
    let active = true;
    void drainPlaylist(id, { shouldContinue: () => active });
    return () => {
      active = false;
    };
  }, [id, playlist.data?.pages.length, hasNextPage, isFetchNextPageError]);

  if (missing) return <NeedsExtension />;
  if (playlist.isError && !playlist.data) return <LoadError error={playlist.error} onRetry={() => void playlist.refetch()} />;
  if (!playlist.data || !header) return <PlaylistSkeleton />;

  const context = { source: { title: header.title, type: 'playlist' as const, id } };
  return (
    <>
      <DetailHeader
        info={header}
        source={context.source}
        canPlay={controls.sortedTracks.length > 0}
        onPlay={() => playList(controls.sortedTracks, 0, context)}
        onShuffle={() => shuffleList(controls.sortedTracks, context)}
        rightActions={
          <div className="flex items-center gap-2">
            {id.startsWith('pl_') && desktop?.playlists && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    openAddSongsToPlaylist(
                      id,
                      header.title,
                      tracks.map((t) => t.videoId),
                    )
                  }
                  className="inline-flex h-9 items-center gap-1.5 rounded-pill bg-quinary px-3 type-callout-emphasized text-primary transition-colors hover:bg-quaternary"
                >
                  <Plus size={15} strokeWidth={2.2} />
                  <span>Add Songs</span>
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  aria-label={`Delete ${header.title}`}
                  title="Delete Playlist"
                  className="grid size-9 place-items-center rounded-full bg-quinary text-secondary transition-colors hover:bg-quaternary hover:text-red"
                >
                  <Trash2 size={16} />
                </button>
              </>
            )}
            <AlbumActions
              albumId={id}
              albumTitle={header.title}
              tracks={controls.sortedTracks}
              context={context}
              sort={controls.sortOrder}
              onChangeSort={controls.setSortOrder}
              searchOpen={controls.searchOpen}
              searchQuery={controls.searchQuery}
              matchCount={controls.visibleTracks.length}
              totalCount={controls.sortedTracks.length}
              onOpenSearch={controls.openSearch}
              onSearchChange={controls.setSearchQuery}
              onCloseSearch={controls.closeSearch}
              kind="playlist"
              shareUrl={null}
            />
          </div>
        }
      />
      {controls.visibleTracks.length > 0 || !controls.normalizedQuery ? (
        <TrackList
          tracks={controls.visibleTracks}
          variant="playlist"
          onNearEnd={onNearEnd}
          source={context.source}
          onPlayTrack={
            controls.normalizedQuery
              ? (track) => {
                  const index = controls.playableTracks.findIndex((candidate) => candidate.videoId === track.videoId);
                  playList(controls.playableTracks, Math.max(0, index), context);
                }
              : undefined
          }
        />
      ) : (
        <div className="mx-(--body-gutter) py-10 text-center type-body text-secondary">
          No songs matching “{controls.searchQuery.trim()}”
        </div>
      )}
      {isFetchingNextPage && <div className="flex justify-center py-5 type-callout text-secondary">Loading more songs…</div>}
      {playlist.isFetchNextPageError && <LoadMoreError onRetry={() => void fetchNextPage()} />}
      <footer className={detailFooter}>
        <p>{header.meta}</p>
      </footer>
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete “${header.title}”?`}
          confirmLabel="Delete"
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false);
            void desktop?.playlists?.delete(id).then(async () => {
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['music', 'library', 'sidebar-playlists'] }),
                queryClient.invalidateQueries({ queryKey: ['music', 'library', 'playlists'] }),
              ]);
              toast(`Deleted "${header.title}"`);
              navigate('/library/playlists');
            });
          }}
        >
          This removes the playlist from your Breve library. Your audio files are not affected.
        </ConfirmDialog>
      )}
    </>
  );
}
