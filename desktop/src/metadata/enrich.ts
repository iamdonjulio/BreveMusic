import type { EnrichCandidate, EnrichTagsRequest, EnrichTagsResult } from '@bitchord/shared/sources';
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
    media?: Array<{ format?: string }>;
    'label-info'?: Array<{ label?: { name?: string } }>;
  }>;
}

interface MbReleaseSearchItem {
  id?: string;
  title?: string;
  date?: string;
  'artist-credit'?: Array<{ name?: string; joinphrase?: string; artist?: { name?: string } }>;
  media?: Array<{ format?: string }>;
  'label-info'?: Array<{ label?: { name?: string } }>;
}

async function queryMusicBrainzReleases(
  query: string,
): Promise<{ releases: MbReleaseSearchItem[]; status: number; error?: string }> {
  const url = `https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(query)}&fmt=json&limit=8`;
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(7000),
    });
    logInfo('enrich', `MusicBrainz release query="${query}" -> HTTP ${res.status}`);
    if (!res.ok) {
      const msg = `MusicBrainz HTTP ${res.status} (${res.statusText || 'error'})`;
      logWarn('enrich', msg);
      return { releases: [], status: res.status, error: msg };
    }
    const data = (await res.json()) as { releases?: MbReleaseSearchItem[] };
    return { releases: Array.isArray(data.releases) ? data.releases : [], status: res.status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logWarn('enrich', `MusicBrainz release request failed for "${query}": ${msg}`);
    return { releases: [], status: 0, error: msg };
  }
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

