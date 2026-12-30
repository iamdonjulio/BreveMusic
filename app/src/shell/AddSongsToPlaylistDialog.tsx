import { useQuery } from '@tanstack/react-query';
import { Check, Plus, Search, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { addToPlaylist } from '@/data/music/api';
import { desktop } from '@/desktop';
import { queryClient } from '@/lib/queryClient';
import { toast } from '@/state/toast';

interface AddSongsState {
  playlistId: string | null;
  playlistTitle: string;
  existingTrackIds: Set<string>;
}

const useAddSongsDialog = create<AddSongsState>()(() => ({
  playlistId: null,
  playlistTitle: '',
  existingTrackIds: new Set(),
}));

export function openAddSongsToPlaylist(playlistId: string, playlistTitle: string, existingIds: string[] = []): void {
  useAddSongsDialog.setState({
    playlistId,
    playlistTitle,
    existingTrackIds: new Set(existingIds),
  });
}

const close = () =>
  useAddSongsDialog.setState({ playlistId: null, playlistTitle: '', existingTrackIds: new Set() });

export function AddSongsToPlaylistDialog() {
  const playlistId = useAddSongsDialog((s) => s.playlistId);
  const playlistTitle = useAddSongsDialog((s) => s.playlistTitle);
  const existingTrackIds = useAddSongsDialog((s) => s.existingTrackIds);
  const [query, setQuery] = useState('');
  const [addedIds, setAddedIds] = useState<Set<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!playlistId) return;
    setQuery('');
    setAddedIds(new Set());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playlistId]);

  const tracksQuery = useQuery({
    queryKey: ['music', 'add-songs-picker', query.trim()],
    queryFn: async () => {
      if (!desktop?.library) return [];
      const q = query.trim();
      if (q) {
        const res = await desktop.library.search(q);
        return res.tracks;
      }
      return desktop.library.tracks(200, 0);
    },
    enabled: Boolean(playlistId),
    staleTime: 10_000,
  });

  const tracks = useMemo(() => tracksQuery.data ?? [], [tracksQuery.data]);

  if (!playlistId) return null;

  const handleAdd = async (trackId: string, title: string) => {
    if (busyId) return;
    setBusyId(trackId);
    try {
      await addToPlaylist(playlistId, trackId);
      setAddedIds((prev) => new Set(prev).add(trackId));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['music', 'playlist', playlistId] }),
        queryClient.invalidateQueries({ queryKey: ['music', 'library', 'sidebar-playlists'] }),
        queryClient.invalidateQueries({ queryKey: ['music', 'library', 'playlists'] }),
      ]);
      toast(`Added "${title}"`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to add song');
    } finally {
      setBusyId(null);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-(--z-modal) grid place-items-center bg-black/55 p-4 [backdrop-filter:blur(4px)]"
      onClick={(e) => e.target === e.currentTarget && close()}
    >
      <div
        className="flex w-[min(520px,calc(100vw-32px))] animate-zoom flex-col overflow-hidden rounded-2xl border border-white/22 bg-[rgba(24,24,28,0.88)] text-white shadow-[0_24px_64px_rgba(0,0,0,0.58)] [backdrop-filter:blur(28px)_saturate(180%)]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-songs-title"
      >
        <div className="flex items-center justify-between border-b border-white/12 px-5 py-3.5">
          <div className="min-w-0">
            <h2 id="add-songs-title" className="truncate text-[17px] leading-[22px] font-bold">
              Add Songs to {playlistTitle}
            </h2>
          </div>
          <button
            type="button"
            className="grid size-7 shrink-0 place-items-center rounded-full text-white/70 hover:bg-white/12 hover:text-white"
            aria-label="Close"
            onClick={close}
          >
            <X size={16} />
          </button>
        </div>

        <div className="border-b border-white/10 px-5 py-3">
          <div className="flex h-9 items-center gap-2 rounded-[10px] border border-white/14 bg-white/[0.06] px-3">
            <Search size={14} className="shrink-0 text-white/50" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search your library…"
              className="min-w-0 flex-1 appearance-none border-0 bg-transparent text-[13px] text-white outline-none placeholder:text-white/35"
            />
          </div>
        </div>

        <div className="max-h-[min(380px,calc(100vh-240px))] divide-y divide-white/8 overflow-y-auto px-2 py-1 [scrollbar-width:thin]">
          {tracks.length === 0 && !tracksQuery.isPending && (
            <p className="py-8 text-center text-[13px] text-white/50">No matching tracks found</p>
          )}
          {tracks.map((track) => {
            const alreadyIn = existingTrackIds.has(track.id) || addedIds.has(track.id);
            return (
              <div key={track.id} className="flex items-center gap-3 rounded-[10px] px-3 py-2 hover:bg-white/[0.05]">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-white">{track.title}</div>
                  <div className="truncate text-[12px] text-white/55">
                    {[track.artist, track.album].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={alreadyIn || busyId === track.id}
                  onClick={() => void handleAdd(track.id, track.title)}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-white/15 bg-white/10 px-2.5 text-[12px] font-medium text-white hover:bg-white/20 disabled:opacity-50"
                >
                  {alreadyIn ? (
                    <>
                      <Check size={13} />
                      Added
                    </>
                  ) : (
                    <>
                      <Plus size={13} />
                      Add
                    </>
                  )}
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex justify-end border-t border-white/12 px-5 py-3">
          <button
            type="button"
            className="rounded-full bg-white px-4 py-1.5 text-[13px] font-semibold text-black hover:bg-white/90"
            onClick={close}
          >
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
