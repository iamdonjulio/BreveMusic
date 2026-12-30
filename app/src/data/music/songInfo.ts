import type { SourceTrack } from '@bitchord/shared/sources';
import { desktop } from '@/desktop';
import type { Track } from '@/data/music/types';

export interface SongCredit {
  role: string;
  names: string[];
  text: string;
}

export interface SongInfoData {
  sourceTrack: SourceTrack | null;
  album: string | null;
  artist: string | null;
  releaseYear: string | null;
  releaseDate: string | null;
  credits: SongCredit[];
  webLookupAttempted: boolean;
}

export interface MusicBrainzMatch {
  album: string | null;
  artist: string | null;
  releaseDate: string | null;
}

interface MusicBrainzRecording {
  title?: string;
  'first-release-date'?: string;
  'artist-credit'?: Array<{
    name?: string;
    joinphrase?: string;
    artist?: { name?: string };
  }>;
  releases?: Array<{
    title?: string;
    date?: string;
  }>;
}

const MB_CACHE_KEY = 'bitchord:mb-song-info:v1';
const MB_HIT_TTL_MS = 7 * 24 * 60 * 60_000;
const MB_MISS_TTL_MS = 60 * 60_000;
const MB_MAX_ENTRIES = 200;

interface CachedMbEntry {
  at: number;
  match: MusicBrainzMatch | null;
}

const mbMemoryCache = new Map<string, CachedMbEntry>();

function readMbStorageCache(): Record<string, CachedMbEntry> {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(MB_CACHE_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, CachedMbEntry>) : {};
  } catch {
    return {};
  }
}

function writeMbStorageCache(entries: Record<string, CachedMbEntry>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const keys = Object.keys(entries);
    if (keys.length > MB_MAX_ENTRIES) {
      keys.sort((a, b) => (entries[a]?.at ?? 0) - (entries[b]?.at ?? 0));
      for (const k of keys.slice(0, keys.length - MB_MAX_ENTRIES)) {
        delete entries[k];
      }
    }
    localStorage.setItem(MB_CACHE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function getCachedMbMatch(key: string): { hit: boolean; match: MusicBrainzMatch | null } {
  const now = Date.now();
  const mem = mbMemoryCache.get(key);
  if (mem) {
    const ttl = mem.match ? MB_HIT_TTL_MS : MB_MISS_TTL_MS;
    if (now - mem.at < ttl) return { hit: true, match: mem.match };
    mbMemoryCache.delete(key);
  }
  const disk = readMbStorageCache();
  const entry = disk[key];
  if (entry) {
    const ttl = entry.match ? MB_HIT_TTL_MS : MB_MISS_TTL_MS;
    if (now - entry.at < ttl) {
      mbMemoryCache.set(key, entry);
      return { hit: true, match: entry.match };
    }
  }
  return { hit: false, match: null };
}

function setCachedMbMatch(key: string, match: MusicBrainzMatch | null): void {
  const entry: CachedMbEntry = { at: Date.now(), match };
  mbMemoryCache.set(key, entry);
  const disk = readMbStorageCache();
  disk[key] = entry;
  writeMbStorageCache(disk);
}

/** Clears the in-memory MusicBrainz lookup cache (useful in tests). */
export function clearSongInfoLookupCache(): void {
  mbMemoryCache.clear();
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(MB_CACHE_KEY);
  } catch {
    // Ignore.
  }
}

function isUnknownPlaceholder(value: string | null | undefined): boolean {
  if (!value?.trim()) return true;
  return /^(unknown artist|unknown album|various artists)$/i.test(value.trim());
}

function cleanQueryTerm(value: string): string {
  return value.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
}

function pickBestRecording(
  recordings: MusicBrainzRecording[],
  preferredAlbum: string | null | undefined,
): MusicBrainzMatch | null {
  if (!recordings.length) return null;
  const albumNeedle = preferredAlbum && !isUnknownPlaceholder(preferredAlbum) ? preferredAlbum.trim().toLowerCase() : '';

  let best: MusicBrainzRecording = recordings[0]!;
  let bestScore = -1;

  for (const rec of recordings) {
    let score = 0;
    const releaseTitle = rec.releases?.[0]?.title ?? '';
    const hasMatchingRelease =
      albumNeedle.length > 0 &&
      rec.releases?.some((r) => {
        const t = r.title?.trim().toLowerCase() ?? '';
        return t === albumNeedle || t.includes(albumNeedle) || albumNeedle.includes(t);
      });
    if (hasMatchingRelease) score += 3;
    if (rec['first-release-date']?.trim() || rec.releases?.[0]?.date?.trim()) score += 2;
    if (releaseTitle.trim()) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = rec;
    }
  }

  const matchingRelease = albumNeedle
    ? best.releases?.find((r) => {
        const t = r.title?.trim().toLowerCase() ?? '';
        return t === albumNeedle || t.includes(albumNeedle) || albumNeedle.includes(t);
      })
    : undefined;
  const release = matchingRelease ?? best.releases?.[0];
  const releaseDate = best['first-release-date']?.trim() || release?.date?.trim() || null;
  const album = release?.title?.trim() || null;
  const artistText = best['artist-credit']
    ?.map((c) => `${c.name ?? c.artist?.name ?? ''}${c.joinphrase ?? ''}`)
    .join('')
    .trim();

  if (!releaseDate && !album && !artistText) return null;
  return {
    album,
    artist: artistText || null,
    releaseDate,
  };
}

