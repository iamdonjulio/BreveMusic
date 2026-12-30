import type { EnrichTagsRequest, EnrichTagsResult } from '@bitchord/shared/sources';
import { logInfo, logWarn } from '../logging/logger';

const USER_AGENT = 'BreveMusic/1.0 (https://github.com/iamdonjulio/BreveMusic)';

/** Strips rip tags, bracketed/parenthetical noise, CD suffixes, and leading track numbers. */
export function sanitizeEnrichQueryTerm(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*(?:rip|flac|wav|mp3|alac|cd\d*|ost|motion picture|soundtrack|think music|sony|t-series|saregama|aditya|lahari|16bit|24bit|\d{4})[^)]*\)/gi, ' ')
    .replace(/\b(?:CD\s*\d+|Disc\s*\d+|FLAC|WAV|ACDRip|WEBRip|320kbps)\b/gi, ' ')
    .replace(/^\d{1,3}\s*[-._]\s*/, '')
    .replace(/["\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isGenericArtistPlaceholder(artist: string | null | undefined): boolean {
  if (!artist?.trim()) return true;
  return /^(unknown artist|unknown|various artists|acds?|va|ost)$/i.test(artist.trim());
}

export function isGenericAlbumPlaceholder(album: string | null | undefined): boolean {
  if (!album?.trim()) return true;
  return /^(unknown album|unknown|acds?|music|songs)$/i.test(album.trim());
}

interface MbRecording {
  title?: string;
  'first-release-date'?: string;
  'artist-credit'?: Array<{ name?: string; joinphrase?: string; artist?: { name?: string } }>;
  releases?: Array<{
    id?: string;
    title?: string;
    date?: string;
    'label-info'?: Array<{ label?: { name?: string } }>;
  }>;
}

async function queryMusicBrainz(query: string): Promise<{ recordings: MbRecording[]; status: number; error?: string }> {
  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(query)}&fmt=json&limit=8`;
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(7000),
    });
    logInfo('enrich', `MusicBrainz query="${query}" -> HTTP ${res.status}`);
    if (!res.ok) {
      const msg = `MusicBrainz HTTP ${res.status} (${res.statusText || 'error'})`;
      logWarn('enrich', msg);
      return { recordings: [], status: res.status, error: msg };
    }
    const data = (await res.json()) as { recordings?: MbRecording[] };
    return { recordings: Array.isArray(data.recordings) ? data.recordings : [], status: res.status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logWarn('enrich', `MusicBrainz request failed for "${query}": ${msg}`);
    return { recordings: [], status: 0, error: msg };
  }
}

async function fetchCoverArtDataUrl(releaseId: string): Promise<string | null> {
  try {
    const res = await fetch(`https://coverartarchive.org/release/${releaseId}/front-500`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(7000),
    });
    logInfo('enrich', `CoverArtArchive release=${releaseId} -> HTTP ${res.status}`);
    if (!res.ok) return null;
    const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg';
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.byteLength) return null;
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch (err) {
    logWarn('enrich', `CoverArtArchive failed for ${releaseId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function fetchLrclibLyrics(artist: string, title: string, album: string): Promise<string | null> {
  if (!title) return null;
  try {
    if (artist) {
      const params = new URLSearchParams({ artist_name: artist, track_name: title });
      if (album) params.set('album_name', album);
      const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(5000),
      });
      logInfo('enrich', `LRCLIB get "${artist} - ${title}" -> HTTP ${res.status}`);
      if (res.ok) {
        const data = (await res.json()) as { syncedLyrics?: string | null; plainLyrics?: string | null };
        const lrc = data.syncedLyrics?.trim() || data.plainLyrics?.trim();
        if (lrc) return lrc;
      }
    }

    const searchParams = new URLSearchParams({ track_name: title });
    if (artist) searchParams.set('artist_name', artist);
    const searchRes = await fetch(`https://lrclib.net/api/search?${searchParams.toString()}`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(5000),
    });
    logInfo('enrich', `LRCLIB search "${title}" -> HTTP ${searchRes.status}`);
    if (searchRes.ok) {
      const list = (await searchRes.json()) as Array<{ syncedLyrics?: string | null; plainLyrics?: string | null }>;
      const first = Array.isArray(list) ? list[0] : null;
      return first?.syncedLyrics?.trim() || first?.plainLyrics?.trim() || null;
    }
  } catch (err) {
    logWarn('enrich', `LRCLIB failed for "${title}": ${err instanceof Error ? err.message : String(err)}`);
  }
  return null;
}

