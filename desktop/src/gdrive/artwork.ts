import { extname } from 'node:path';
import type { LibraryDatabase } from '../library/db';
import { ARTWORK_SCHEME } from '../library/db';
import { mimeForAudioExt } from '../library/metadata';
import { fetchRangeChunk } from '../library/rangeReader';
import { logWarn } from '../logging/logger';
import { enrichTrackMetadata } from '../metadata/enrich';
import { getGoogleDriveAccessToken } from './auth';
import { extractDriveFileId } from './protocol';

const EMBEDDED_ART_INITIAL_BYTES = 512 * 1024;
const EMBEDDED_ART_EXPANDED_BYTES = 2 * 1024 * 1024;
const COVER_NAME_PRIORITY = ['cover', 'folder', 'front', 'album', 'artwork'];

const inFlightByTrack = new Map<string, Promise<string | null>>();
const missedTrackIds = new Set<string>();
const folderCoverCache = new Map<string, string | null>();

export function gdriveLazyArtworkUrl(trackId: string): string {
  return `${ARTWORK_SCHEME}://gdrive/${encodeURIComponent(trackId)}`;
}

export function gdriveAlbumLazyArtworkUrl(albumId: string): string {
  return `${ARTWORK_SCHEME}://gdrive-album/${encodeURIComponent(albumId)}`;
}

export function clearGdriveArtworkSessionCache(): void {
  missedTrackIds.clear();
  folderCoverCache.clear();
}

async function extractEmbeddedCoverFromDrive(
  fileId: string,
  relativePath: string,
  totalBytesHint: number | null | undefined,
  db: LibraryDatabase,
  fetchFn: typeof fetch,
): Promise<string | null> {
  const ext = extname(relativePath).toLowerCase();
  const mimeType = mimeForAudioExt(ext);
  const mediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const token = await getGoogleDriveAccessToken(db, false, fetchFn);
  const { parseBuffer } = await import('music-metadata');

  const firstEnd = EMBEDDED_ART_INITIAL_BYTES - 1;
  const firstChunk = await fetchRangeChunk(
    mediaUrl,
    firstEnd,
    fetchFn,
    undefined,
    0,
    { Authorization: `Bearer ${token}` },
    15_000,
  );
  const totalBytes = totalBytesHint ?? firstChunk.totalSize;

  let meta = await parseBuffer(firstChunk.bytes, { mimeType, size: totalBytes }, { duration: false, skipCovers: false }).catch(
    () => null,
  );
  let picture = meta?.common?.picture?.[0];

  if (!picture?.data?.length && (!totalBytes || totalBytes > EMBEDDED_ART_INITIAL_BYTES)) {
    const secondEnd = EMBEDDED_ART_EXPANDED_BYTES - 1;
    const secondChunk = await fetchRangeChunk(
      mediaUrl,
      secondEnd,
      fetchFn,
      undefined,
      0,
      { Authorization: `Bearer ${token}` },
      15_000,
    );
    meta = await parseBuffer(secondChunk.bytes, { mimeType, size: totalBytes ?? secondChunk.totalSize }, { duration: false, skipCovers: false }).catch(
      () => null,
    );
    picture = meta?.common?.picture?.[0];
  }

  if (!picture?.data?.length) return null;
  return db.saveArtwork(new Uint8Array(picture.data), picture.format || 'image/jpeg');
}