export function normalizeArtistDots(raw: string): string {
  return raw
    .replace(/\.([A-Za-z])/g, '. $1')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeForMatch(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .toLowerCase()
    .replace(/[.'’`\-_,/()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreCandidate(cand: EnrichCandidate, albumQuery: string, artistQuery: string): number {
  const qAlb = normalizeForMatch(albumQuery);
  const qArt = normalizeForMatch(artistQuery);
  const cAlb = normalizeForMatch(cand.title);
  const cArt = normalizeForMatch(cand.artist);

  let score = 0;
  if (qAlb && cAlb) {
    if (cAlb === qAlb) score += 100;
    else if (cAlb.includes(qAlb) || qAlb.includes(cAlb)) score += 70;
  }
  if (qArt && cArt) {
    if (cArt === qArt) score += 120;
    else if (cArt.includes(qArt) || qArt.includes(cArt)) score += 85;
    else {
      const qTokens = qArt.split(' ').filter((t) => t.length > 1);
      const hits = qTokens.filter((t) => cArt.includes(t)).length;
      if (hits > 0 && hits >= Math.ceil(qTokens.length / 2)) score += 50;
      else score -= 45;
    }
  }
  if (cand.artworkUrl) score += 5;
  return score;
}

async function fetchImageDataUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    logInfo('enrich', `Artwork fetch ${url} -> HTTP ${res.status}`);
    if (!res.ok) return null;
    const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg';
    if (!mime.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.byteLength) return null;
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch (err) {
    logWarn('enrich', `Artwork fetch failed for ${url}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function queryItunesAlbums(term: string): Promise<EnrichCandidate[]> {
  const url = `https://itunes.apple.com/search?entity=album&limit=8&term=${encodeURIComponent(term)}`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(6000),
    });
    logInfo('enrich', `iTunes album query="${term}" -> HTTP ${res.status}`);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{
        collectionId?: number;
        collectionName?: string;
        artistName?: string;
        releaseDate?: string;
        primaryGenreName?: string;
        artworkUrl100?: string;
      }>;
    };
    const out: EnrichCandidate[] = [];
    for (const r of data.results ?? []) {
      const id = r.collectionId ? `itunes:${r.collectionId}` : '';
      const title = r.collectionName?.trim();
      if (!id || !title) continue;
      const art100 = r.artworkUrl100?.trim() || null;
      out.push({
        id,
        source: 'itunes',
        title,
        artist: r.artistName?.trim() || null,
        year: r.releaseDate?.trim() ? r.releaseDate.trim().slice(0, 4) : null,
        format: r.primaryGenreName?.trim() || 'Digital',
        label: null,
        artworkUrl: art100 ? art100.replace('100x100bb', '250x250bb') : null,
        highResArtworkUrl: art100 ? art100.replace('100x100bb', '1000x1000bb') : null,
      });
    }
    return out;
  } catch (err) {
    logWarn('enrich', `iTunes query failed for "${term}": ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

async function queryDeezerAlbums(q: string): Promise<EnrichCandidate[]> {
  const url = `https://api.deezer.com/search/album?limit=8&q=${encodeURIComponent(q)}`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(6000),
    });
    logInfo('enrich', `Deezer album query="${q}" -> HTTP ${res.status}`);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      data?: Array<{
        id?: number;
        title?: string;
        record_type?: string;
        cover?: string;
        cover_medium?: string;
        cover_big?: string;
        cover_xl?: string;
        artist?: { name?: string };
      }>;
    };
    const out: EnrichCandidate[] = [];
    for (const r of data.data ?? []) {
      const id = r.id ? `deezer:${r.id}` : '';
      const title = r.title?.trim();
      if (!id || !title) continue;
      out.push({
        id,
        source: 'deezer',
        title,
        artist: r.artist?.name?.trim() || null,
        year: null,
        format: r.record_type?.trim() || 'Album',
        label: null,
        artworkUrl: r.cover_medium?.trim() || r.cover?.trim() || null,
        highResArtworkUrl: r.cover_xl?.trim() || r.cover_big?.trim() || r.cover_medium?.trim() || null,
      });
    }
    return out;
  } catch (err) {
    logWarn('enrich', `Deezer query failed for "${q}": ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

async function fetchCoverArtDataUrl(releaseId: string): Promise<string | null> {
  return fetchImageDataUrl(`https://coverartarchive.org/release/${releaseId}/front-500`);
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

function formatArtistCredit(rec: MbRecording): string | null {
  return (
    rec['artist-credit']
      ?.map((c) => `${c.name ?? c.artist?.name ?? ''}${c.joinphrase ?? ''}`)
      .join('')
      .trim() || null
  );
}

function extractCandidates(recordings: MbRecording[], limit = 6): EnrichCandidate[] {
  const seen = new Set<string>();
  const out: EnrichCandidate[] = [];
  for (const rec of recordings) {
    const artist = formatArtistCredit(rec);
    const firstDate = rec['first-release-date']?.trim() || null;
    for (const rel of rec.releases ?? []) {
      const id = rel.id?.trim();
      const title = rel.title?.trim();
      if (!id || !title) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      const date = rel.date?.trim() || firstDate;
      out.push({
        id,
        source: 'musicbrainz',
        title,
        artist,
        year: date ? date.slice(0, 4) : null,
        format: rel.media?.[0]?.format?.trim() || null,
        label: rel['label-info']?.[0]?.label?.name?.trim() || null,
        artworkUrl: `https://coverartarchive.org/release/${id}/front-250`,
        highResArtworkUrl: `https://coverartarchive.org/release/${id}/front-500`,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export async function enrichTrackMetadata(req: EnrichTagsRequest): Promise<EnrichTagsResult> {
  const cleanTitle = sanitizeEnrichQueryTerm(req.title);
  const rawArtist = sanitizeEnrichQueryTerm(req.artist);
  const rawAlbum = sanitizeEnrichQueryTerm(req.album);
  const cleanArtist = isGenericArtistPlaceholder(rawArtist) ? '' : normalizeArtistDots(rawArtist);
  const cleanAlbum = isGenericAlbumPlaceholder(rawAlbum) ? '' : rawAlbum;

  if (req.artworkUrl?.trim() || req.releaseId?.trim()) {
    const fields: EnrichTagsResult['fields'] = {};
    if (req.needArtwork !== false) {
      const art = req.artworkUrl?.trim()
        ? await fetchImageDataUrl(req.artworkUrl.trim())
        : await fetchCoverArtDataUrl(req.releaseId!.trim());
      if (art) fields.artworkDataUrl = art;
    }
    if (req.needLyrics !== false && cleanTitle) {
      const lyrics = await fetchLrclibLyrics(cleanArtist, cleanTitle, cleanAlbum);
      if (lyrics) fields.lyrics = lyrics;
    }
    const parts: string[] = [req.releaseId?.trim() ? 'MusicBrainz' : 'Release Match'];
    if (fields.artworkDataUrl) parts.push('Cover Art');
    if (fields.lyrics) parts.push('LRCLIB');
    return {
      matched: true,
      source: parts.join(' + '),
      queryUsed: req.releaseId?.trim() ? `release:${req.releaseId.trim()}` : req.artworkUrl?.trim() ?? null,
      statusMessage: `Selected release ${cleanAlbum || req.releaseId?.trim() || ''} (${parts.join(' + ')})`.trim(),
      error: null,
      fields,
    };
  }

  if (!cleanTitle && cleanAlbum) {
    const combinedTerm = [cleanArtist, cleanAlbum].filter(Boolean).join(' ').trim();
    const mbQuery = cleanArtist ? `release:"${cleanAlbum}" AND artist:"${cleanArtist}"` : `release:"${cleanAlbum}"`;

    const [itunesRes, deezerRes, mbRes] = await Promise.allSettled([
      queryItunesAlbums(combinedTerm),
      queryDeezerAlbums(combinedTerm),
      queryMusicBrainzReleases(mbQuery).then(async (r) => {
        if (r.releases.length > 0 || !cleanArtist) return r;
        return queryMusicBrainzReleases(`release:"${cleanAlbum}"`);
      }),
    ]);

    const merged: EnrichCandidate[] = [];
    if (itunesRes.status === 'fulfilled') merged.push(...itunesRes.value);
    if (deezerRes.status === 'fulfilled') merged.push(...deezerRes.value);

    let mbLastError: string | null = null;
    if (mbRes.status === 'fulfilled') {
      if (mbRes.value.error) mbLastError = mbRes.value.error;
      for (const rel of mbRes.value.releases) {
        const id = rel.id?.trim();
        const title = rel.title?.trim();
        if (!id || !title) continue;
        const artist =
          rel['artist-credit']
            ?.map((c) => `${c.name ?? c.artist?.name ?? ''}${c.joinphrase ?? ''}`)
            .join('')
            .trim() || null;
        merged.push({
          id,
          source: 'musicbrainz',
          title,
          artist,
          year: rel.date?.trim() ? rel.date.trim().slice(0, 4) : null,
          format: rel.media?.[0]?.format?.trim() || null,
          label: rel['label-info']?.[0]?.label?.name?.trim() || null,
          artworkUrl: `https://coverartarchive.org/release/${id}/front-250`,
          highResArtworkUrl: `https://coverartarchive.org/release/${id}/front-500`,
        });
      }
    }

    const deduped = new Map<string, EnrichCandidate>();
    for (const cand of merged) {
      const key = `${cand.source ?? 'mb'}::${normalizeForMatch(cand.title)}::${normalizeForMatch(cand.artist)}`;
      if (!deduped.has(key)) deduped.set(key, cand);
    }

    const ranked = [...deduped.values()]
      .sort((a, b) => scoreCandidate(b, cleanAlbum, cleanArtist) - scoreCandidate(a, cleanAlbum, cleanArtist))
      .slice(0, 10);

    if (ranked.length === 0) {
      return {
        matched: false,
        source: null,
        queryUsed: combinedTerm,
        statusMessage: mbLastError ?? `No release matches found for "${combinedTerm}"`,
        error: mbLastError,
        candidates: [],
        fields: {},
      };
    }

    const top = ranked[0]!;
    return {
      matched: true,
      source: top.source ?? 'musicbrainz',
      queryUsed: combinedTerm,
      statusMessage: `Found ${ranked.length} release match${ranked.length === 1 ? '' : 'es'} for "${combinedTerm}"`,
      error: null,
      candidates: ranked,
      fields: {
        album: top.title,
        artist: top.artist,
        year: top.year,
        label: top.label,
      },
    };
  }

  if (!cleanTitle && !cleanAlbum) {
    return {
      matched: false,
      source: null,
      queryUsed: null,
      statusMessage: 'Title or album is required to search metadata.',
      fields: {},
    };
  }

  const attempts: string[] = [];
  if (cleanTitle && cleanArtist) attempts.push(`recording:"${cleanTitle}" AND artist:"${cleanArtist}"`);
  if (cleanTitle && cleanAlbum) attempts.push(`recording:"${cleanTitle}" AND release:"${cleanAlbum}"`);
  if (cleanTitle) attempts.push(`recording:"${cleanTitle}"`);
  if (cleanAlbum) attempts.push(`release:"${cleanAlbum}"`);

  let best: MbRecording | null = null;
  let allRecordings: MbRecording[] = [];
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
      allRecordings = res.recordings;
      break;
    }
  }

  const candidates = extractCandidates(allRecordings);
  const fields: EnrichTagsResult['fields'] = {};
  let matchedArtist = cleanArtist;
  let matchedAlbum = cleanAlbum;

  if (best) {
    const artistText = formatArtistCredit(best);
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

  if (req.needLyrics !== false && cleanTitle) {
    const lyrics = await fetchLrclibLyrics(matchedArtist, cleanTitle, matchedAlbum);
    if (lyrics) fields.lyrics = lyrics;
  }

  const hasAny = Object.keys(fields).length > 0;
  if (!hasAny) {
    const statusMessage = lastError
      ? lastError
      : `No matches found for "${cleanTitle || cleanAlbum}"`;
    logInfo('enrich', statusMessage);
    return {
      matched: false,
      source: null,
      queryUsed,
      statusMessage,
      error: lastError,
      candidates,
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
    candidates,
    fields,
  };
}