export async function enrichTrackMetadata(req: EnrichTagsRequest): Promise<EnrichTagsResult> {
  const cleanTitle = sanitizeEnrichQueryTerm(req.title);
  const rawArtist = sanitizeEnrichQueryTerm(req.artist);
  const rawAlbum = sanitizeEnrichQueryTerm(req.album);
  const cleanArtist = isGenericArtistPlaceholder(rawArtist) ? '' : rawArtist;
  const cleanAlbum = isGenericAlbumPlaceholder(rawAlbum) ? '' : rawAlbum;

  if (!cleanTitle) {
    return {
      matched: false,
      source: null,
      queryUsed: null,
      statusMessage: 'Title is required to search metadata.',
      fields: {},
    };
  }

  const attempts: string[] = [];
  if (cleanArtist) attempts.push(`recording:"${cleanTitle}" AND artist:"${cleanArtist}"`);
  if (cleanAlbum) attempts.push(`recording:"${cleanTitle}" AND release:"${cleanAlbum}"`);
  attempts.push(`recording:"${cleanTitle}"`);

  let best: MbRecording | null = null;
  let queryUsed: string | null = null;
  let lastError: string | null = null;

  for (const q of attempts) {
    queryUsed = q;
    const res = await queryMusicBrainz(q);
    if (res.error) {
      lastError = res.error;
      continue;
    }
    if (res.recordings.length > 0) {
      best = res.recordings[0]!;
      break;
    }
  }

  const fields: EnrichTagsResult['fields'] = {};
  let matchedArtist = cleanArtist;
  let matchedAlbum = cleanAlbum;

  if (best) {
    const artistText =
      best['artist-credit']
        ?.map((c) => `${c.name ?? c.artist?.name ?? ''}${c.joinphrase ?? ''}`)
        .join('')
        .trim() || null;
    const release =
      (cleanAlbum
        ? best.releases?.find((r) => r.title?.toLowerCase().includes(cleanAlbum.toLowerCase()))
        : undefined) ?? best.releases?.[0];
    const albumTitle = release?.title?.trim() || null;
    const date = best['first-release-date']?.trim() || release?.date?.trim() || null;
    const year = date ? date.slice(0, 4) : null;
    const label = release?.['label-info']?.[0]?.label?.name?.trim() || null;

    if (artistText) {
      fields.artist = artistText;
      matchedArtist = artistText;
    }
    if (albumTitle) {
      fields.album = albumTitle;
      matchedAlbum = albumTitle;
    }
    if (year) fields.year = year;
    if (label) fields.label = label;

    if (req.needArtwork !== false && release?.id) {
      const art = await fetchCoverArtDataUrl(release.id);
      if (art) fields.artworkDataUrl = art;
    }
  }

  if (req.needLyrics !== false) {
    const lyrics = await fetchLrclibLyrics(matchedArtist, cleanTitle, matchedAlbum);
    if (lyrics) fields.lyrics = lyrics;
  }

  const hasAny = Object.keys(fields).length > 0;
  if (!hasAny) {
    const statusMessage = lastError
      ? lastError
      : `No matches found for "${cleanTitle}"`;
    logInfo('enrich', statusMessage);
    return {
      matched: false,
      source: null,
      queryUsed,
      statusMessage,
      error: lastError,
      fields: {},
    };
  }

  const sourceParts: string[] = [];
  if (best) sourceParts.push('MusicBrainz');
  if (fields.artworkDataUrl) sourceParts.push('Cover Art Archive');
  if (fields.lyrics) sourceParts.push('LRCLIB');
  const sourceLabel = sourceParts.join(' + ');

  const summary = [fields.artist || cleanArtist, fields.album || cleanAlbum].filter(Boolean).join(' — ');
  const statusMessage = summary
    ? `Matched: ${summary} (via ${sourceLabel})`
    : `Matched metadata (via ${sourceLabel})`;

  return {
    matched: true,
    source: sourceLabel,
    queryUsed,
    statusMessage,
    error: null,
    fields,
  };
}
