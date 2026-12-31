import type { EnrichCandidate, EnrichTagsRequest, EnrichTagsResult, EnrichTrackEntry } from '@bitchord/shared/sources';
import { logInfo, logWarn } from '../logging/logger';
import { fetchAudiometaAlbumTracks, searchAudiometaAlbumCandidates, searchAudiometaTrackCandidates } from './audiometa';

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
  id?: string;
  title?: string;
  'first-release-date'?: string;
  isrcs?: string[];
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
        collectionType?: string;
        artistName?: string;
        releaseDate?: string;
        primaryGenreName?: string;
        trackCount?: number;
        artworkUrl100?: string;
      }>;
    };
    const out: EnrichCandidate[] = [];
    for (const r of data.results ?? []) {
      const id = r.collectionId ? `itunes:${r.collectionId}` : '';
      const title = r.collectionName?.trim();
      if (!id || !title) continue;
      const art100 = r.artworkUrl100?.trim() || null;
      const genre = r.primaryGenreName?.trim() || null;
      out.push({
        id,
        source: 'itunes',
        title,
        artist: r.artistName?.trim() || null,
        year: r.releaseDate?.trim() ? r.releaseDate.trim().slice(0, 4) : null,
        format: genre || 'Digital',
        genre,
        releaseType: r.collectionType?.trim() || 'Album',
        trackTotal: typeof r.trackCount === 'number' && r.trackCount > 0 ? r.trackCount : null,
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
        nb_tracks?: number;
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
      const recType = r.record_type?.trim() || 'Album';
      out.push({
        id,
        source: 'deezer',
        title,
        artist: r.artist?.name?.trim() || null,
        year: null,
        format: recType,
        releaseType: recType,
        trackTotal: typeof r.nb_tracks === 'number' && r.nb_tracks > 0 ? r.nb_tracks : null,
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

async function queryItunesTracks(term: string): Promise<EnrichCandidate[]> {
  const url = `https://itunes.apple.com/search?entity=song&limit=8&term=${encodeURIComponent(term)}`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(6000),
    });
    logInfo('enrich', `iTunes track query="${term}" -> HTTP ${res.status}`);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{
        trackId?: number;
        trackName?: string;
        artistName?: string;
        collectionName?: string;
        releaseDate?: string;
        primaryGenreName?: string;
        artworkUrl100?: string;
      }>;
    };
    const out: EnrichCandidate[] = [];
    for (const r of data.results ?? []) {
      const id = r.trackId ? `itunes-track:${r.trackId}` : '';
      const title = r.trackName?.trim();
      if (!id || !title) continue;
      const art100 = r.artworkUrl100?.trim() || null;
      out.push({
        id,
        source: 'itunes',
        title,
        artist: r.artistName?.trim() || null,
        album: r.collectionName?.trim() || null,
        year: r.releaseDate?.trim() ? r.releaseDate.trim().slice(0, 4) : null,
        format: r.primaryGenreName?.trim() || 'Digital',
        label: null,
        isrc: null,
        artworkUrl: art100 ? art100.replace('100x100bb', '250x250bb') : null,
        highResArtworkUrl: art100 ? art100.replace('100x100bb', '1000x1000bb') : null,
      });
    }
    return out;
  } catch (err) {
    logWarn('enrich', `iTunes track query failed for "${term}": ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

async function queryDeezerTracks(q: string): Promise<EnrichCandidate[]> {
  const url = `https://api.deezer.com/search/track?limit=8&q=${encodeURIComponent(q)}`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(6000),
    });
    logInfo('enrich', `Deezer track query="${q}" -> HTTP ${res.status}`);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      data?: Array<{
        id?: number;
        title?: string;
        isrc?: string;
        artist?: { name?: string };
        album?: {
          title?: string;
          cover?: string;
          cover_medium?: string;
          cover_big?: string;
          cover_xl?: string;
        };
      }>;
    };
    const out: EnrichCandidate[] = [];
    for (const r of data.data ?? []) {
      const id = r.id ? `deezer-track:${r.id}` : '';
      const title = r.title?.trim();
      if (!id || !title) continue;
      out.push({
        id,
        source: 'deezer',
        title,
        artist: r.artist?.name?.trim() || null,
        album: r.album?.title?.trim() || null,
        year: null,
        format: 'Digital',
        label: null,
        isrc: r.isrc?.trim() || null,
        artworkUrl: r.album?.cover_medium?.trim() || r.album?.cover?.trim() || null,
        highResArtworkUrl:
          r.album?.cover_xl?.trim() || r.album?.cover_big?.trim() || r.album?.cover_medium?.trim() || null,
      });
    }
    return out;
  } catch (err) {
    logWarn('enrich', `Deezer track query failed for "${q}": ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

async function lookupTrackByIsrc(isrc: string): Promise<EnrichCandidate[]> {
  const clean = isrc.trim().toUpperCase();
  if (!clean) return [];
  const out: EnrichCandidate[] = [];

  const [dzRes, mbRes] = await Promise.allSettled([
    fetch(`https://api.deezer.com/track/isrc:${encodeURIComponent(clean)}`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(5000),
    }).then(async (r) => (r.ok ? ((await r.json()) as Record<string, unknown>) : null)),
    queryMusicBrainz(`isrc:${clean}`),
  ]);

  if (dzRes.status === 'fulfilled' && dzRes.value && typeof dzRes.value.title === 'string') {
    const d = dzRes.value as {
      id?: number;
      title: string;
      isrc?: string;
      release_date?: string;
      artist?: { name?: string };
      album?: { title?: string; cover_medium?: string; cover_big?: string; cover_xl?: string };
    };
    out.push({
      id: `deezer-track:${d.id ?? clean}`,
      source: 'deezer',
      title: d.title.trim(),
      artist: d.artist?.name?.trim() || null,
      album: d.album?.title?.trim() || null,
      year: d.release_date?.slice(0, 4) || null,
      format: 'Digital',
      label: null,
      isrc: d.isrc?.trim() || clean,
      artworkUrl: d.album?.cover_medium?.trim() || null,
      highResArtworkUrl: d.album?.cover_xl?.trim() || d.album?.cover_big?.trim() || null,
    });
  }

  if (mbRes.status === 'fulfilled') {
    for (const rec of mbRes.value.recordings) {
      const rel = rec.releases?.[0];
      out.push({
        id: rel?.id || rec.id || `mb-isrc:${clean}`,
        source: 'musicbrainz',
        title: rec.title?.trim() || '',
        artist: formatArtistCredit(rec),
        album: rel?.title?.trim() || null,
        year: (rec['first-release-date'] || rel?.date || '').slice(0, 4) || null,
        format: rel?.media?.[0]?.format?.trim() || null,
        label: rel?.['label-info']?.[0]?.label?.name?.trim() || null,
        isrc: rec.isrcs?.[0]?.trim() || clean,
        artworkUrl: rel?.id ? `https://coverartarchive.org/release/${rel.id}/front-250` : null,
        highResArtworkUrl: rel?.id ? `https://coverartarchive.org/release/${rel.id}/front-500` : null,
      });
    }
  }

  return out.filter((c) => Boolean(c.title));
}

