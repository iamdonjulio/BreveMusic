import type { Track } from '@/data/music/types';

export interface SongCredit {
  role: string;
  names: string[];
  text: string;
}

export interface SongInfoData {
  album: string | null;
  releaseYear: string | null;
  releaseDate: string | null;
  views: string | null;
  likes: string | null;
  comments: string | null;
  credits: SongCredit[];
  failed: boolean;
}

export function compactCount(raw: string): string {
  if (!/^\d+$/.test(raw.trim())) return raw;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) return raw;
  const units: [number, string][] = [
    [1_000_000_000, 'B'],
    [1_000_000, 'M'],
    [1_000, 'K'],
  ];
  for (const [unit, suffix] of units) {
    if (n >= unit) {
      const whole = Math.floor(n / unit);
      if (whole >= 10) return `${whole}${suffix}`;
      const tenth = Math.floor(((n % unit) * 10) / unit);
      return tenth === 0 ? `${whole}${suffix}` : `${whole}.${tenth}${suffix}`;
    }
  }
  return String(n);
}

/** Loads Song Info metadata for one track from its local track record. */
export async function fetchSongInfo(_videoId: string, track: Track): Promise<SongInfoData> {
  return {
    album: track.album?.name ?? null,
    releaseYear: null,
    releaseDate: null,
    views: null,
    likes: null,
    comments: null,
    credits: [],
    failed: false,
  };
}