async function fetchDriveFolderCover(
  fileId: string,
  db: LibraryDatabase,
  fetchFn: typeof fetch,
): Promise<string | null> {
  const token = await getGoogleDriveAccessToken(db, false, fetchFn);
  const metaRes = await fetchFn(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=parents&supportsAllDrives=true`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8_000),
    },
  );
  if (!metaRes.ok) return null;
  const meta = (await metaRes.json()) as { parents?: string[] };
  const parentId = meta.parents?.[0];
  if (!parentId) return null;

  if (folderCoverCache.has(parentId)) {
    return folderCoverCache.get(parentId) ?? null;
  }

  const listUrl = new URL('https://www.googleapis.com/drive/v3/files');
  listUrl.searchParams.set(
    'q',
    `'${parentId.replace(/'/g, "\\'")}' in parents and mimeType contains 'image/' and trashed = false`,
  );
  listUrl.searchParams.set('fields', 'files(id,name,mimeType)');
  listUrl.searchParams.set('pageSize', '25');
  listUrl.searchParams.set('includeItemsFromAllDrives', 'true');
  listUrl.searchParams.set('supportsAllDrives', 'true');

  const listRes = await fetchFn(listUrl.toString(), {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (!listRes.ok) {
    folderCoverCache.set(parentId, null);
    return null;
  }
  const listData = (await listRes.json()) as { files?: Array<{ id?: string; name?: string; mimeType?: string }> };
  const images = (listData.files ?? []).filter((f): f is { id: string; name: string; mimeType: string } =>
    Boolean(f.id && f.name),
  );
  if (images.length === 0) {
    folderCoverCache.set(parentId, null);
    return null;
  }

  const scoreImage = (name: string) => {
    const base = name.toLowerCase().replace(/\.[^.]+$/, '');
    const idx = COVER_NAME_PRIORITY.indexOf(base);
    if (idx !== -1) return idx;
    if (COVER_NAME_PRIORITY.some((kw) => base.includes(kw))) return COVER_NAME_PRIORITY.length;
    return COVER_NAME_PRIORITY.length + 1;
  };
  images.sort((a, b) => scoreImage(a.name) - scoreImage(b.name));
  const best = images[0]!;

  const imgRes = await fetchFn(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(best.id)}?alt=media`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12_000),
    },
  );
  if (!imgRes.ok) {
    folderCoverCache.set(parentId, null);
    return null;
  }
  const bytes = new Uint8Array(await imgRes.arrayBuffer());
  if (bytes.byteLength === 0) {
    folderCoverCache.set(parentId, null);
    return null;
  }
  const mime = imgRes.headers.get('content-type') || best.mimeType || 'image/jpeg';
  const artUrl = db.saveArtwork(bytes, mime);
  folderCoverCache.set(parentId, artUrl);
  return artUrl;
}

async function fetchOnlineArtworkFallback(
  title: string,
  artist: string,
  album: string,
  isrc: string | null | undefined,
  db: LibraryDatabase,
  fetchFn: typeof fetch,
): Promise<string | null> {
  if (!title.trim() && !album.trim()) return null;
  const result = await enrichTrackMetadata({
    title,
    artist,
    album,
    isrc: isrc ?? undefined,
  }).catch(() => null);
  const artworkUrl = result?.candidates?.find((c) => Boolean(c.artworkUrl))?.artworkUrl;
  if (!artworkUrl) return null;

  const res = await fetchFn(artworkUrl, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0) return null;
  const mime = res.headers.get('content-type') || 'image/jpeg';
  return db.saveArtwork(bytes, mime);
}

/**
 * Lazily resolves and caches cover art on disk for a Google Drive track.
 * Tries bounded embedded cover extraction, Drive folder cover fallback,
 * then online metadata artwork lookup.
 */
export async function ensureGdriveTrackArtwork(
  trackId: string,
  db: LibraryDatabase,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  const track = db.getTrackById(trackId);
  if (!track || track.source !== 'gdrive') return null;

  if (track.artworkPath && /^bitchord-artwork:\/\/art\//i.test(track.artworkPath)) {
    return track.artworkPath;
  }
  if (missedTrackIds.has(trackId)) return null;

  const existing = inFlightByTrack.get(trackId);
  if (existing) return existing;

  const promise = (async () => {
    try {
      const fileId = extractDriveFileId(trackId);
      if (fileId) {
        const embedded = await extractEmbeddedCoverFromDrive(
          fileId,
          track.sourcePath,
          track.size,
          db,
          fetchFn,
        ).catch((err) => {
          logWarn('gdrive-artwork', `Embedded cover read failed for ${track.sourcePath}: ${String(err)}`);
          return null;
        });
        if (embedded) {
          db.updateTrackArtwork(trackId, embedded, false);
          return embedded;
        }

        const folderArt = await fetchDriveFolderCover(fileId, db, fetchFn).catch((err) => {
          logWarn('gdrive-artwork', `Folder cover lookup failed for ${track.sourcePath}: ${String(err)}`);
          return null;
        });
        if (folderArt) {
          db.updateTrackArtwork(trackId, folderArt, true);
          return folderArt;
        }
      }

      const onlineArt = await fetchOnlineArtworkFallback(
        track.title,
        track.artist,
        track.album,
        track.isrc,
        db,
        fetchFn,
      ).catch(() => null);
      if (onlineArt) {
        db.updateTrackArtwork(trackId, onlineArt, true);
        return onlineArt;
      }

      missedTrackIds.add(trackId);
      return null;
    } finally {
      inFlightByTrack.delete(trackId);
    }
  })();

  inFlightByTrack.set(trackId, promise);
  return promise;
}
