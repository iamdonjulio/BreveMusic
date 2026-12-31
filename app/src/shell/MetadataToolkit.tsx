import type { AlbumEnrichFields, EnrichCandidate } from '@bitchord/shared/sources';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { desktop } from '@/desktop';
import { lookupLyrics } from '@/lyrics/repository';

export type MetadataProvider = 'auto' | 'itunes' | 'deezer' | 'musicbrainz' | 'audiometa';

export const METADATA_PROVIDER_OPTIONS: Array<{ value: MetadataProvider; label: string }> = [
  { value: 'auto', label: 'Automatic (provider priority)' },
  { value: 'itunes', label: 'iTunes' },
  { value: 'deezer', label: 'Deezer' },
  { value: 'musicbrainz', label: 'MusicBrainz' },
  { value: 'audiometa', label: 'Audiometa.io' },
];

export type GranularFieldKey =
  | 'trackTitles'
  | 'trackArtists'
  | 'album'
  | 'albumArtist'
  | 'year'
  | 'trackNumbers'
  | 'trackTotal'
  | 'discNumber'
  | 'discTotal'
  | 'genre'
  | 'isrc'
  | 'lyrics'
  | 'label'
  | 'copyright'
  | 'composer'
  | 'comment'
  | 'releaseType'
  | 'explicit'
  | 'upc'
  | 'coverArt';

export const GRANULAR_FIELD_DEFS: Array<{
  key: GranularFieldKey;
  label: string;
  scope: 'release' | 'recording';
}> = [
  { key: 'trackTitles', label: 'Title', scope: 'recording' },
  { key: 'trackArtists', label: 'Artist', scope: 'recording' },
  { key: 'album', label: 'Album', scope: 'release' },
  { key: 'albumArtist', label: 'Album Artist', scope: 'release' },
  { key: 'year', label: 'Date', scope: 'release' },
  { key: 'trackNumbers', label: 'Track #', scope: 'recording' },
  { key: 'trackTotal', label: 'Track Total', scope: 'release' },
  { key: 'discNumber', label: 'Disc #', scope: 'recording' },
  { key: 'discTotal', label: 'Disc Total', scope: 'release' },
  { key: 'genre', label: 'Genre', scope: 'release' },
  { key: 'isrc', label: 'ISRC', scope: 'recording' },
  { key: 'lyrics', label: 'Lyrics', scope: 'recording' },
  { key: 'label', label: 'Label', scope: 'release' },
  { key: 'copyright', label: 'Copyright', scope: 'release' },
  { key: 'composer', label: 'Composer', scope: 'recording' },
  { key: 'comment', label: 'Comment', scope: 'recording' },
  { key: 'releaseType', label: 'Release Type', scope: 'release' },
  { key: 'explicit', label: 'Explicit', scope: 'recording' },
  { key: 'upc', label: 'UPC / Barcode', scope: 'release' },
  { key: 'coverArt', label: 'Cover Art', scope: 'release' },
];

export const DEFAULT_ALBUM_FIELDS: Record<GranularFieldKey, boolean> = {
  trackTitles: true,
  trackArtists: true,
  album: true,
  albumArtist: true,
  year: true,
  trackNumbers: true,
  trackTotal: true,
  discNumber: true,
  discTotal: true,
  genre: true,
  isrc: true,
  lyrics: false,
  label: true,
  copyright: true,
  composer: false,
  comment: false,
  releaseType: true,
  explicit: false,
  upc: true,
  coverArt: true,
};

export function sourceBadgeLabel(source?: EnrichCandidate['source']): string {
  if (source === 'itunes') return 'iTunes';
  if (source === 'deezer') return 'Deezer';
  if (source === 'audiometa') return 'Audiometa';
  return 'MB';
}

export function MetadataSourceSelect({
  value,
  onChange,
  disabled,
}: {
  value: MetadataProvider;
  onChange: (next: MetadataProvider) => void;
  disabled?: boolean;
}) {
  const { data: audiometaConfig } = useQuery({
    queryKey: ['audiometa', 'config'],
    queryFn: () => desktop?.audiometa?.getConfig?.() ?? { configured: false },
    enabled: Boolean(desktop?.audiometa?.getConfig),
    staleTime: 30_000,
  });
  const options = audiometaConfig?.configured
    ? METADATA_PROVIDER_OPTIONS
    : METADATA_PROVIDER_OPTIONS.filter((opt) => opt.value !== 'audiometa');

  return (
    <select
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as MetadataProvider)}
      className="rounded-lg border border-white/14 bg-[#1c1c1e] px-2.5 py-1.5 text-[12px] text-white/90 focus:border-white/35 focus:outline-none disabled:opacity-50"
      title="Where to look up song info."
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}

