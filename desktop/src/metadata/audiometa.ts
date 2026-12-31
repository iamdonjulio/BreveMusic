import type { EnrichCandidate, EnrichTrackEntry, SourceTrack, TrackAudioFeatures } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { logInfo, logWarn } from '../logging/logger';

export const AUDIOMETA_BASE_URL = 'https://api.audiometa.io/v1';

const PITCH_CLASSES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

export class AudiometaRateLimitError extends Error {
  readonly status = 429;
  constructor(message = 'Audiometa rate limit reached (429)') {
    super(message);
    this.name = 'AudiometaRateLimitError';
  }
}

export interface AudiometaAudioFeaturesRaw {
  tempo?: number | null;
  bpm?: number | null;
  key?: number | null;
  mode?: number | null;
  energy?: number | null;
  danceability?: number | null;
  valence?: number | null;
  loudness?: number | null;
  time_signature?: number | null;
}

export interface AudiometaTrackRaw {
  id: string;
  title?: string | null;
  name?: string | null;
  artist?: string | null;
  artists?: Array<{ name?: string | null }> | null;
  album?: { id?: string; title?: string | null; name?: string | null; release_date?: string | null; artwork_url?: string | null; cover_url?: string | null } | string | null;
  duration_ms?: number | null;
  duration?: number | null;
  duration_sec?: number | null;
  isrc?: string | null;
  track_number?: number | null;
  disc_number?: number | null;
  audio_features?: AudiometaAudioFeaturesRaw | null;
}

export interface AudiometaAlbumRaw {
  id: string;
  title?: string | null;
  name?: string | null;
  artist?: string | null;
  artists?: Array<{ name?: string | null }> | null;
  release_date?: string | null;
  genre?: string | null;
  label?: string | null;
  upc?: string | null;
  artwork_url?: string | null;
  cover_url?: string | null;
  total_tracks?: number | null;
  tracks?: AudiometaTrackRaw[] | null;
}

export function mapKeyModeToDisplay(keyNum: number | null | undefined, mode: number | null | undefined): string | null {
  if (keyNum === null || keyNum === undefined || !Number.isInteger(keyNum) || keyNum < 0 || keyNum > 11) {
    return null;
  }
  if (mode !== 0 && mode !== 1) return null;
  const root = PITCH_CLASSES[keyNum];
  if (!root) return null;
  return mode === 0 ? `${root}m` : root;
}

