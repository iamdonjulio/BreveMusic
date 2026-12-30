import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { createPlaylist } from '@/data/music/api';
import { queryClient } from '@/lib/queryClient';
import { toast } from '@/state/toast';

interface CreatePlaylistState {
  open: boolean;
}

const useCreatePlaylistDialog = create<CreatePlaylistState>()(() => ({ open: false }));

export function openCreatePlaylist(): void {
  useCreatePlaylistDialog.setState({ open: true });
}

const close = () => useCreatePlaylistDialog.setState({ open: false });

export function CreatePlaylistDialog() {
  const open = useCreatePlaylistDialog((s) => s.open);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName('');
    const t = setTimeout(() => inputRef.current?.focus(), 20);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!open) return null;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await createPlaylist(trimmed, []);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['music', 'library', 'sidebar-playlists'] }),
        queryClient.invalidateQueries({ queryKey: ['music', 'library', 'playlists'] }),
      ]);
      toast(`Created "${trimmed}"`);
      close();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to create playlist');
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-(--z-modal) grid place-items-center bg-black/55 p-4 [backdrop-filter:blur(4px)]"
      onClick={(e) => e.target === e.currentTarget && close()}
    >
      <form
        onSubmit={(e) => void onSubmit(e)}
        className="w-[min(360px,calc(100vw-32px))] animate-zoom overflow-hidden rounded-[22px] border border-white/22 bg-[rgba(24,24,28,0.86)] p-5 text-white shadow-[0_24px_64px_rgba(0,0,0,0.58)] [backdrop-filter:blur(28px)_saturate(180%)]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-playlist-title"
      >
        <h2 id="new-playlist-title" className="text-[17px] leading-[22px] font-bold tracking-[-0.01em]">
          New Playlist
        </h2>
        <input
          ref={inputRef}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Playlist name"
          aria-label="Playlist name"
          className="mt-3 w-full rounded-[12px] border border-white/16 bg-white/[0.07] px-3 py-2 text-[14px] text-white placeholder:text-white/35 focus:border-white/40 focus:outline-none"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            className="rounded-full px-4 py-1.5 text-[14px] font-medium text-white/75 hover:bg-white/10"
            onClick={close}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="rounded-full bg-white px-4 py-1.5 text-[14px] font-semibold text-black hover:bg-white/90 disabled:opacity-45"
            disabled={!name.trim() || busy}
          >
            Create
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
