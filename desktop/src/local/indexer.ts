import { createHash } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { extname, join, normalize, relative } from 'node:path';
import type { IAudioMetadata } from 'music-metadata';
import type { ScanProgress, SourceScanResult, SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { logInfo, logWarn } from '../logging/logger';
import {
  fallbackMetadataFromPath,
  formatNameForExt,
  resolveTrackDurationSeconds,
  SUPPORTED_AUDIO_EXTENSIONS,
} from '../library/metadata';
import type { LocalFolderEntry } from './config';

export const LOCAL_SRC_SCHEME = 'bitchord-local-src';
const INDEX_CONCURRENCY = 4;

export interface DiscoveredLocalAudioFile {
  fullPath: string;
  relativePath: string;
  folderName: string;
  size: number;
  modifiedAt: number;
}

function pathKey(fullPath: string): string {
  const norm = normalize(fullPath);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function localTrackId(fullPath: string): string {
  return `loc_${createHash('sha1').update(pathKey(fullPath)).digest('hex').slice(0, 20)}`;
}

export function localStreamUrl(trackId: string): string {
  return `${LOCAL_SRC_SCHEME}://track/${encodeURIComponent(trackId)}`;
}

export async function walkLocalFolders(
  folders: LocalFolderEntry[],
  signal?: AbortSignal,
): Promise<{ files: DiscoveredLocalAudioFile[]; errors: string[] }> {
  const files: DiscoveredLocalAudioFile[] = [];
  const errors: string[] = [];
  const seenFiles = new Set<string>();
  const visitedDirs = new Set<string>();

  for (const folder of folders) {
    if (signal?.aborted) break;
    const rootPath = normalize(folder.path);
    const folderStat = await stat(rootPath).catch(() => null);
    if (!folderStat?.isDirectory()) {
      errors.push(`Folder unavailable: ${rootPath}`);
      continue;
    }

    const queue: string[] = [rootPath];
    while (queue.length > 0) {
      if (signal?.aborted) break;
      const dir = queue.shift()!;
      let canonicalDir = pathKey(dir);
      try {
        canonicalDir = pathKey(await realpath(dir));
      } catch {
        // Use normalized path if realpath fails.
      }
      if (visitedDirs.has(canonicalDir)) continue;
      visitedDirs.add(canonicalDir);

      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        errors.push(`${dir}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      for (const entry of entries) {
        if (signal?.aborted) break;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          queue.push(fullPath);
          continue;
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const ext = extname(entry.name).toLowerCase();
        if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) continue;

        const key = pathKey(fullPath);
        if (seenFiles.has(key)) continue;

        const info = await stat(fullPath).catch(() => null);
        if (!info?.isFile()) continue;

        seenFiles.add(key);
        files.push({
          fullPath: normalize(fullPath),
          relativePath: relative(rootPath, fullPath).replace(/\\/g, '/'),
          folderName: folder.name,
          size: info.size,
          modifiedAt: Math.round(info.mtimeMs),
        });
      }
    }
  }

  return { files, errors };
}

export async function parseLocalAudioFile(
  file: DiscoveredLocalAudioFile,
  db: Pick<LibraryDatabase, 'saveArtwork'>,
  existingId?: string,
): Promise<SourceTrack> {
  const ext = extname(file.fullPath).toLowerCase();
  const fallback = fallbackMetadataFromPath(file.relativePath, file.folderName);

  let meta: IAudioMetadata | null = null;
  const { parseFile } = await import('music-metadata');
  try {
    meta = await parseFile(file.fullPath, { duration: true, skipCovers: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`Breve local indexer: parseFile failed for ${file.fullPath}`, err);
    logWarn('local-indexer', `parseFile failed for ${file.relativePath}: ${msg}`);
    meta = null;
  }

  const common = meta?.common;
  const format = meta?.format;
  const resolvedFormat = formatNameForExt(ext, format?.container, format?.codec);
  const duration = resolveTrackDurationSeconds(format, resolvedFormat, file.size, file.size);

  const bitrate =
    file.size > 0 && duration && duration > 0
      ? Math.round((file.size * 8) / duration / 1000)
      : format?.bitrate && Number.isFinite(format.bitrate)
        ? Math.round(format.bitrate / 1000)
        : null;

  let artworkPath: string | null = null;
  const pic = common?.picture?.[0];
  if (pic?.data && pic.data.byteLength > 0) {
    artworkPath = db.saveArtwork(pic.data, pic.format || 'image/jpeg');
  }

  const artist =
    common?.artist?.trim() ||
    common?.artists?.filter(Boolean).join(', ').trim() ||
    fallback.artist;
  const albumArtist =
    common?.albumArtist?.trim() ||
    common?.albumArtists?.filter(Boolean).join(', ').trim() ||
    artist;
  const isrc = common?.isrcs?.find((s) => Boolean(s?.trim()))?.trim() || null;
  const taggedAlbum = common?.album?.trim();
  if (!taggedAlbum && meta) {
    const msg = `empty album tag for ${file.relativePath} (${resolvedFormat}), falling back to "${fallback.album}"`;
    console.info(`Breve local indexer: ${msg}`);
    logInfo('local-indexer', msg);
  } else if (!meta) {
    logWarn('local-indexer', `no parsed metadata for ${file.relativePath} (${resolvedFormat}), using fallback`);
  }
  const id = existingId || localTrackId(file.fullPath);

  return {
    id,
    title: common?.title?.trim() || fallback.title,
    artist,
    album: taggedAlbum || fallback.album,
    albumArtist,
    trackNumber: common?.trackNumber ?? fallback.trackNumber,
    discNumber: common?.discNumber ?? null,
    year: common?.year ?? fallback.year,
    isrc,
    duration,
    durationVerified: duration !== null,
    verifiedSize: duration !== null ? file.size : null,
    verifiedModtime: duration !== null && file.modifiedAt ? String(file.modifiedAt) : null,
    format: resolvedFormat,
    bitrate,
    sampleRate: format?.sampleRate ?? null,
    bitDepth: format?.bitsPerSample ?? null,
    artworkPath,
    streamUrl: localStreamUrl(id),
    source: 'local',
    sourcePath: file.fullPath,
    size: file.size,
    modifiedAt: file.modifiedAt,
  };
}

export interface LocalIndexerOptions {
  folders: LocalFolderEntry[];
  db: Pick<LibraryDatabase, 'saveArtwork'> & Partial<Pick<LibraryDatabase, 'getSourceTracks'>>;
  force?: boolean;
  onProgress?: (progress: ScanProgress) => void;
  signal?: AbortSignal;
}

export async function scanLocalFolders({
  folders,
  db,
  force = false,
  onProgress,
  signal,
}: LocalIndexerOptions): Promise<SourceScanResult> {
  const started = Date.now();
  onProgress?.({
    source: 'local',
    phase: 'listing',
    scanned: 0,
    total: 0,
  });

  const { files, errors } = await walkLocalFolders(folders, signal);
  const existingTracks = db.getSourceTracks?.('local') ?? [];
  const existingByPath = new Map(existingTracks.map((t) => [pathKey(t.sourcePath), t]));
  const seenKeys = new Set(files.map((f) => pathKey(f.fullPath)));
  const removeIds = existingTracks.filter((t) => !seenKeys.has(pathKey(t.sourcePath))).map((t) => t.id);

  const skippedTracks: SourceTrack[] = [];
  const toIndex: Array<{ file: DiscoveredLocalAudioFile; existingId?: string }> = [];

  for (const file of files) {
    const existing = existingByPath.get(pathKey(file.fullPath));
    const modMatches = existing !== undefined && existing.modifiedAt === file.modifiedAt;
    const sizeMatches = existing !== undefined && (existing.size == null || existing.size === file.size);
    const verifiedMatches =
      existing !== undefined &&
      Boolean(existing.durationVerified) &&
      (existing.verifiedSize == null || existing.verifiedSize === file.size) &&
      (existing.verifiedModtime == null || existing.verifiedModtime === String(file.modifiedAt));
    if (!force && existing && modMatches && sizeMatches && verifiedMatches) {
      skippedTracks.push(existing);
    } else {
      toIndex.push({ file, existingId: existing?.id });
    }
  }

  const total = toIndex.length;
  const upserts: SourceTrack[] = [];
  let cursor = 0;
  let scanned = 0;

  const workers = Array.from({ length: Math.min(INDEX_CONCURRENCY, Math.max(1, total)) }, async () => {
    while (cursor < toIndex.length) {
      if (signal?.aborted) return;
      const idx = cursor++;
      const { file, existingId } = toIndex[idx]!;
      onProgress?.({
        source: 'local',
        phase: 'indexing',
        scanned,
        total,
        currentPath: file.relativePath,
      });
      try {
        const track = await parseLocalAudioFile(file, db, existingId);
        upserts.push(track);
      } catch (err) {
        errors.push(`${file.fullPath}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        scanned += 1;
        onProgress?.({
          source: 'local',
          phase: 'indexing',
          scanned,
          total,
          currentPath: file.relativePath,
        });
      }
    }
  });

  await Promise.all(workers);

  onProgress?.({
    source: 'local',
    phase: 'done',
    scanned,
    total,
  });

  return {
    tracks: [...skippedTracks, ...upserts],
    delta: {
      upserts,
      removeIds,
    },
    result: {
      source: 'local',
      indexedCount: upserts.length,
      skippedCount: skippedTracks.length,
      removedCount: removeIds.length,
      errors,
      durationMs: Date.now() - started,
    },
  };
}