export function normalizeMatchText(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function rawDurationSec(track: AudiometaTrackRaw): number | null {
  if (typeof track.duration_sec === 'number' && track.duration_sec > 0) return track.duration_sec;
  if (typeof track.duration_ms === 'number' && track.duration_ms > 0) return track.duration_ms / 1000;
  if (typeof track.duration === 'number' && track.duration > 0) {
    return track.duration > 10_000 ? track.duration / 1000 : track.duration;
  }
  return null;
}

function rawArtistText(item: { artist?: string | null; artists?: Array<{ name?: string | null }> | null }): string {
  if (item.artist?.trim()) return item.artist.trim();
  const list = item.artists?.map((a) => a.name?.trim()).filter(Boolean) ?? [];
  return list.join(', ');
}

function rawTitleText(item: { title?: string | null; name?: string | null }): string {
  return (item.title ?? item.name ?? '').trim();
}

export function isConfidentTrackMatch(
  local: { title: string; artist?: string | null; duration?: number | null },
  candidate: AudiometaTrackRaw,
): boolean {
  const localTitle = normalizeMatchText(local.title);
  const candTitle = normalizeMatchText(rawTitleText(candidate));
  if (!localTitle || !candTitle) return false;
  const titleMatch =
    localTitle === candTitle ||
    (localTitle.length >= 4 && candTitle.includes(localTitle)) ||
    (candTitle.length >= 4 && localTitle.includes(candTitle));
  if (!titleMatch) return false;

  const localArtist = normalizeMatchText(local.artist);
  if (localArtist && localArtist !== 'unknown artist' && localArtist !== 'unknown') {
    const candArtist = normalizeMatchText(rawArtistText(candidate));
    if (!candArtist) return false;
    const artistMatch =
      localArtist === candArtist ||
      candArtist.includes(localArtist) ||
      localArtist.includes(candArtist);
    if (!artistMatch) return false;
  }

  const localDur = typeof local.duration === 'number' && local.duration > 0 ? local.duration : null;
  const candDur = rawDurationSec(candidate);
  if (localDur !== null && candDur !== null && Math.abs(localDur - candDur) > 5) {
    return false;
  }

  return true;
}

async function audiometaFetchJson<T>(
  path: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<T | null> {
  const key = apiKey.trim();
  if (!key) return null;

  const res = await fetchFn(`${AUDIOMETA_BASE_URL}${path}`, {
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(10_000),
  });

  if (res.status === 429) {
    let msg = 'Audiometa API rate limit exceeded (429)';
    try {
      const errBody = (await res.json()) as { error?: { status?: number; message?: string } };
      if (errBody?.error?.message) msg = errBody.error.message;
    } catch {
      // Ignore parse error on 429 body.
    }
    logWarn('audiometa', msg);
    throw new AudiometaRateLimitError(msg);
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errBody = (await res.json()) as { error?: { status?: number; message?: string } };
      if (errBody?.error?.message) detail = `${errBody.error.status ?? res.status}: ${errBody.error.message}`;
    } catch {
      // Ignore non-JSON error body.
    }
    logWarn('audiometa', `GET ${path} failed -> ${detail}`);
    return null;
  }

  return (await res.json()) as T;
}

function mapRawFeaturesToRecord(
  trackId: string,
  raw: AudiometaTrackRaw,
): Omit<TrackAudioFeatures, 'analyzedAt'> | null {
  const af = raw.audio_features;
  if (!af) return null;
  const bpm = typeof af.tempo === 'number' && af.tempo > 0 ? af.tempo : typeof af.bpm === 'number' && af.bpm > 0 ? af.bpm : null;
  const keyNum = typeof af.key === 'number' && Number.isInteger(af.key) ? af.key : null;
  const mode = typeof af.mode === 'number' && (af.mode === 0 || af.mode === 1) ? af.mode : null;
  const musicalKey = mapKeyModeToDisplay(keyNum, mode);
  if (bpm === null && musicalKey === null) return null;

  return {
    trackId,
    bpm: bpm !== null ? Math.round(bpm * 10) / 10 : null,
    bpmConfidence: bpm !== null ? 1 : null,
    musicalKey,
    keyNum,
    mode,
    energy: typeof af.energy === 'number' ? af.energy : null,
    danceability: typeof af.danceability === 'number' ? af.danceability : null,
    valence: typeof af.valence === 'number' ? af.valence : null,
    loudness: typeof af.loudness === 'number' ? af.loudness : null,
    timeSignature: typeof af.time_signature === 'number' ? af.time_signature : null,
    audiometaId: raw.id || null,
    source: 'audiometa',
  };
}

function saveAndLogFeatures(db: LibraryDatabase, features: Omit<TrackAudioFeatures, 'analyzedAt'>): TrackAudioFeatures {
  db.saveTrackAudioFeatures(features.trackId, features.bpm, features.bpmConfidence, {
    musicalKey: features.musicalKey,
    keyNum: features.keyNum,
    mode: features.mode,
    energy: features.energy,
    danceability: features.danceability,
    valence: features.valence,
    loudness: features.loudness,
    timeSignature: features.timeSignature,
    audiometaId: features.audiometaId,
    source: 'audiometa',
  });
  logInfo(
    'bpm',
    `[bpm] track=${features.trackId} bpm=${features.bpm ?? 'null'} key=${features.musicalKey ?? 'null'} source=audiometa`,
  );
  return db.getTrackAudioFeatures(features.trackId)!;
}

function buildMissKey(kind: 'album' | 'track', a: string, b: string): string {
  return `${kind}:${normalizeMatchText(a)}::${normalizeMatchText(b)}`;
}

async function fetchTracksByIds(
  ids: string[],
  apiKey: string,
  fetchFn: typeof fetch,
): Promise<Map<string, AudiometaTrackRaw>> {
  const map = new Map<string, AudiometaTrackRaw>();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    if (chunk.length === 0) continue;
    const data = await audiometaFetchJson<{ tracks?: AudiometaTrackRaw[]; data?: AudiometaTrackRaw[] }>(
      `/tracks?ids=${encodeURIComponent(chunk.join(','))}`,
      apiKey,
      fetchFn,
    );
    const list = data?.tracks ?? data?.data ?? [];
    for (const item of list) {
      if (item?.id) map.set(item.id, item);
    }
  }
  return map;
}

