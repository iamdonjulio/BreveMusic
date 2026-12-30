import { isRcloneSourceId, type SourceTrack } from '@bitchord/shared/sources';
import { useQuery } from '@tanstack/react-query';
import { Copy, Loader2 } from 'lucide-react';
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { formatDuration } from '@/components/music/links';
import { desktop } from '@/desktop';
import { fetchSongInfo, type SongInfoData } from '@/data/music/songInfo';
import type { Track } from '@/data/music/types';
import { usePlayer } from '@/state/player';
import { copyText } from '@/state/toast';
import { openEditTags } from './EditTagsDialog';
import { describeStream } from './NerdStats';

/** Track metadata sheet: local file/source telemetry plus optional MusicBrainz lookup for missing tags. */
interface SongInfoState {
  track: Track | null;
}

const useSongInfo = create<SongInfoState>()(() => ({ track: null }));

export function openSongInfo(track: Track): void {
  useSongInfo.setState({ track });
}

const close = () => useSongInfo.setState({ track: null });

export function formatBytes(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatSampleRateBitDepth(sampleRateHz: number | null | undefined, bitDepth: number | null | undefined): string | null {
  const sr = sampleRateHz && Number.isFinite(sampleRateHz) ? `${+(sampleRateHz / 1000).toFixed(1)} kHz` : null;
  const bd = bitDepth && Number.isFinite(bitDepth) ? `${bitDepth}-bit` : null;
  const combined = [sr, bd].filter(Boolean).join(' / ');
  return combined || null;
}

function formatSourceLabel(source: SourceTrack['source'] | undefined, fallbackClient?: string | null): string | null {
  if (!source) return fallbackClient || null;
  if (source === 'local') return 'Local Folder';
  if (isRcloneSourceId(source)) return 'rclone HTTP';
  if (source === 'jellyfin') return 'Jellyfin';
  return fallbackClient || null;
}

function SongInfoCard({ track }: { track: Track }) {
  const nowPlaying = usePlayer((s) => s.nowPlaying);

  const localQuery = useQuery<SourceTrack | null>({
    queryKey: ['music', 'source-track', track.videoId],
    queryFn: () => (desktop?.library ? desktop.library.track(track.videoId).catch(() => null) : Promise.resolve(null)),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const sourceTrack = localQuery.data ?? null;

  const webQuery = useQuery<SongInfoData>({
    queryKey: ['music', 'song-info', track.videoId],
    queryFn: () => fetchSongInfo(track.videoId, track, sourceTrack),
    enabled: localQuery.isFetched,
    staleTime: 10 * 60_000,
    retry: false,
  });

  const info = webQuery.data ?? null;
  const playing =
    nowPlaying && (nowPlaying.videoId === track.videoId || nowPlaying.aliasVideoIds?.includes(track.videoId))
      ? nowPlaying
      : null;

  const trackArtists = track.artists
    .map((a) => a.name.trim())
    .filter(Boolean)
    .join(', ');
  const artistValue = info?.artist || sourceTrack?.artist?.trim() || trackArtists || null;
  const albumValue = info?.album || sourceTrack?.album?.trim() || track.album?.name?.trim() || null;
  const releaseDateValue =
    info?.releaseDate ?? info?.releaseYear ?? (sourceTrack?.year ? String(sourceTrack.year) : null);

  const durationSec = sourceTrack?.duration || track.durationSec || playing?.durationSec || 0;
  const durationValue = durationSec > 0 ? formatDuration(durationSec) : null;
  const formatValue = sourceTrack?.format?.trim() || playing?.format || playing?.stream?.codec || null;
  const sampleBitValue = formatSampleRateBitDepth(
    sourceTrack?.sampleRate ?? playing?.stream?.sampleRateHz ?? null,
    sourceTrack?.bitDepth ?? playing?.stream?.bitDepth ?? null,
  );
  const bitrateKbps = sourceTrack?.bitrate ?? playing?.stream?.bitrateKbps ?? null;
  const bitrateValue = bitrateKbps && Number.isFinite(bitrateKbps) ? `${bitrateKbps} kbps` : null;
  const sizeValue = formatBytes(sourceTrack?.size);
  const sourceValue = formatSourceLabel(sourceTrack?.source, playing?.stream?.client ?? null);
  const pathValue = sourceTrack?.sourcePath?.trim() || null;

  const lookupPending = !localQuery.isFetched || webQuery.isPending;

  const rows: Array<{ label: string; value: string | null; copyable?: boolean; showSpinnerWhileLoading?: boolean }> = [
    { label: 'Artist', value: artistValue, showSpinnerWhileLoading: !artistValue },
    { label: 'Album', value: albumValue, showSpinnerWhileLoading: !albumValue },
    { label: 'Release date', value: releaseDateValue, showSpinnerWhileLoading: !releaseDateValue },
    { label: 'Duration', value: durationValue },
    { label: 'Format', value: formatValue },
    { label: 'Sample Rate / Bit Depth', value: sampleBitValue },
    { label: 'Bitrate', value: bitrateValue },
    { label: 'Size', value: sizeValue },
    { label: 'Source', value: sourceValue },
    { label: 'Path', value: pathValue, copyable: Boolean(pathValue) },
    { label: 'Track ID', value: track.videoId, copyable: true },
  ];

  const streamDetail = playing ? describeStream(playing) : null;
  if (streamDetail) {
    rows.push({ label: 'Stream', value: streamDetail });
  }
  if (playing?.loudnessDb != null) {
    rows.push({ label: 'Loudness', value: `${playing.loudnessDb.toFixed(1)} dB` });
  }

  return (
    <div
      className="relative flex w-[min(410px,calc(100vw-32px))] animate-zoom flex-col overflow-hidden rounded-[26px] border border-white/22 bg-[rgba(24,24,28,0.58)] bg-[linear-gradient(180deg,rgba(255,255,255,0.10)_0%,rgba(255,255,255,0.02)_38%,rgba(0,0,0,0.06)_100%)] text-white shadow-[inset_0_0.5px_0_rgba(255,255,255,0.35),0_24px_64px_rgba(0,0,0,0.52)] [backdrop-filter:blur(28px)_saturate(180%)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="song-info-title"
    >
      <div className="px-5 pt-4 pb-3.5 text-center">
        <h2 id="song-info-title" className="text-[17px] leading-[22px] font-bold tracking-[-0.01em]">
          Song Info
        </h2>
        <p className="mt-1 line-clamp-2 text-[13px] leading-[17px] font-medium text-white/95">{track.title}</p>
        {artistValue && <p className="truncate text-[13px] leading-[17px] text-white/60">{artistValue}</p>}
      </div>

      <dl className="max-h-[min(480px,calc(100vh-200px))] overflow-y-auto border-t border-white/12 px-5 pb-2 [scrollbar-width:none]">
        {rows.map(({ label, value, copyable, showSpinnerWhileLoading }) => (
          <div key={label} className="flex items-baseline justify-between gap-4 border-t border-white/10 py-2.5 first:border-t-0">
            <dt className="w-[144px] shrink-0 text-[13px] leading-[18px] text-white/60">{label}</dt>
            <dd className="min-w-0 flex-1 text-right text-[13px] leading-[18px] break-words select-text">
              {value ? (
                copyable ? (
                  <span className="inline-flex max-w-full items-center justify-end gap-1.5 text-white">
                    <button
                      className="shrink-0 rounded-full p-1 text-white/55 transition-colors hover:bg-white/12 hover:text-white"
                      aria-label={`Copy ${label}`}
                      onClick={() => void copyText(value, `${label} copied`)}
                    >
                      <Copy size={13} />
                    </button>
                    <span className="min-w-0 break-all">{value}</span>
                  </span>
                ) : (
                  <span className="text-white">{value}</span>
                )
              ) : showSpinnerWhileLoading && lookupPending ? (
                <Loader2 size={14} className="ml-auto inline-block align-[-2px] animate-spin text-white/50" aria-label={`Loading ${label}`} />
              ) : (
                <span className="text-white/45">Unavailable</span>
              )}
            </dd>
          </div>
        ))}
      </dl>

      <div className="flex gap-2 border-t border-white/12 p-2">
        {desktop?.metadata && (
          <button
            className="flex-1 rounded-[18px] py-2.5 text-[15px] font-medium text-white/85 hover:bg-white/10"
            onClick={() => {
              close();
              openEditTags(track);
            }}
          >
            Edit Tags
          </button>
        )}
        <button
          className="flex-1 rounded-[18px] py-2.5 text-[15px] font-semibold text-white hover:bg-white/10"
          onClick={close}
        >
          Done
        </button>
      </div>
    </div>
  );
}

/** Mounted once in AppShell. */
export function SongInfoDialog() {
  const track = useSongInfo((s) => s.track);

  useEffect(() => {
    if (!track) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [track]);

  if (!track) return null;

  return createPortal(
    <div className="fixed inset-0 z-(--z-modal) grid place-items-center p-4">
      <div
        className="absolute inset-0 animate-fade bg-black/32 backdrop-blur-[10px] backdrop-saturate-[120%]"
        onPointerDown={close}
        aria-hidden="true"
      />
      <SongInfoCard key={track.videoId} track={track} />
    </div>,
    document.body,
  );
}