async function fetchAlbumTracklist(releaseId: string, audiometaApiKey = ''): Promise<EnrichTrackEntry[]> {
  try {
    if (releaseId.startsWith('audiometa:') && audiometaApiKey.trim()) {
      return fetchAudiometaAlbumTracks(releaseId.slice('audiometa:'.length), audiometaApiKey.trim());
    }
    if (releaseId.startsWith('itunes:')) {
      const colId = releaseId.slice('itunes:'.length);
      const res = await fetch(`https://itunes.apple.com/lookup?id=${encodeURIComponent(colId)}&entity=song`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        results?: Array<{
          wrapperType?: string;
          trackName?: string;
          artistName?: string;
          trackNumber?: number;
          discNumber?: number;
          trackTimeMillis?: number;
        }>;
      };
      return (data.results ?? [])
        .filter((r) => r.wrapperType === 'track' && r.trackName?.trim())
        .map((r) => ({
          trackNumber: r.trackNumber ?? null,
          discNumber: r.discNumber ?? null,
          title: r.trackName!.trim(),
          artist: r.artistName?.trim() || null,
          isrc: null,
          durationSec: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : null,
        }));
    }

    if (releaseId.startsWith('deezer:')) {
      const albId = releaseId.slice('deezer:'.length);
      const res = await fetch(`https://api.deezer.com/album/${encodeURIComponent(albId)}/tracks?limit=100`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        data?: Array<{
          title?: string;
          track_position?: number;
          disk_number?: number;
          duration?: number;
          isrc?: string;
          artist?: { name?: string };
        }>;
      };
      return (data.data ?? [])
        .filter((r) => r.title?.trim())
        .map((r) => ({
          trackNumber: r.track_position ?? null,
          discNumber: r.disk_number ?? null,
          title: r.title!.trim(),
          artist: r.artist?.name?.trim() || null,
          isrc: r.isrc?.trim() || null,
          durationSec: r.duration ?? null,
        }));
    }

    const res = await fetch(
      `https://musicbrainz.org/ws/2/release/${encodeURIComponent(releaseId)}?inc=recordings+artist-credits+isrcs&fmt=json`,
      {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      media?: Array<{
        position?: number;
        tracks?: Array<{
          position?: number;
          title?: string;
          length?: number;
          'artist-credit'?: Array<{ name?: string; joinphrase?: string; artist?: { name?: string } }>;
          recording?: {
            title?: string;
            isrcs?: string[];
            'artist-credit'?: Array<{ name?: string; joinphrase?: string; artist?: { name?: string } }>;
          };
        }>;
      }>;
    };
    const entries: EnrichTrackEntry[] = [];
    for (const medium of data.media ?? []) {
      const disc = medium.position ?? null;
      for (const tr of medium.tracks ?? []) {
        const title = tr.title?.trim() || tr.recording?.title?.trim();
        if (!title) continue;
        const credit = tr['artist-credit'] ?? tr.recording?.['artist-credit'];
        const artist =
          credit
            ?.map((c) => `${c.name ?? c.artist?.name ?? ''}${c.joinphrase ?? ''}`)
            .join('')
            .trim() || null;
        entries.push({
          trackNumber: tr.position ?? null,
          discNumber: disc,
          title,
          artist,
          isrc: tr.recording?.isrcs?.[0]?.trim() || null,
          durationSec: tr.length ? Math.round(tr.length / 1000) : null,
        });
      }
    }
    return entries;
  } catch (err) {
    logWarn('enrich', `fetchAlbumTracklist failed for ${releaseId}: ${err instanceof Error ? err.message : String(err)}`);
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

export async function enrichTrackMetadata(
  req: EnrichTagsRequest,
  options: { audiometaApiKey?: string } = {},
): Promise<EnrichTagsResult> {
  const audiometaApiKey = (options.audiometaApiKey ?? '').trim();
  const cleanTitle = sanitizeEnrichQueryTerm(req.title);
  const rawArtist = sanitizeEnrichQueryTerm(req.artist);
  const rawAlbum = sanitizeEnrichQueryTerm(req.album);
  const cleanArtist = isGenericArtistPlaceholder(rawArtist) ? '' : normalizeArtistDots(rawArtist);
  const cleanAlbum = isGenericAlbumPlaceholder(rawAlbum) ? '' : rawAlbum;

  if (req.artworkUrl?.trim() || req.releaseId?.trim()) {
    const fields: EnrichTagsResult['fields'] = {};
    const [art, tracks] = await Promise.all([
      req.needArtwork !== false
        ? req.artworkUrl?.trim()
          ? fetchImageDataUrl(req.artworkUrl.trim())
          : req.releaseId?.trim() && !/^(itunes|deezer|audiometa):/i.test(req.releaseId.trim())
            ? fetchCoverArtDataUrl(req.releaseId.trim())
            : Promise.resolve(null)
        : Promise.resolve(null),
      req.includeTracks && req.releaseId?.trim()
        ? fetchAlbumTracklist(req.releaseId.trim(), audiometaApiKey)
        : Promise.resolve([]),
    ]);
    if (art) fields.artworkDataUrl = art;
    if (req.needLyrics !== false && cleanTitle) {
      const lyrics = await fetchLrclibLyrics(cleanArtist, cleanTitle, cleanAlbum);
      if (lyrics) fields.lyrics = lyrics;
    }
    const rid = req.releaseId?.trim() ?? '';
    const providerLabel = rid.startsWith('itunes:')
      ? 'iTunes'
      : rid.startsWith('deezer:')
        ? 'Deezer'
        : rid.startsWith('audiometa:')
          ? 'Audiometa'
          : rid
            ? 'MusicBrainz'
            : 'Release Match';
    const parts: string[] = [providerLabel];
    if (fields.artworkDataUrl) parts.push('Cover Art');
    if (fields.lyrics) parts.push('LRCLIB');
    return {
      matched: true,
      source: parts.join(' + '),
      queryUsed: req.releaseId?.trim() ? `release:${req.releaseId.trim()}` : req.artworkUrl?.trim() ?? null,
      statusMessage: `Selected release ${cleanAlbum || req.releaseId?.trim() || ''} (${parts.join(' + ')})`.trim(),
      error: null,
      tracks,
      fields,
    };
  }

  const provider = req.provider ?? 'auto';
  const useItunes = provider === 'auto' || provider === 'itunes';
  const useDeezer = provider === 'auto' || provider === 'deezer';
  const useMb = provider === 'auto' || provider === 'musicbrainz';

  if (!cleanTitle && cleanAlbum) {
    const combinedTerm = [cleanArtist, cleanAlbum].filter(Boolean).join(' ').trim();
    const mbQuery = cleanArtist ? `release:"${cleanAlbum}" AND artist:"${cleanArtist}"` : `release:"${cleanAlbum}"`;

    const [itunesRes, deezerRes, mbRes] = await Promise.allSettled([
      useItunes ? queryItunesAlbums(combinedTerm) : Promise.resolve([]),
      useDeezer ? queryDeezerAlbums(combinedTerm) : Promise.resolve([]),
      useMb
        ? queryMusicBrainzReleases(mbQuery).then(async (r) => {
            if (r.releases.length > 0 || !cleanArtist) return r;
            return queryMusicBrainzReleases(`release:"${cleanAlbum}"`);
          })
        : Promise.resolve({ releases: [], error: null }),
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

    if (merged.length === 0 && audiometaApiKey && (provider === 'auto' || provider === 'audiometa')) {
      const amCands = await searchAudiometaAlbumCandidates(combinedTerm, audiometaApiKey);
      for (const c of amCands) {
        merged.push({ ...c, id: `audiometa:${c.id}` });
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

  const combinedTerm = [cleanTitle, cleanArtist].filter(Boolean).join(' ').trim();
  const isrcHits = req.isrc?.trim() ? await lookupTrackByIsrc(req.isrc.trim()) : [];

  const attempts: string[] = [];
  if (cleanTitle && cleanArtist) attempts.push(`recording:"${cleanTitle}" AND artist:"${cleanArtist}"`);
  if (cleanTitle && cleanAlbum) attempts.push(`recording:"${cleanTitle}" AND release:"${cleanAlbum}"`);
  if (cleanTitle) attempts.push(`recording:"${cleanTitle}"`);
  if (cleanAlbum) attempts.push(`release:"${cleanAlbum}"`);

  const mbPromise = (async () => {
    let bestRec: MbRecording | null = null;
    let recs: MbRecording[] = [];
    let qUsed: string | null = null;
    let errMsg: string | null = null;
    for (const q of attempts) {
      qUsed = q;
      const res = await queryMusicBrainz(q);
      if (res.error) {
        errMsg = res.error;
        continue;
      }
      if (res.recordings.length > 0) {
        bestRec = res.recordings[0]!;
        recs = res.recordings;
        break;
      }
    }
    return { bestRec, recs, qUsed, errMsg };
  })();

  const [itunesTracks, deezerTracks, mbResult] = await Promise.all([
    useItunes && cleanTitle ? queryItunesTracks(combinedTerm || cleanTitle) : Promise.resolve([]),
    useDeezer && cleanTitle ? queryDeezerTracks(combinedTerm || cleanTitle) : Promise.resolve([]),
    useMb ? mbPromise : Promise.resolve({ bestRec: null, recs: [], qUsed: null, errMsg: null }),
  ]);

  const queryUsed = mbResult.qUsed ?? combinedTerm;
  const lastError = mbResult.errMsg;
  const mbCandidates: EnrichCandidate[] = [];
  for (const rec of mbResult.recs) {
    const artistText = formatArtistCredit(rec);
    const recIsrc = rec.isrcs?.[0]?.trim() || null;
    const firstDate = rec['first-release-date']?.trim() || null;
    for (const rel of rec.releases ?? []) {
      const id = rel.id?.trim();
      const albTitle = rel.title?.trim();
      if (!id || !albTitle) continue;
      const date = rel.date?.trim() || firstDate;
      mbCandidates.push({
        id,
        source: 'musicbrainz',
        title: rec.title?.trim() || cleanTitle,
        artist: artistText,
        album: albTitle,
        year: date ? date.slice(0, 4) : null,
        format: rel.media?.[0]?.format?.trim() || null,
        label: rel['label-info']?.[0]?.label?.name?.trim() || null,
        isrc: recIsrc,
        artworkUrl: `https://coverartarchive.org/release/${id}/front-250`,
        highResArtworkUrl: `https://coverartarchive.org/release/${id}/front-500`,
      });
    }
  }

  const mergedAll = [...isrcHits, ...itunesTracks, ...deezerTracks, ...mbCandidates];
  if (audiometaApiKey && (provider === 'audiometa' || (provider === 'auto' && mergedAll.length === 0))) {
    const amQuery = [cleanTitle, cleanArtist].filter(Boolean).join(' ').trim();
    if (amQuery) {
      const amTracks = await searchAudiometaTrackCandidates(amQuery, audiometaApiKey);
      mergedAll.push(...amTracks);
    }
  }
  const deduped = new Map<string, EnrichCandidate>();
  for (const c of mergedAll) {
    const key = `${c.source ?? 'mb'}::${normalizeForMatch(c.title)}::${normalizeForMatch(c.artist)}::${normalizeForMatch(c.album)}`;
    if (!deduped.has(key)) deduped.set(key, c);
  }
  const candidates = [...deduped.values()]
    .sort((a, b) => {
      const aIsrcBonus = req.isrc && a.isrc?.toUpperCase() === req.isrc.trim().toUpperCase() ? 500 : 0;
      const bIsrcBonus = req.isrc && b.isrc?.toUpperCase() === req.isrc.trim().toUpperCase() ? 500 : 0;
      return (
        bIsrcBonus +
        scoreCandidate(b, cleanTitle, cleanArtist) -
        (aIsrcBonus + scoreCandidate(a, cleanTitle, cleanArtist))
      );
    })
    .slice(0, 10);

  const top = candidates[0] ?? null;
  const fields: EnrichTagsResult['fields'] = {};
  let matchedArtist = cleanArtist;
  let matchedAlbum = cleanAlbum;

  if (top) {
    if (top.artist) {
      fields.artist = top.artist;
      matchedArtist = top.artist;
    }
    if (top.album) {
      fields.album = top.album;
      matchedAlbum = top.album;
    }
    if (top.year) fields.year = top.year;
    if (top.label) fields.label = top.label;
    if (top.isrc) fields.isrc = top.isrc;

    if (req.needArtwork !== false) {
      const artUrl = top.highResArtworkUrl || top.artworkUrl;
      if (artUrl) {
        const art = await fetchImageDataUrl(artUrl);
        if (art) fields.artworkDataUrl = art;
      }
    }
  }

  if (req.needLyrics !== false && cleanTitle) {
    const lyrics = await fetchLrclibLyrics(matchedArtist, cleanTitle, matchedAlbum);
    if (lyrics) fields.lyrics = lyrics;
  }

  const hasAny = Object.keys(fields).length > 0;
  if (!hasAny) {
    const statusMessage = lastError ? lastError : `No matches found for "${cleanTitle || cleanAlbum}"`;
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
  if (top?.source === 'itunes') sourceParts.push('iTunes');
  else if (top?.source === 'deezer') sourceParts.push('Deezer');
  else if (top) sourceParts.push('MusicBrainz');
  if (fields.artworkDataUrl) sourceParts.push('Cover Art');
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
