import type { DetailedTrackTags, EditableTrackTags, EnrichCandidate } from '@bitchord/shared/sources';
import { ImagePlus, Loader2, Search, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { desktop } from '@/desktop';
import { fetchSongInfo } from '@/data/music/songInfo';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import { usePlayer } from '@/state/player';
import { toast } from '@/state/toast';

interface EditTagsState {
  track: Track | null;
}

const useEditTags = create<EditTagsState>()(() => ({ track: null }));

export function openEditTags(track: Track): void {
  useEditTags.setState({ track });
}

const close = () => useEditTags.setState({ track: null });

interface FormState {
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  trackNumber: string;
  discNumber: string;
  year: string;
  genre: string;
  label: string;
  copyright: string;
  isrc: string;
  lyrics: string;
  artworkDataUrl: string | null;
}

function initialForm(track: Track, tags: DetailedTrackTags | null): FormState {
  return {
    title: tags?.title || track.title || '',
    artist: tags?.artist || track.artists.map((a) => a.name).join(', ') || '',
    album: tags?.album || track.album?.name || '',
    albumArtist: tags?.albumArtist || track.artists[0]?.name || '',
    trackNumber: tags?.trackNumber != null ? String(tags.trackNumber) : track.index != null ? String(track.index) : '',
    discNumber: tags?.discNumber != null ? String(tags.discNumber) : '',
    year: tags?.year != null ? String(tags.year) : '',
    genre: tags?.genre ?? '',
    label: tags?.label ?? '',
    copyright: tags?.copyright ?? '',
    isrc: tags?.isrc ?? '',
    lyrics: tags?.lyrics ?? '',
    artworkDataUrl: tags?.artworkDataUrl ?? track.thumbnail ?? null,
  };
}

function parseIntOrNull(val: string): number | null {
  const n = Number.parseInt(val.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function cleanTrackTitleForQuery(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*(?:rip|flac|wav|mp3|alac|cd\d*|ost|motion picture|soundtrack|16bit|24bit|\d{4})[^)]*\)/gi, ' ')
    .replace(/^\d{1,3}\s*[-._]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isMissingTag(val: string): boolean {
  return !val.trim() || /^(unknown artist|unknown album|unknown|acds?|various artists)$/i.test(val.trim());
}

async function fetchEnrichment(
  form: FormState,
  track: Track,
  albumOverride?: string,
): Promise<{
  patch: Partial<FormState>;
  candidates: EnrichCandidate[];
  statusMessage: string;
  matched: boolean;
}> {
  const title = form.title.trim() || track.title;
  const artist = form.artist.trim() || track.artists[0]?.name || '';
  const album = albumOverride !== undefined ? albumOverride.trim() : form.album.trim() || track.album?.name || '';

  if (desktop?.metadata?.enrich) {
    const res = await desktop.metadata.enrich({
      title,
      artist,
      album,
      needArtwork: !form.artworkDataUrl,
      needLyrics: !form.lyrics.trim(),
    });
    const patch: Partial<FormState> = {};

    if (isMissingTag(form.artist) && res.fields.artist) patch.artist = res.fields.artist;
    if (isMissingTag(form.albumArtist) && res.fields.artist) patch.albumArtist = res.fields.artist;
    if (isMissingTag(form.album) && res.fields.album) patch.album = res.fields.album;
    if (!form.year.trim() && res.fields.year) patch.year = res.fields.year;
    if (!form.label.trim() && res.fields.label) patch.label = res.fields.label;
    if (!form.artworkDataUrl && res.fields.artworkDataUrl) patch.artworkDataUrl = res.fields.artworkDataUrl;
    if (!form.lyrics.trim() && res.fields.lyrics) patch.lyrics = res.fields.lyrics;

    return {
      patch,
      candidates: res.candidates ?? [],
      statusMessage: res.statusMessage,
      matched: res.matched,
    };
  }

  // Browser/test fallback
  const patch: Partial<FormState> = {};
  const mb = await fetchSongInfo(track.videoId, {
    ...track,
    title,
    artists: artist ? [{ name: artist, id: null }] : track.artists,
    album: album ? { name: album, id: null } : track.album,
  }).catch(() => null);

  if (mb) {
    if (!form.artist.trim() && mb.artist) patch.artist = mb.artist;
    if (!form.album.trim() && mb.album) patch.album = mb.album;
    if (!form.year.trim() && mb.releaseYear) patch.year = mb.releaseYear;
  }

  const matched = Object.keys(patch).length > 0;
  return {
    patch,
    candidates: [],
    matched,
    statusMessage: matched
      ? `Matched: ${[patch.artist || artist, patch.album || album].filter(Boolean).join(' — ')} (via MusicBrainz)`
      : `No matches found for "${title}"`,
  };
}

const inputCls =
  'w-full rounded-[10px] border border-white/14 bg-white/[0.06] px-2.5 py-1.5 text-[13px] text-white placeholder:text-white/35 focus:border-white/35 focus:outline-none';
const labelCls = 'block text-[11px] font-medium text-white/55 mb-1';

function EditTagsCard({ track }: { track: Track }) {
  const [form, setForm] = useState<FormState>(() => initialForm(track, null));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [artworkChanged, setArtworkChanged] = useState(false);
  const [artworkCleared, setArtworkCleared] = useState(false);
  const [statusLine, setStatusLine] = useState<string | null>(null);
  const [errorLine, setErrorLine] = useState<string | null>(null);
  const [albumPromptOpen, setAlbumPromptOpen] = useState(() => isMissingTag(track.album?.name ?? ''));
  const [albumQuery, setAlbumQuery] = useState(() =>
    isMissingTag(track.album?.name ?? '') ? cleanTrackTitleForQuery(track.title) : (track.album?.name ?? ''),
  );
  const [candidates, setCandidates] = useState<EnrichCandidate[]>([]);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (desktop?.metadata?.read(track.videoId) ?? Promise.resolve(null))
      .then((tags) => {
        if (cancelled) return;
        const next = initialForm(track, tags);
        setForm(next);
        const missingAlbum = isMissingTag(next.album);
        setAlbumPromptOpen(missingAlbum);
        setAlbumQuery(missingAlbum ? cleanTrackTitleForQuery(next.title) : next.album);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [track]);

  const set = <K extends keyof FormState>(key: K, val: FormState[K]) =>
    setForm((prev) => ({ ...prev, [key]: val }));

  const onPickCover = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        set('artworkDataUrl', reader.result);
        setArtworkChanged(true);
        setArtworkCleared(false);
      }
    };
    reader.readAsDataURL(file);
  };

  const onEnrich = async (albumOverride?: string) => {
    if (isMissingTag(form.album) && albumOverride === undefined) {
      setAlbumPromptOpen(true);
    }
    setEnriching(true);
    setErrorLine(null);
    setStatusLine('Searching MusicBrainz, Cover Art Archive & LRCLIB…');
    try {
      const { patch, candidates: found, statusMessage } = await fetchEnrichment(form, track, albumOverride);
      setStatusLine(statusMessage);
      setCandidates(found);
      const keys = Object.keys(patch);
      if (keys.length > 0) {
        setForm((prev) => ({ ...prev, ...patch }));
        if (patch.artworkDataUrl) {
          setArtworkChanged(true);
          setArtworkCleared(false);
        }
        toast(`Filled ${keys.length} missing field${keys.length === 1 ? '' : 's'} for review`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorLine(msg);
      setStatusLine(null);
    } finally {
      setEnriching(false);
    }
  };

  const onSelectCandidate = async (cand: EnrichCandidate) => {
    setSelectingId(cand.id);
    setErrorLine(null);
    setForm((prev) => ({
      ...prev,
      album: cand.title,
      artist: cand.artist || prev.artist,
      albumArtist: cand.artist || prev.albumArtist,
      year: cand.year || prev.year,
      label: cand.label || prev.label,
    }));
    try {
      if (desktop?.metadata?.enrich) {
        const res = await desktop.metadata.enrich({
          title: form.title.trim() || track.title,
          artist: cand.artist || form.artist.trim(),
          album: cand.title,
          releaseId: cand.id,
          needArtwork: true,
          needLyrics: !form.lyrics.trim(),
        });
        setForm((prev) => ({
          ...prev,
          artworkDataUrl: res.fields.artworkDataUrl ?? prev.artworkDataUrl,
          lyrics: prev.lyrics.trim() ? prev.lyrics : (res.fields.lyrics ?? prev.lyrics),
        }));
        if (res.fields.artworkDataUrl) {
          setArtworkChanged(true);
          setArtworkCleared(false);
        }
        setStatusLine(res.statusMessage);
      } else {
        setStatusLine(`Selected release: ${cand.title}`);
      }
    } catch (err) {
      setErrorLine(err instanceof Error ? err.message : String(err));
    } finally {
      setSelectingId(null);
    }
  };

  const onSave = async () => {
    if (!desktop?.metadata) {
      toast('Tag editing requires the desktop app');
      return;
    }
    setSaving(true);
    setErrorLine(null);
    try {
      const edits: EditableTrackTags = {
        title: form.title,
        artist: form.artist,
        album: form.album,
        albumArtist: form.albumArtist,
        trackNumber: parseIntOrNull(form.trackNumber),
        discNumber: parseIntOrNull(form.discNumber),
        year: parseIntOrNull(form.year),
        genre: form.genre.trim() || null,
        label: form.label.trim() || null,
        copyright: form.copyright.trim() || null,
        isrc: form.isrc.trim() || null,
        lyrics: form.lyrics.trim() || null,
      };
      if (artworkCleared) edits.clearArtwork = true;
      else if (artworkChanged && form.artworkDataUrl?.startsWith('data:')) {
        edits.artworkDataUrl = form.artworkDataUrl;
      }

      const result = await desktop.metadata.save(track.videoId, edits);
      usePlayer.setState((state) => {
        const nextArtwork = result.track.artworkPath ?? null;
        const nextNowPlaying =
          state.nowPlaying?.videoId === track.videoId
            ? {
                ...state.nowPlaying,
                title: result.track.title,
                artist: result.track.artist,
                artworkUrl: nextArtwork,
              }
            : state.nowPlaying;
        const nextQueue = state.queue.map((item) =>
          item.track.videoId === track.videoId
            ? {
                ...item,
                track: {
                  ...item.track,
                  title: result.track.title,
                  artists: result.track.artist ? [{ name: result.track.artist, id: null }] : item.track.artists,
                  album: result.track.album ? { name: result.track.album, id: item.track.album?.id ?? null } : item.track.album,
                  thumbnail: nextArtwork,
                },
              }
            : item,
        );
        return { nowPlaying: nextNowPlaying, queue: nextQueue };
      });
      await queryClient.invalidateQueries({ queryKey: ['music'] });
      if (result.storage === 'pending-sync') {
        toast('Saved to library · syncing file tags in background');
      } else if (result.storage === 'file-and-library') {
        toast('Saved to file and library');
      } else {
        toast('Saved to Breve library (file tags unchanged)');
      }
      close();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save tags';
      setErrorLine(msg);
      toast(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="relative flex w-[min(560px,calc(100vw-32px))] animate-zoom flex-col overflow-hidden rounded-2xl border border-white/22 bg-[rgba(24,24,28,0.82)] text-white shadow-[inset_0_0.5px_0_rgba(255,255,255,0.35),0_24px_64px_rgba(0,0,0,0.58)] [backdrop-filter:blur(28px)_saturate(180%)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-tags-title"
    >
      <div className="flex items-center justify-between border-b border-white/12 px-5 py-3.5">
        <div>
          <h2 id="edit-tags-title" className="text-[17px] leading-[22px] font-bold tracking-[-0.01em]">
            Edit Tags
          </h2>
          <p className="text-[12px] text-white/55">Lossless metadata write (no audio re-encoding)</p>
        </div>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/16 bg-white/10 px-3 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-white/18 disabled:opacity-50"
          onClick={() => void onEnrich()}
          disabled={enriching || saving || loading}
        >
          {enriching ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
          Fetch / Re-enrich
        </button>
      </div>

      <div className="max-h-[min(540px,calc(100vh-200px))] space-y-3 overflow-y-auto px-5 py-4 [scrollbar-width:thin]">
        {loading && (
          <div className="flex items-center gap-2 text-[12px] text-white/60">
            <Loader2 size={13} className="animate-spin" />
            Reading embedded tags…
          </div>
        )}
        {albumPromptOpen && (
          <div className="rounded-xl border border-white/12 bg-white/[0.05] p-3">
            <label className={labelCls}>Album Lookup Query</label>
            <div className="flex items-center gap-2">
              <input
                className={inputCls}
                value={albumQuery}
                onChange={(e) => setAlbumQuery(e.target.value)}
                placeholder="Enter album or release name…"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void onEnrich(albumQuery);
                  }
                }}
              />
              <button
                type="button"
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-white/16 bg-white/12 px-3 text-[12px] font-medium text-white hover:bg-white/20 disabled:opacity-50"
                onClick={() => void onEnrich(albumQuery)}
                disabled={enriching || saving || loading}
              >
                <Search size={13} />
                Search Releases
              </button>
            </div>
          </div>
        )}
        {statusLine && (
          <div className="rounded-[10px] border border-white/12 bg-white/[0.06] px-3 py-1.5 text-[12px] text-white/85">
            {statusLine}
          </div>
        )}
        {errorLine && (
          <div className="rounded-[10px] border border-red-400/30 bg-red-500/15 px-3 py-1.5 text-[12px] text-red-200">
            {errorLine}
          </div>
        )}
        {candidates.length > 0 && (
          <div className="space-y-1.5 rounded-xl border border-white/12 bg-white/[0.04] p-2.5">
            <div className="text-[11px] font-medium text-white/55">Select Release Match</div>
            <div className="max-h-44 space-y-1 overflow-y-auto [scrollbar-width:thin]">
              {candidates.map((cand) => (
                <button
                  key={cand.id}
                  type="button"
                  disabled={selectingId === cand.id}
                  onClick={() => void onSelectCandidate(cand)}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-start transition-colors hover:bg-white/10 disabled:opacity-50"
                >
                  <div className="size-9 shrink-0 overflow-hidden rounded-md bg-white/10">
                    {cand.artworkUrl ? (
                      <img src={cand.artworkUrl} alt="" className="size-full object-cover" loading="lazy" />
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-medium text-white">{cand.title}</div>
                    <div className="truncate text-[11px] text-white/55">
                      {[cand.artist, cand.year, cand.format, cand.label].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-white/35">{cand.id.slice(0, 8)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex items-center gap-4">
          <div className="size-20 shrink-0 overflow-hidden rounded-[12px] border border-white/14 bg-white/5">
            {form.artworkDataUrl ? (
              <img src={form.artworkDataUrl} alt="" className="size-full object-cover" />
            ) : (
              <div className="grid size-full place-items-center text-[11px] text-white/40">No art</div>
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
              Replace Cover
            </button>
            {form.artworkDataUrl && (
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/12 bg-white/5 px-3 py-1.5 text-[12px] text-white/75 hover:bg-white/12"
                onClick={() => {
                  set('artworkDataUrl', null);
                  setArtworkChanged(false);
                  setArtworkCleared(true);
                }}
              >
                <Trash2 size={13} />
                Clear
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls}>Title</label>
            <input className={inputCls} value={form.title} onChange={(e) => set('title', e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Artist</label>
            <input className={inputCls} value={form.artist} onChange={(e) => set('artist', e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Album</label>
            <input className={inputCls} value={form.album} onChange={(e) => set('album', e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Album Artist</label>
            <input className={inputCls} value={form.albumArtist} onChange={(e) => set('albumArtist', e.target.value)} />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div>
            <label className={labelCls}>Track #</label>
            <input className={inputCls} value={form.trackNumber} onChange={(e) => set('trackNumber', e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Disc #</label>
            <input className={inputCls} value={form.discNumber} onChange={(e) => set('discNumber', e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Year</label>
            <input className={inputCls} value={form.year} onChange={(e) => set('year', e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Genre</label>
            <input className={inputCls} value={form.genre} onChange={(e) => set('genre', e.target.value)} />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className={labelCls}>Label</label>
            <input className={inputCls} value={form.label} onChange={(e) => set('label', e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>Copyright</label>
            <input className={inputCls} value={form.copyright} onChange={(e) => set('copyright', e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>ISRC</label>
            <input className={inputCls} value={form.isrc} onChange={(e) => set('isrc', e.target.value)} />
          </div>
        </div>

        <div>
          <label className={labelCls}>Lyrics (LRC / Plain)</label>
          <textarea
            rows={4}
            className={`${inputCls} resize-y font-mono text-[12px]`}
            value={form.lyrics}
            onChange={(e) => set('lyrics', e.target.value)}
            placeholder="[00:12.34] Synced lyrics..."
          />
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-white/12 px-5 py-3">
        <button
          type="button"
          className="rounded-lg px-4 py-2 text-[14px] font-medium text-white/75 hover:bg-white/10"
          onClick={close}
          disabled={saving}
        >
          Cancel
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg bg-white px-5 py-2 text-[14px] font-semibold text-black hover:bg-white/90 disabled:opacity-50"
          onClick={() => void onSave()}
          disabled={saving || loading}
        >
          {saving && <Loader2 size={14} className="animate-spin" />}
          Save
        </button>
      </div>
    </div>
  );
}

export function EditTagsDialog() {
  const track = useEditTags((s) => s.track);

  useEffect(() => {
    if (!track) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [track]);

  if (!track) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-(--z-modal) grid place-items-center bg-black/55 p-4 [backdrop-filter:blur(4px)]"
      onClick={(e) => e.target === e.currentTarget && close()}
    >
      <EditTagsCard track={track} />
    </div>,
    document.body,
  );
}
