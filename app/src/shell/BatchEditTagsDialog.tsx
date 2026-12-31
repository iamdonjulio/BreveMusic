import type { EditableTrackTags } from '@bitchord/shared/sources';
import { ImagePlus, Loader2, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Track } from '@/data/music/types';
import { desktop } from '@/desktop';
import { queryClient } from '@/lib/queryClient';
import { toast } from '@/state/toast';
import { closeBatchEditTags, useBatchEditTagsStore } from './metadataDialogStore';

const inputCls =
  'w-full rounded-lg border border-white/14 bg-white/[0.06] px-2.5 py-1.5 text-[13px] text-white placeholder:text-white/45 focus:border-white/35 focus:outline-none';
const labelCls = 'block text-[11px] font-medium text-white/60 mb-1';

function BatchEditTagsCard({ tracks }: { tracks: Track[] }) {
  const [album, setAlbum] = useState('');
  const [albumArtist, setAlbumArtist] = useState('');
  const [year, setYear] = useState('');
  const [genre, setGenre] = useState('');
  const [artworkDataUrl, setArtworkDataUrl] = useState<string | null>(null);
  const [clearArtwork, setClearArtwork] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const onPickCover = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setArtworkDataUrl(reader.result);
        setClearArtwork(false);
      }
    };
    reader.readAsDataURL(file);
  };

  const onSave = async () => {
    if (!desktop?.metadata?.save) {
      toast('Tag editing requires the desktop app');
      return;
    }
    const edits: EditableTrackTags = {};
    if (album.trim()) edits.album = album.trim();
    if (albumArtist.trim()) edits.albumArtist = albumArtist.trim();
    if (year.trim()) {
      const y = Number.parseInt(year.trim(), 10);
      if (Number.isFinite(y) && y > 0) edits.year = y;
    }
    if (genre.trim()) edits.genre = genre.trim();
    if (clearArtwork) edits.clearArtwork = true;
    else if (artworkDataUrl) edits.artworkDataUrl = artworkDataUrl;

    if (Object.keys(edits).length === 0) {
      toast('Enter at least one field or cover image to apply');
      return;
    }

    setSaving(true);
    try {
      for (const t of tracks) {
        await desktop.metadata.save(t.videoId, edits);
      }
      await queryClient.invalidateQueries({ queryKey: ['music'] });
      toast(`Updated ${tracks.length} song${tracks.length === 1 ? '' : 's'} · syncing cloud tags in background`);
      closeBatchEditTags();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Batch tag update failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="relative flex w-[min(480px,calc(100vw-32px))] animate-zoom flex-col overflow-hidden rounded-2xl border border-white/22 bg-[rgba(24,24,28,0.88)] text-white shadow-[inset_0_0.5px_0_rgba(255,255,255,0.35),0_24px_64px_rgba(0,0,0,0.58)] [backdrop-filter:blur(28px)_saturate(180%)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="batch-edit-tags-title"
    >
      <div className="flex items-center justify-between border-b border-white/12 px-5 py-3.5">
        <div>
          <h2 id="batch-edit-tags-title" className="text-[17px] leading-[22px] font-bold tracking-[-0.01em]">
            Batch Edit Tags
          </h2>
          <p className="text-[12px] text-white/60">
            Applies only non-empty fields to {tracks.length} selected song{tracks.length === 1 ? '' : 's'}
          </p>
        </div>
        <button
          type="button"
          className="grid size-7 place-items-center rounded-full text-white/70 hover:bg-white/12 hover:text-white"
          aria-label="Close"
          onClick={closeBatchEditTags}
        >
          <X size={16} />
        </button>
      </div>

      <div className="max-h-[min(520px,calc(100vh-160px))] space-y-3 overflow-y-auto px-5 py-4 [scrollbar-width:thin]">
        <div className="flex items-center gap-4">
          <div className="size-16 shrink-0 overflow-hidden rounded-xl border border-white/14 bg-white/5">
            {artworkDataUrl ? (
              <img src={artworkDataUrl} alt="" className="size-full object-cover" />
            ) : (
              <div className="grid size-full place-items-center text-[11px] text-white/60">No art</div>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onPickCover} />
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/16 bg-white/10 px-3 py-1.5 text-[12px] font-medium hover:bg-white/18"
              onClick={() => fileRef.current?.click()}
            >
              <ImagePlus size={13} />
              Set Cover
            </button>
            {(artworkDataUrl || !clearArtwork) && (
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-white/5 px-3 py-1.5 text-[12px] text-white/75 hover:bg-white/12"
                onClick={() => {
                  setArtworkDataUrl(null);
                  setClearArtwork(true);
                }}
              >
                <Trash2 size={13} />
                Clear Cover
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls}>Album</label>
            <input className={inputCls} value={album} onChange={(e) => setAlbum(e.target.value)} placeholder="Leave blank to keep existing" />
          </div>
          <div>
            <label className={labelCls}>Album Artist</label>
            <input className={inputCls} value={albumArtist} onChange={(e) => setAlbumArtist(e.target.value)} placeholder="Leave blank to keep existing" />
          </div>
          <div>
            <label className={labelCls}>Year</label>
            <input className={inputCls} value={year} onChange={(e) => setYear(e.target.value)} placeholder="e.g. 2016" />
          </div>
          <div>
            <label className={labelCls}>Genre</label>
            <input className={inputCls} value={genre} onChange={(e) => setGenre(e.target.value)} placeholder="e.g. Soundtrack" />
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-white/12 px-5 py-3">
        <button
          type="button"
          className="rounded-lg px-4 py-2 text-[14px] font-medium text-white/75 hover:bg-white/10"
          onClick={closeBatchEditTags}
          disabled={saving}
        >
          Cancel
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg bg-white px-5 py-2 text-[14px] font-semibold text-black hover:bg-white/90 disabled:opacity-50"
          onClick={() => void onSave()}
          disabled={saving}
        >
          {saving && <Loader2 size={14} className="animate-spin" />}
          Save
        </button>
      </div>
    </div>
  );
}

export function BatchEditTagsDialog() {
  const tracks = useBatchEditTagsStore((s) => s.tracks);

  useEffect(() => {
    if (!tracks) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeBatchEditTags();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tracks]);

  if (!tracks) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-(--z-modal) grid place-items-center bg-black/55 p-4 [backdrop-filter:blur(4px)]"
      onClick={(e) => e.target === e.currentTarget && closeBatchEditTags()}
    >
      <BatchEditTagsCard tracks={tracks} />
    </div>,
    document.body,
  );
}