export function GranularFieldSelector({
  fields,
  onChange,
  onSelectAll,
  onSelectEmptyOnly,
  onSelectNone,
  allowedKeys,
}: {
  fields: Record<GranularFieldKey, boolean>;
  onChange: (key: GranularFieldKey) => void;
  onSelectAll: () => void;
  onSelectEmptyOnly?: () => void;
  onSelectNone: () => void;
  allowedKeys?: GranularFieldKey[];
}) {
  const defs = allowedKeys
    ? GRANULAR_FIELD_DEFS.filter((d) => allowedKeys.includes(d.key))
    : GRANULAR_FIELD_DEFS;

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-medium uppercase tracking-wider text-white/60">
          Fields to apply
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onSelectAll}
            title="Replace every selected field."
            className="rounded-md bg-white/[0.07] px-2 py-0.5 text-[11px] text-white/75 hover:bg-white/[0.14] hover:text-white"
          >
            All
          </button>
          {onSelectEmptyOnly && (
            <button
              type="button"
              onClick={onSelectEmptyOnly}
              title="Only fill in blank fields."
              className="rounded-md bg-white/[0.07] px-2 py-0.5 text-[11px] text-white/75 hover:bg-white/[0.14] hover:text-white"
            >
              Empty only
            </button>
          )}
          <button
            type="button"
            onClick={onSelectNone}
            title="Uncheck everything."
            className="rounded-md bg-white/[0.07] px-2 py-0.5 text-[11px] text-white/75 hover:bg-white/[0.14] hover:text-white"
          >
            None
          </button>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {defs.map((def) => {
          const active = Boolean(fields[def.key]);
          return (
            <button
              key={def.key}
              type="button"
              onClick={() => onChange(def.key)}
              className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                active
                  ? 'border-white/30 bg-white/15 text-white'
                  : 'border-white/10 bg-white/[0.03] text-white/60 hover:bg-white/[0.08] hover:text-white/85'
              }`}
              title={`${def.label} (${def.scope === 'release' ? 'Release-level' : 'Track-level'})`}
            >
              {def.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export const COVER_RESIZE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Original' },
  { value: 1000, label: '1000 × 1000' },
  { value: 600, label: '600 × 600' },
  { value: 500, label: '500 × 500' },
  { value: 300, label: '300 × 300' },
];

export function estimateDataUrlBytes(dataUrl: string | null): number | null {
  if (!dataUrl || !dataUrl.startsWith('data:')) return null;
  const idx = dataUrl.indexOf(',');
  if (idx < 0) return null;
  const b64 = dataUrl.slice(idx + 1);
  return Math.floor((b64.length * 3) / 4);
}

export function formatBytesCompact(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function resizeArtworkDataUrl(dataUrl: string, targetMaxPx: number): Promise<string> {
  if (!targetMaxPx || targetMaxPx <= 0) return dataUrl;
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h || (w <= targetMaxPx && h <= targetMaxPx)) {
        resolve(dataUrl);
        return;
      }
      const scale = Math.min(targetMaxPx / w, targetMaxPx / h);
      const outW = Math.max(1, Math.round(w * scale));
      const outH = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, outW, outH);
      try {
        resolve(canvas.toDataURL('image/jpeg', 0.92));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

export function useImageDimensions(src: string | null): { width: number; height: number } | null {
  const [dims, setDims] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    if (!src) {
      setDims(null);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (!cancelled && img.naturalWidth && img.naturalHeight) {
        setDims({ width: img.naturalWidth, height: img.naturalHeight });
      }
    };
    img.onerror = () => {
      if (!cancelled) setDims(null);
    };
    img.src = src;
    return () => {
      cancelled = true;
    };
  }, [src]);
  return dims;
}

export async function findOnlineLyrics(params: {
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationSec?: number | null;
}): Promise<{ lyrics: string; source: string } | null> {
  const res = await lookupLyrics(
    {
      videoId: params.id,
      title: params.title,
      artist: params.artist,
      album: params.album || null,
      durationMs: params.durationSec ? Math.round(params.durationSec * 1000) : 0,
    },
    { ignoreLocal: true },
  );
  if (!res) return null;
  if (res.lrc?.trim()) {
    return { lyrics: res.lrc.trim(), source: res.label || res.source };
  }
  if (res.lines?.length) {
    const text = res.lines.map((l) => l.text).filter(Boolean).join('\n').trim();
    if (text) return { lyrics: text, source: res.label || res.source };
  }
  return null;
}

export function ReadOnlyDetailsPanel({
  metadataRows,
  releaseRows,
  audioRows,
}: {
  metadataRows: Array<[string, string | null | undefined]>;
  releaseRows: Array<[string, string | null | undefined]>;
  audioRows: Array<[string, string | null | undefined]>;
}) {
  const renderSection = (title: string, rows: Array<[string, string | null | undefined]>) => (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
      <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-white/60">{title}</div>
      <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1 text-[12px]">
        {rows.map(([label, val]) => (
          <div key={label} className="contents">
            <dt className="text-white/60">{label}</dt>
            <dd className="min-w-0 truncate text-white/90" title={val || 'Unavailable'}>
              {val?.trim() || '—'}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );

  return (
    <div className="space-y-3">
      {renderSection('Metadata', metadataRows)}
      {renderSection('Release', releaseRows)}
      {renderSection('Audio', audioRows)}
    </div>
  );
}
