import { extname } from 'node:path';
import type { IAudioMetadata } from 'music-metadata';
import type { ScanProgress, ScanResult, SourceScanResult, SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import {
  fallbackMetadataFromPath,
  formatNameForExt,
  mimeForAudioExt,
  resolveTrackDurationSeconds,
  SUPPORTED_AUDIO_EXTENSIONS,
} from '../library/metadata';
import { fetchRangeChunk } from '../library/rangeReader';
import { logInfo, logWarn } from '../logging/logger';
import { getGoogleDriveAccessToken } from './auth';
import { gdriveStreamUrl } from './protocol';

const GDRIVE_FOLDERS_KEY = 'gdrive_folders_v1';
const INITIAL_RANGE_BYTES = 256 * 1024;
const WAV_INITIAL_RANGE_BYTES = 64 * 1024;
const INDEXER_CONCURRENCY = 3;

export interface GdriveFolderEntry {
  id: string;
  name: string;
}

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  md5Checksum?: string;
}

export function loadGdriveFolders(db: LibraryDatabase): GdriveFolderEntry[] {
  const raw = db.getSetting<GdriveFolderEntry[]>(GDRIVE_FOLDERS_KEY);
  return Array.isArray(raw) ? raw.filter((f) => Boolean(f?.id && f?.name)) : [];
}

export function saveGdriveFolders(db: LibraryDatabase, folders: GdriveFolderEntry[]): GdriveFolderEntry[] {
  const dedup = new Map<string, GdriveFolderEntry>();
  for (const f of folders) {
    if (f?.id?.trim() && f?.name?.trim()) {
      dedup.set(f.id.trim(), { id: f.id.trim(), name: f.name.trim() });
    }
  }
  const clean = [...dedup.values()];
  db.setSetting(GDRIVE_FOLDERS_KEY, clean);
  return clean;
}

export function gdriveTrackId(fileId: string): string {
  return `gdrive_${fileId}`;
}

export async function listDriveSubfolders(
  db: LibraryDatabase,
  parentId = 'root',
  fetchFn: typeof fetch = fetch,
): Promise<GdriveFolderEntry[]> {
  const token = await getGoogleDriveAccessToken(db, false, fetchFn);
  const folders: GdriveFolderEntry[] = [];
  let pageToken: string | undefined;

  do {
    const url = new URL('https://www.googleapis.com/drive/v3/files');
    url.searchParams.set(
      'q',
      `'${parentId.replace(/'/g, "\\'")}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    );
    url.searchParams.set('fields', 'nextPageToken,files(id,name)');
    url.searchParams.set('orderBy', 'name');
    url.searchParams.set('pageSize', '200');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    url.searchParams.set('supportsAllDrives', 'true');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetchFn(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      throw new Error(`Could not list Google Drive folders (${res.status})`);
    }
    const data = (await res.json()) as { nextPageToken?: string; files?: Array<{ id?: string; name?: string }> };
    for (const f of data.files ?? []) {
      if (f.id && f.name) folders.push({ id: f.id, name: f.name });
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return folders;
}

interface DiscoveredDriveFile {
  fileId: string;
  relativePath: string;
  folderHint: string;
  sizeBytes?: number;
  modifiedAt: number;
  md5Checksum?: string;
}

async function listDriveAudioFiles(
  db: LibraryDatabase,
  folders: GdriveFolderEntry[],
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<DiscoveredDriveFile[]> {
  const token = await getGoogleDriveAccessToken(db, false, fetchFn);
  const out: DiscoveredDriveFile[] = [];
  const visited = new Set<string>();
  const queue: Array<{ id: string; pathPrefix: string; rootName: string }> = folders.map((f) => ({
    id: f.id,
    pathPrefix: '',
    rootName: f.name,
  }));

  while (queue.length > 0) {
    if (signal?.aborted) break;
    const current = queue.shift()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);

    let pageToken: string | undefined;
    do {
      if (signal?.aborted) break;
      const url = new URL('https://www.googleapis.com/drive/v3/files');
      url.searchParams.set('q', `'${current.id.replace(/'/g, "\\'")}' in parents and trashed = false`);
      url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum)');
      url.searchParams.set('pageSize', '1000');
      url.searchParams.set('includeItemsFromAllDrives', 'true');
      url.searchParams.set('supportsAllDrives', 'true');
      if (pageToken) url.searchParams.set('pageToken', pageToken);

      const res = await fetchFn(url.toString(), {
        headers: { Authorization: `Bearer ${token}` },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`Failed listing Google Drive folder (${res.status})`);
      }
      const data = (await res.json()) as { nextPageToken?: string; files?: DriveFileItem[] };
      for (const item of data.files ?? []) {
        if (!item.id || !item.name) continue;
        if (item.mimeType === 'application/vnd.google-apps.folder') {
          queue.push({
            id: item.id,
            pathPrefix: current.pathPrefix ? `${current.pathPrefix}/${item.name}` : item.name,
            rootName: current.rootName,
          });
          continue;
        }
        const ext = extname(item.name).toLowerCase();
        if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) continue;
        const sizeBytes = item.size ? Number.parseInt(item.size, 10) : undefined;
        const modMs = item.modifiedTime ? Date.parse(item.modifiedTime) : NaN;
        out.push({
          fileId: item.id,
          relativePath: current.pathPrefix ? `${current.pathPrefix}/${item.name}` : item.name,
          folderHint: current.rootName,
          sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : undefined,
          modifiedAt: Number.isFinite(modMs) && modMs > 0 ? modMs : Date.now(),
          md5Checksum: item.md5Checksum,
        });
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
  }

  return out;
}