export async function resolveAudiometaForTrack(
  db: LibraryDatabase,
  track: Pick<SourceTrack, 'id' | 'title' | 'artist' | 'album' | 'duration'>,
  apiKey = db.getAudiometaApiKey(),
  fetchFn: typeof fetch = fetch,
): Promise<TrackAudioFeatures | null> {
  const key = apiKey.trim();
  if (!key) return null;

  const existing = db.getTrackAudioFeatures(track.id);
  if (existing?.bpm && existing.bpm > 0) return existing;

  const missKey = buildMissKey('track', track.title, track.artist || '');
  if (db.getAudiometaMiss(missKey)) return null;

  const queryParts = [track.title, track.artist && track.artist !== 'Unknown Artist' ? track.artist : ''].filter(Boolean);
  const q = queryParts.join(' ').trim();
  if (!q) return null;

  const searchRes = await audiometaFetchJson<{ tracks?: AudiometaTrackRaw[]; results?: AudiometaTrackRaw[]; data?: AudiometaTrackRaw[] }>(
    `/search?q=${encodeURIComponent(q)}&type=track&limit=5`,
    key,
    fetchFn,
  );
  const candidates = searchRes?.tracks ?? searchRes?.results ?? searchRes?.data ?? [];
  const matched = candidates.find((c) => isConfidentTrackMatch(track, c));
  if (!matched) {
    db.setAudiometaMiss(missKey, 'track');
    return null;
  }

  let detailed = matched;
  if (!detailed.audio_features && detailed.id) {
    const byId = await fetchTracksByIds([detailed.id], key, fetchFn);
    detailed = byId.get(detailed.id) ?? detailed;
  }

  const mapped = mapRawFeaturesToRecord(track.id, detailed);
  if (!mapped) {
    db.setAudiometaMiss(missKey, 'track');
    return null;
  }

  return saveAndLogFeatures(db, mapped);
}

export interface AudiometaBatchResult {
  total: number;
  enriched: number;
  skipped: number;
  missed: number;
  rateLimited: boolean;
}