/**
 * Optional, cached MusicBrainz recording lookup for missing local tag fields
 * (such as release date). Gracefully returns null on offline/error/no-match.
 */
export async function lookupMusicBrainzMetadata(
  title: string,
  artist: string | null | undefined,
  album: string | null | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<MusicBrainzMatch | null> {
  const cleanTitle = cleanQueryTerm(title);
  if (!cleanTitle) return null;

  const hasArtist = !isUnknownPlaceholder(artist);
  const hasAlbum = !isUnknownPlaceholder(album);
  if (!hasArtist && !hasAlbum) return null;

  const cacheKey = `${hasArtist ? artist!.trim().toLowerCase() : ''}::${hasAlbum ? album!.trim().toLowerCase() : ''}::${cleanTitle.toLowerCase()}`;
  const cached = getCachedMbMatch(cacheKey);
  if (cached.hit) return cached.match;

  const terms = [`recording:"${cleanTitle}"`];
  if (hasArtist) terms.push(`artist:"${cleanQueryTerm(artist!)}"`);
  else if (hasAlbum) terms.push(`release:"${cleanQueryTerm(album!)}"`);

  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(terms.join(' AND '))}&fmt=json&limit=8`;
  try {
    const response = await fetchFn(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(4500),
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) {
      setCachedMbMatch(cacheKey, null);
      return null;
    }
    const payload = (await response.json()) as { recordings?: MusicBrainzRecording[] };
    const match = Array.isArray(payload.recordings) ? pickBestRecording(payload.recordings, album) : null;
    setCachedMbMatch(cacheKey, match);
    return match;
  } catch {
    return null;
  }
}

/** Loads Song Info metadata from SQLite and optionally queries MusicBrainz for missing tags. */
export async function fetchSongInfo(
  videoId: string,
  track: Track,
  preloadedSourceTrack?: SourceTrack | null,
): Promise<SongInfoData> {
  const sourceTrack =
    preloadedSourceTrack !== undefined
      ? preloadedSourceTrack
      : desktop?.library
        ? await desktop.library.track(videoId).catch(() => null)
        : null;

  const localArtist =
    sourceTrack?.artist?.trim() ||
    track.artists
      .map((a) => a.name.trim())
      .filter(Boolean)
      .join(', ') ||
    null;
  const localAlbum = sourceTrack?.album?.trim() || track.album?.name?.trim() || null;
  const localYear = sourceTrack?.year ? String(sourceTrack.year) : null;

  const missingReleaseDate = !localYear;
  const missingAlbum = isUnknownPlaceholder(localAlbum);
  const missingArtist = isUnknownPlaceholder(localArtist);

  let mb: MusicBrainzMatch | null = null;
  let webLookupAttempted = false;
  if (missingReleaseDate || missingAlbum || missingArtist) {
    webLookupAttempted = true;
    mb = await lookupMusicBrainzMetadata(sourceTrack?.title || track.title, localArtist, localAlbum);
  }

  const releaseDate = localYear ?? mb?.releaseDate ?? null;
  const releaseYear = localYear ?? (mb?.releaseDate ? mb.releaseDate.slice(0, 4) : null);

  return {
    sourceTrack,
    album: !missingAlbum ? localAlbum : (mb?.album ?? localAlbum),
    artist: !missingArtist ? localArtist : (mb?.artist ?? localArtist),
    releaseYear,
    releaseDate,
    credits: [],
    webLookupAttempted,
  };
}