export async function probeDriveAudioTrack(
  file: DiscoveredDriveFile,
  db: LibraryDatabase,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SourceTrack> {
  const ext = extname(file.relativePath).toLowerCase();
  const mimeType = mimeForAudioExt(ext);
  const fallback = fallbackMetadataFromPath(file.relativePath, file.folderHint);
  const isWavLike = ext === '.wav' || ext === '.aif' || ext === '.aiff';
  const endByte = (isWavLike ? WAV_INITIAL_RANGE_BYTES : INITIAL_RANGE_BYTES) - 1;

  const mediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.fileId)}?alt=media`;
  const token = await getGoogleDriveAccessToken(db, false, fetchFn);
  const chunk = await fetchRangeChunk(
    mediaUrl,
    endByte,
    fetchFn,
    signal,
    0,
    { Authorization: `Bearer ${token}` },
    15_000,
  );

  let meta: IAudioMetadata | null = null;
  const { parseBuffer } = await import('music-metadata');
  const totalBytes = file.sizeBytes ?? chunk.totalSize;

  try {
    meta = await parseBuffer(chunk.bytes, { mimeType, size: totalBytes }, { duration: true, skipCovers: true });
  } catch (err) {
    logWarn('gdrive-indexer', `parseBuffer failed for ${file.relativePath}: ${err instanceof Error ? err.message : String(err)}`);
    meta = null;
  }

  const common = meta?.common;
  const format = meta?.format;
  const resolvedFormat = formatNameForExt(ext, format?.container, format?.codec);
  const duration = resolveTrackDurationSeconds(format, resolvedFormat, totalBytes, chunk.bytes.byteLength);
  const bitrate =
    totalBytes && duration && duration > 0
      ? Math.round((totalBytes * 8) / duration / 1000)
      : format?.bitrate && Number.isFinite(format.bitrate)
        ? Math.round(format.bitrate / 1000)
        : null;

  const artist =
    common?.artist?.trim() ||
    common?.artists?.filter(Boolean).join(', ').trim() ||
    fallback.artist;
  const albumArtist =
    common?.albumArtist?.trim() ||
    common?.albumArtists?.filter(Boolean).join(', ').trim() ||
    artist;
  const id = gdriveTrackId(file.fileId);

  return {
    id,
    title: common?.title?.trim() || fallback.title,
    artist,
    album: common?.album?.trim() || fallback.album,
    albumArtist,
    trackNumber: common?.trackNumber ?? fallback.trackNumber,
    discNumber: common?.discNumber ?? null,
    year: common?.year ?? fallback.year,
    isrc: common?.isrcs?.find((s) => Boolean(s?.trim()))?.trim() || null,
    duration,
    durationVerified: duration !== null,
    verifiedSize: duration !== null ? (totalBytes ?? null) : null,
    verifiedModtime: duration !== null && file.modifiedAt ? String(file.modifiedAt) : null,
    md5Checksum: file.md5Checksum ?? null,
    format: resolvedFormat,
    bitrate,
    sampleRate: format?.sampleRate ?? null,
    bitDepth: format?.bitsPerSample ?? null,
    artworkPath: null,
    streamUrl: gdriveStreamUrl(id),
    source: 'gdrive',
    sourcePath: file.relativePath,
    size: totalBytes ?? null,
    modifiedAt: file.modifiedAt,
    genre: common?.genres?.filter(Boolean).join(', ').trim() || null,
  };
}

export async function scanGoogleDrive({
  db,
  force = false,
  fetchFn = fetch,
  onProgress,
  signal,
}: {
  db: LibraryDatabase;
  force?: boolean;
  fetchFn?: typeof fetch;
  onProgress?: (progress: ScanProgress) => void;
  signal?: AbortSignal;
}): Promise<SourceScanResult & { delta: { upserts: SourceTrack[]; removeIds: string[] } }> {
  const started = Date.now();
  const folders = loadGdriveFolders(db);
  if (folders.length === 0) {
    return {
      tracks: [],
      delta: { upserts: [], removeIds: [] },
      result: { source: 'gdrive', indexedCount: 0, skippedCount: 0, removedCount: 0, errors: [], durationMs: 0 },
    };
  }

  onProgress?.({ source: 'gdrive', phase: 'listing', scanned: 0, total: 0 });
  const files = await listDriveAudioFiles(db, folders, fetchFn, signal);

  const existingTracks = db.getSourceTracks('gdrive');
  const existingById = new Map(existingTracks.map((t) => [t.id, t]));
  const seenIds = new Set(files.map((f) => gdriveTrackId(f.fileId)));
  const removeIds = existingTracks.filter((t) => !seenIds.has(t.id)).map((t) => t.id);

  const skipped: SourceTrack[] = [];
  const toProbe: DiscoveredDriveFile[] = [];

  for (const file of files) {
    const existing = existingById.get(gdriveTrackId(file.fileId));
    const modMatches = existing !== undefined && existing.modifiedAt === file.modifiedAt;
    const sizeMatches =
      existing !== undefined && (existing.size == null || file.sizeBytes === undefined || existing.size === file.sizeBytes);
    const md5Matches =
      existing !== undefined &&
      (!file.md5Checksum || !existing.md5Checksum || existing.md5Checksum === file.md5Checksum);
    const verifiedMatches =
      existing !== undefined &&
      Boolean(existing.durationVerified) &&
      (existing.verifiedSize == null || file.sizeBytes === undefined || existing.verifiedSize === file.sizeBytes) &&
      (existing.verifiedModtime == null || existing.verifiedModtime === String(file.modifiedAt));

    if (!force && existing && modMatches && sizeMatches && md5Matches && verifiedMatches) {
      skipped.push(existing);
    } else {
      toProbe.push(file);
    }
  }

  const total = toProbe.length;
  const upserts: SourceTrack[] = [];
  const errors: string[] = [];
  let cursor = 0;
  let scanned = 0;

  const workers = Array.from({ length: Math.min(INDEXER_CONCURRENCY, Math.max(1, total)) }, async () => {
    while (cursor < toProbe.length) {
      if (signal?.aborted) return;
      const file = toProbe[cursor++]!;
      onProgress?.({ source: 'gdrive', phase: 'indexing', scanned, total, currentPath: file.relativePath });
      try {
        const track = await probeDriveAudioTrack(file, db, fetchFn, signal);
        upserts.push(track);
      } catch (err) {
        errors.push(`${file.relativePath}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        scanned += 1;
        onProgress?.({ source: 'gdrive', phase: 'indexing', scanned, total, currentPath: file.relativePath });
      }
    }
  });

  await Promise.all(workers);
  logInfo('gdrive-indexer', `Scanned Google Drive: ${upserts.length} indexed, ${skipped.length} skipped, ${removeIds.length} removed`);
  onProgress?.({ source: 'gdrive', phase: 'done', scanned, total });

  return {
    tracks: [...skipped, ...upserts],
    delta: { upserts, removeIds },
    result: {
      source: 'gdrive',
      indexedCount: upserts.length,
      skippedCount: skipped.length,
      removedCount: removeIds.length,
      errors,
      durationMs: Date.now() - started,
    },
  };
}