export async function batchEnrichAudiometa(
  db: LibraryDatabase,
  tracks: SourceTrack[],
  options: {
    apiKey?: string;
    fetchFn?: typeof fetch;
    throttleMs?: number;
    maxTracks?: number;
    onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<AudiometaBatchResult> {
  const apiKey = (options.apiKey ?? db.getAudiometaApiKey()).trim();
  if (!apiKey) {
    return { total: 0, enriched: 0, skipped: tracks.length, missed: 0, rateLimited: false };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const throttleMs = options.throttleMs ?? 1000;
  const maxTracks = Math.min(50, Math.max(1, options.maxTracks ?? 50));

  // Filter out tracks that already have BPM or an active miss-cache entry.
  const pending: SourceTrack[] = [];
  let skipped = 0;
  for (const t of tracks.slice(0, maxTracks)) {
    const cached = db.getTrackAudioFeatures(t.id);
    if (cached?.bpm && cached.bpm > 0) {
      skipped += 1;
      continue;
    }
    if (db.getAudiometaMiss(buildMissKey('track', t.title, t.artist || ''))) {
      skipped += 1;
      continue;
    }
    pending.push(t);
  }

  const total = pending.length;
  if (total === 0) {
    return { total: 0, enriched: 0, skipped, missed: 0, rateLimited: false };
  }

  const pause = () => (throttleMs > 0 ? new Promise((r) => setTimeout(r, throttleMs)) : Promise.resolve());

  let enriched = 0;
  let missed = 0;
  let done = 0;
  let rateLimited = false;

  // Group tracks with an album name for album-level deduplication.
  const albumGroups = new Map<string, SourceTrack[]>();
  const looseTracks: SourceTrack[] = [];
  for (const t of pending) {
    const normAlb = normalizeMatchText(t.album);
    const normArt = normalizeMatchText(t.albumArtist || t.artist);
    if (normAlb && normAlb !== 'unknown album') {
      const gKey = `${normAlb}::${normArt}`;
      const list = albumGroups.get(gKey) ?? [];
      list.push(t);
      albumGroups.set(gKey, list);
    } else {
      looseTracks.push(t);
    }
  }

  try {
    for (const [groupKey, groupTracks] of albumGroups.entries()) {
      if (groupTracks.length < 2) {
        looseTracks.push(...groupTracks);
        continue;
      }

      const sample = groupTracks[0]!;
      const albumMissKey = buildMissKey('album', sample.album, sample.albumArtist || sample.artist || '');
      if (db.getAudiometaMiss(albumMissKey)) {
        looseTracks.push(...groupTracks);
        continue;
      }

      const q = [sample.album, sample.albumArtist && sample.albumArtist !== 'Unknown Artist' ? sample.albumArtist : sample.artist]
        .filter((s) => s && s !== 'Unknown Artist')
        .join(' ')
        .trim();

      const albSearch = await audiometaFetchJson<{ albums?: AudiometaAlbumRaw[]; results?: AudiometaAlbumRaw[]; data?: AudiometaAlbumRaw[] }>(
        `/search?q=${encodeURIComponent(q)}&type=album&limit=5`,
        apiKey,
        fetchFn,
      );
      await pause();

      const albCandidates = albSearch?.albums ?? albSearch?.results ?? albSearch?.data ?? [];
      const normSampleAlb = normalizeMatchText(sample.album);
      const matchedAlbum = albCandidates.find((a) => {
        const candAlb = normalizeMatchText(rawTitleText(a));
        return candAlb === normSampleAlb || (normSampleAlb.length >= 4 && candAlb.includes(normSampleAlb));
      });

      if (!matchedAlbum?.id) {
        db.setAudiometaMiss(albumMissKey, 'album');
        looseTracks.push(...groupTracks);
        continue;
      }

      const albTracksRes = await audiometaFetchJson<{ tracks?: AudiometaTrackRaw[]; data?: AudiometaTrackRaw[] }>(
        `/albums/${encodeURIComponent(matchedAlbum.id)}/tracks`,
        apiKey,
        fetchFn,
      );
      await pause();

      const albTracks = albTracksRes?.tracks ?? albTracksRes?.data ?? [];
      const matchedPairs: Array<{ local: SourceTrack; remote: AudiometaTrackRaw }> = [];
      for (const local of groupTracks) {
        const hit = albTracks.find((r) => isConfidentTrackMatch(local, r));
        if (hit) matchedPairs.push({ local, remote: hit });
        else looseTracks.push(local);
      }

      const needDetailIds = matchedPairs
        .filter((p) => !p.remote.audio_features && p.remote.id)
        .map((p) => p.remote.id);
      const detailMap = needDetailIds.length > 0 ? await fetchTracksByIds(needDetailIds, apiKey, fetchFn) : new Map();
      if (needDetailIds.length > 0) await pause();

      for (const { local, remote } of matchedPairs) {
        const full = detailMap.get(remote.id) ?? remote;
        const mapped = mapRawFeaturesToRecord(local.id, full);
        if (mapped) {
          saveAndLogFeatures(db, mapped);
          enriched += 1;
        } else {
          db.setAudiometaMiss(buildMissKey('track', local.title, local.artist || ''), 'track');
          missed += 1;
        }
        done += 1;
        options.onProgress?.(done, total);
      }
      void groupKey;
    }

    for (const local of looseTracks) {
      const hit = await resolveAudiometaForTrack(db, local, apiKey, fetchFn);
      if (hit) enriched += 1;
      else missed += 1;
      done += 1;
      options.onProgress?.(done, total);
      if (done < total) await pause();
    }
  } catch (err) {
    if (err instanceof AudiometaRateLimitError) {
      rateLimited = true;
    } else {
      throw err;
    }
  }

  return { total, enriched, skipped, missed, rateLimited };
}

export async function searchAudiometaTrackCandidates(
  query: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<EnrichCandidate[]> {
  const key = apiKey.trim();
  if (!key || !query.trim()) return [];
  try {
    const res = await audiometaFetchJson<{ tracks?: AudiometaTrackRaw[]; results?: AudiometaTrackRaw[]; data?: AudiometaTrackRaw[] }>(
      `/search?q=${encodeURIComponent(query.trim())}&type=track&limit=5`,
      key,
      fetchFn,
    );
    const list = res?.tracks ?? res?.results ?? res?.data ?? [];
    return list
      .filter((t) => t.id && rawTitleText(t))
      .map((t) => {
        const albObj = typeof t.album === 'object' && t.album !== null ? t.album : null;
        const albTitle =
          typeof t.album === 'string' ? t.album.trim() : (albObj?.title ?? albObj?.name ?? '').trim() || null;
        const artUrl = albObj?.artwork_url || albObj?.cover_url || null;
        return {
          id: `audiometa:${t.id}`,
          source: 'audiometa' as const,
          title: rawTitleText(t),
          artist: rawArtistText(t) || null,
          album: albTitle,
          year: albObj?.release_date ? albObj.release_date.slice(0, 4) : null,
          format: null,
          label: null,
          isrc: t.isrc?.trim() || null,
          artworkUrl: artUrl,
          highResArtworkUrl: artUrl,
        };
      });
  } catch (err) {
    if (err instanceof AudiometaRateLimitError) return [];
    return [];
  }
}

export async function searchAudiometaAlbumCandidates(
  query: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<EnrichCandidate[]> {
  const key = apiKey.trim();
  if (!key || !query.trim()) return [];
  try {
    const res = await audiometaFetchJson<{ albums?: AudiometaAlbumRaw[]; results?: AudiometaAlbumRaw[]; data?: AudiometaAlbumRaw[] }>(
      `/search?q=${encodeURIComponent(query.trim())}&type=album&limit=5`,
      key,
      fetchFn,
    );
    const list = res?.albums ?? res?.results ?? res?.data ?? [];
    return list
      .filter((a) => a.id && rawTitleText(a))
      .map((a) => ({
        id: a.id,
        source: 'audiometa' as const,
        title: rawTitleText(a),
        artist: rawArtistText(a) || null,
        year: a.release_date ? a.release_date.slice(0, 4) : null,
        format: null,
        label: a.label?.trim() || null,
        genre: a.genre?.trim() || null,
        upc: a.upc?.trim() || null,
        trackTotal: typeof a.total_tracks === 'number' ? a.total_tracks : null,
        artworkUrl: a.artwork_url || a.cover_url || null,
        highResArtworkUrl: a.artwork_url || a.cover_url || null,
      }));
  } catch (err) {
    if (err instanceof AudiometaRateLimitError) return [];
    return [];
  }
}

export async function fetchAudiometaAlbumTracks(
  albumId: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<EnrichTrackEntry[]> {
  const key = apiKey.trim();
  if (!key || !albumId.trim()) return [];
  try {
    const res = await audiometaFetchJson<{ tracks?: AudiometaTrackRaw[]; data?: AudiometaTrackRaw[] }>(
      `/albums/${encodeURIComponent(albumId)}/tracks`,
      key,
      fetchFn,
    );
    const list = res?.tracks ?? res?.data ?? [];
    return list.map((t, i) => ({
      trackNumber: typeof t.track_number === 'number' ? t.track_number : i + 1,
      discNumber: typeof t.disc_number === 'number' ? t.disc_number : 1,
      title: rawTitleText(t) || `Track ${i + 1}`,
      artist: rawArtistText(t) || null,
      isrc: t.isrc?.trim() || null,
      durationSec: rawDurationSec(t),
    }));
  } catch {
    return [];
  }
}
