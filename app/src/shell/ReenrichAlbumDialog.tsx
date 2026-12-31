import type { AlbumEnrichFields, EnrichCandidate, EnrichTrackEntry } from '@bitchord/shared/sources';
import { Loader2, Search, Sparkles, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { desktop } from '@/desktop';
import { closeReenrichAlbum, openReenrichAlbum, type ReenrichAlbumTarget, useReenrichAlbumStore } from './metadataDialogStore';
import { queryClient } from '@/lib/queryClient';
import { usePlayer } from '@/state/player';
import { toast } from '@/state/toast';
import {
  COVER_RESIZE_OPTIONS,
  DEFAULT_ALBUM_FIELDS,
  GranularFieldSelector,
  type GranularFieldKey,
  type MetadataProvider,
  MetadataSourceSelect,
  resizeArtworkDataUrl,
  sourceBadgeLabel,
} from './MetadataToolkit';

export { openReenrichAlbum };
const close = closeReenrichAlbum;

const inputCls =
  'w-full rounded-lg border border-white/14 bg-white/[0.06] px-2.5 py-1.5 text-[13px] text-white placeholder:text-white/45 focus:border-white/35 focus:outline-none';

function cleanAlbumQuery(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*(?:rip|flac|wav|mp3|alac|cd\d*|ost|motion picture|soundtrack|16bit|24bit|\d{4})[^)]*\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanArtistQuery(raw: string): string {
  const s = cleanAlbumQuery(raw);
  return /^(unknown artist|unknown|various artists|acds?)$/i.test(s) ? '' : s;
}

function ReenrichAlbumCard({ target }: { target: ReenrichAlbumTarget }) {
  const [albumQuery, setAlbumQuery] = useState(() => cleanAlbumQuery(target.albumTitle));
  const [artistQuery, setArtistQuery] = useState(() => cleanArtistQuery(target.albumArtist));
  const [overwriteLocked, setOverwriteLocked] = useState(false);
  const [provider, setProvider] = useState<MetadataProvider>('auto');
  const [targetResizePx, setTargetResizePx] = useState<number>(0);
  const [fields, setFields] = useState<Record<GranularFieldKey, boolean>>({ ...DEFAULT_ALBUM_FIELDS });
  const toggleField = (k: GranularFieldKey) =>
    setFields((prev) => ({ ...prev, [k]: !prev[k] }));
  const selectAllFields = () => {
    const next = { ...fields };
    for (const k of Object.keys(next) as GranularFieldKey[]) next[k] = true;
    setFields(next);
  };
  const selectNoneFields = () => {
    const next = { ...fields };
    for (const k of Object.keys(next) as GranularFieldKey[]) next[k] = false;
    setFields(next);
  };
  const [searching, setSearching] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<EnrichCandidate[]>([]);
  const [statusLine, setStatusLine] = useState<string | null>(null);
  const [errorLine, setErrorLine] = useState<string | null>(null);
  const [previewCandId, setPreviewCandId] = useState<string | null>(null);
  const [previewTracks, setPreviewTracks] = useState<EnrichTrackEntry[]>([]);
  const [previewLoading, setPreviewLoading] = useState(false);

  const onPreviewCandidate = async (cand: EnrichCandidate, e: React.MouseEvent) => {
    e.stopPropagation();
    if (previewCandId === cand.id) {
      setPreviewCandId(null);
      setPreviewTracks([]);
      return;
    }
    if (!desktop?.metadata?.enrich) return;
    setPreviewCandId(cand.id);
    setPreviewLoading(true);
    try {
      const res = await desktop.metadata.enrich({
        title: '',
        album: cand.title,
        artist: cand.artist ?? '',
        releaseId: cand.id,
        includeTracks: true,
        needArtwork: false,
        needLyrics: false,
      });
      setPreviewTracks(res.tracks ?? []);
    } catch {
      setPreviewTracks([]);
    } finally {
      setPreviewLoading(false);
    }
  };

  const runSearch = useCallback(async (album: string, artist: string, activeProvider: MetadataProvider = provider) => {
    if (!desktop?.metadata?.enrich) return;
    if (!album.trim()) {
      setStatusLine('Enter an album name to search.');
      return;
    }
    setSearching(true);
    setErrorLine(null);
    setStatusLine('Searching metadata providers…');
    try {
      const res = await desktop.metadata.enrich({
        title: '',
        album: album.trim(),
        artist: artist.trim(),
        provider: activeProvider,
        needArtwork: false,
        needLyrics: false,
      });
      setCandidates(res.candidates ?? []);
      setStatusLine(res.statusMessage);
      if (res.error) setErrorLine(res.error);
    } catch (err) {
      setErrorLine(err instanceof Error ? err.message : String(err));
      setStatusLine(null);
    } finally {
      setSearching(false);
    }
  }, []);

  useEffect(() => {
    void runSearch(cleanAlbumQuery(target.albumTitle), cleanArtistQuery(target.albumArtist));
  }, [target, runSearch]);

  const onApplyCandidate = async (cand: EnrichCandidate) => {
    if (!desktop?.metadata?.saveAlbum || applyingId) return;
    setApplyingId(cand.id);
    setErrorLine(null);
    setStatusLine(`Applying “${cand.title}” and fetching cover art…`);
    try {
      let artworkDataUrl: string | null = null;
      let tracklist: EnrichTrackEntry[] = [];
      if (desktop.metadata.enrich) {
        const artRes = await desktop.metadata.enrich({
          title: '',
          album: cand.title,
          artist: cand.artist ?? '',
          releaseId: cand.id,
          artworkUrl: cand.highResArtworkUrl ?? cand.artworkUrl,
          includeTracks: fields.trackTitles || fields.trackArtists || fields.trackNumbers || fields.discNumber || fields.isrc,
          needArtwork: fields.coverArt,
          needLyrics: false,
        });
        artworkDataUrl = artRes.fields.artworkDataUrl ?? null;
        if (artworkDataUrl && targetResizePx > 0) {
          artworkDataUrl = await resizeArtworkDataUrl(artworkDataUrl, targetResizePx);
        }
        tracklist = artRes.tracks ?? [];
      }

      const yearNum = cand.year ? Number.parseInt(cand.year, 10) : null;
      const result = await desktop.metadata.saveAlbum({
        albumId: target.albumId,
        trackIds: target.trackIds,
        album: cand.title,
        albumArtist: cand.artist || artistQuery.trim() || null,
        artist: cand.artist || null,
        year: Number.isFinite(yearNum) && yearNum! > 0 ? yearNum : null,
        genre: cand.genre || (cand.source === 'itunes' ? cand.format : null),
        label: cand.label || null,
        upc: cand.upc || null,
        releaseType: cand.releaseType || null,
        trackTotal: cand.trackTotal ?? null,
        discTotal: cand.discTotal ?? null,
        releaseMbid: cand.id,
        artworkDataUrl,
        overwriteLocked,
        fields: fields as AlbumEnrichFields,
        tracks: tracklist,
      });

      const updatedById = new Map(result.tracks.map((t) => [t.id, t]));
      usePlayer.setState((state) => {
        const playingUpdate = state.nowPlaying ? updatedById.get(state.nowPlaying.videoId) : undefined;
        const nextNowPlaying = playingUpdate
          ? {
              ...state.nowPlaying!,
              title: playingUpdate.title,
              artist: playingUpdate.artist,
              artworkUrl: playingUpdate.artworkPath ?? state.nowPlaying!.artworkUrl,
            }
          : state.nowPlaying;
        const nextQueue = state.queue.map((item) => {
          const u = updatedById.get(item.track.videoId);
          if (!u) return item;
          return {
            ...item,
            track: {
              ...item.track,
              album: u.album ? { name: u.album, id: target.albumId } : item.track.album,
              artists: u.artist ? [{ name: u.artist, id: null }] : item.track.artists,
              thumbnail: u.artworkPath ?? item.track.thumbnail,
            },
          };
        });
        return { nowPlaying: nextNowPlaying, queue: nextQueue };
      });

      await queryClient.invalidateQueries({ queryKey: ['music'] });
      const skippedNote =
        result.skippedLockedCount > 0 ? ` (${result.skippedLockedCount} locked skipped)` : '';
      toast(
        `Updated ${result.updatedCount} track${result.updatedCount === 1 ? '' : 's'}${skippedNote} · syncing file tags in background`,
      );
      close();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorLine(msg);
      toast(msg);
    } finally {
      setApplyingId(null);
    }
  };

  return (
    <div
      className="relative flex w-[min(540px,calc(100vw-32px))] animate-zoom flex-col overflow-hidden rounded-2xl border border-white/22 bg-[rgba(24,24,28,0.86)] text-white shadow-[inset_0_0.5px_0_rgba(255,255,255,0.35),0_24px_64px_rgba(0,0,0,0.58)] [backdrop-filter:blur(28px)_saturate(180%)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reenrich-album-title"
    >
      <div className="flex items-center justify-between border-b border-white/12 px-5 py-3.5">
        <div className="flex items-center gap-2">
          <Sparkles size={16} className="text-white/80" />
          <div>
            <h2 id="reenrich-album-title" className="text-[17px] leading-[22px] font-bold tracking-[-0.01em]">
              Re-enrich Album
            </h2>
            <p className="text-[12px] text-white/65">
              Updates album info (cover, year, genre, label) across all tracks while keeping each song&apos;s title, artist, track number, and lyrics separate.
            </p>
          </div>
        </div>
        <button
          type="button"
          className="grid size-7 place-items-center rounded-full text-white/70 hover:bg-white/12 hover:text-white"
          aria-label="Close"
          onClick={close}
        >
          <X size={16} />
        </button>
      </div>

      <div className="max-h-[min(560px,calc(100vh-150px))] space-y-3 overflow-y-auto px-5 py-4 [scrollbar-width:thin]">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-white/55">Album</label>
            <input
              className={inputCls}
              value={albumQuery}
              onChange={(e) => setAlbumQuery(e.target.value)}
              placeholder="Album title…"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void runSearch(albumQuery, artistQuery);
                }
              }}
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-white/55">Album Artist</label>
            <div className="flex items-center gap-2">
              <input
                className={inputCls}
                value={artistQuery}
                onChange={(e) => setArtistQuery(e.target.value)}
                placeholder="Artist (optional)…"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void runSearch(albumQuery, artistQuery);
                  }
                }}
              />
              <button
                type="button"
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-white/16 bg-white/12 px-3 text-[12px] font-medium text-white hover:bg-white/20 disabled:opacity-50"
                onClick={() => void runSearch(albumQuery, artistQuery)}
                disabled={searching || Boolean(applyingId)}
              >
                {searching ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
                Search
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MetadataSourceSelect value={provider} onChange={setProvider} disabled={searching || Boolean(applyingId)} />
            <select
              value={targetResizePx}
              onChange={(e) => setTargetResizePx(Number(e.target.value))}
              className="rounded-lg border border-white/14 bg-[#1c1c1e] px-2 py-1.5 text-[12px] text-white/85 focus:border-white/35 focus:outline-none"
              title="Resize cover on save"
            >
              {COVER_RESIZE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  Resize cover on save: {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <GranularFieldSelector
          fields={fields}
          onChange={toggleField}
          onSelectAll={selectAllFields}
          onSelectNone={selectNoneFields}
        />

        <label className="flex cursor-pointer items-center gap-2 text-[12px] text-white/75 select-none">
          <input
            type="checkbox"
            checked={overwriteLocked}
            onChange={(e) => setOverwriteLocked(e.target.checked)}
            className="size-3.5 rounded accent-white"
          />
          Overwrite manually locked tracks
        </label>

        {statusLine && (
          <div className="rounded-lg border border-white/12 bg-white/[0.06] px-3 py-1.5 text-[12px] text-white/85">
            {statusLine}
          </div>
        )}
        {errorLine && (
          <div className="rounded-lg border border-red-400/30 bg-red-500/15 px-3 py-1.5 text-[12px] text-red-200">
            {errorLine}
          </div>
        )}

        <div className="max-h-48 space-y-1 overflow-y-auto rounded-xl border border-white/12 bg-white/[0.04] p-2 [scrollbar-width:thin]">
          {candidates.length === 0 && !searching && (
            <p className="py-6 text-center text-[12px] text-white/60">No release candidates yet</p>
          )}
          {candidates.map((cand) => (
            <div
              key={cand.id}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 transition-colors hover:bg-white/10"
            >
              <button
                type="button"
                disabled={Boolean(applyingId)}
                onClick={() => void onApplyCandidate(cand)}
                className="flex min-w-0 flex-1 items-center gap-2.5 text-start disabled:opacity-50"
              >
                <div className="size-10 shrink-0 overflow-hidden rounded-md bg-white/10">
                  {cand.artworkUrl ? (
                    <img src={cand.artworkUrl} alt="" className="size-full object-cover" loading="lazy" />
                  ) : null}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-white">{cand.title}</div>
                  <div className="truncate text-[11px] text-white/55">
                    {[cand.artist, cand.year, cand.format, cand.label].filter(Boolean).join(' · ')}
                  </div>
                </div>
                {applyingId === cand.id ? (
                  <Loader2 size={14} className="shrink-0 animate-spin text-white/75" />
                ) : (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="rounded-md bg-white/12 px-1.5 py-0.5 text-[10px] font-medium text-white/80">
                      {sourceBadgeLabel(cand.source)}
                    </span>
                    <span className="font-mono text-[10px] text-white/60">
                      {cand.id.replace(/^(itunes|deezer|audiometa):/, '').slice(0, 8)}
                    </span>
                  </div>
                )}
              </button>
              <button
                type="button"
                onClick={(e) => void onPreviewCandidate(cand, e)}
                className="shrink-0 rounded-md border border-white/14 bg-white/[0.06] px-2 py-1 text-[10px] font-medium text-white/80 hover:bg-white/15"
              >
                {previewCandId === cand.id ? 'Hide' : 'Preview'}
              </button>
            </div>
          ))}
        </div>

        {previewCandId && (
          <div className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-white/12 bg-white/[0.03] p-2.5 text-[11px] [scrollbar-width:thin]">
            <div className="font-medium text-white/80">Current vs. Fetched</div>
            {previewLoading ? (
              <div className="flex items-center gap-1.5 py-2 text-white/60">
                <Loader2 size={12} className="animate-spin" /> Loading tracklist…
              </div>
            ) : previewTracks.length === 0 ? (
              <div className="text-white/60">No tracklist returned for this release.</div>
            ) : (
              <div className="space-y-1">
                {Array.from({ length: Math.max(target.trackIds.length, previewTracks.length) }).map((_, i) => {
                  const cur = target.trackNames?.[i] ?? `Song ${i + 1}`;
                  const fetched = previewTracks[i];
                  return (
                    <div key={i} className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-white/75">
                      <span className="truncate" title={cur}>{cur}</span>
                      <span className="text-white/45">→</span>
                      <span className="truncate text-white" title={fetched ? `${fetched.title} · ${fetched.artist ?? ''}` : 'Unmatched'}>
                        {fetched ? `Track ${fetched.trackNumber ?? i + 1}: ${fetched.title}` : '—'}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function ReenrichAlbumDialog() {
  const target = useReenrichAlbumStore((s) => s.target);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target]);

  if (!target) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-(--z-modal) grid place-items-center bg-black/55 p-4 [backdrop-filter:blur(4px)]"
      onClick={(e) => e.target === e.currentTarget && close()}
    >
      <ReenrichAlbumCard target={target} />
    </div>,
    document.body,
  );
}
