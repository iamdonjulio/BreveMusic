import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import type { IAudioMetadata } from 'music-metadata';
import type { ScanProgress, SourceId, SourceScanResult, SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { logInfo, logWarn } from '../logging/logger';
import {
  fallbackMetadataFromPath,
  formatNameForExt,
  mimeForAudioExt,
  SUPPORTED_AUDIO_EXTENSIONS,
  type FallbackTags,
} from '../library/metadata';
import { detectDefaultRclonePath, type RcloneConfig } from './config';

export { SUPPORTED_AUDIO_EXTENSIONS, fallbackMetadataFromPath, type FallbackTags };

const INITIAL_RANGE_BYTES = 2 * 1024 * 1024; // 2 MB initial header read
const EXPANDED_RANGE_BYTES = 8 * 1024 * 1024; // 8 MB fallback for large embedded art / trailing tags
const INDEX_CONCURRENCY = 4;

export interface CrawledAudioFile {
  relativePath: string;
  encodedPath: string;
  streamUrl: string;
  size?: number;
  modifiedAt?: number;
}

export interface RcloneLsjsonEntry {
  Path?: string;
  Size?: number;
  ModTime?: string;
  IsDir?: boolean;
}

export function encodeRelativePath(relativePath: string): string {
  return relativePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function buildRcloneLsjsonArgs(config: Pick<RcloneConfig, 'remote' | 'configPath'>): string[] {
  const args = ['lsjson', '-R', '--files-only', config.remote];
  if (config.configPath) {
    args.push('--config', config.configPath);
  }
  return args;
}

export function parseRcloneLsjsonOutput(rawJson: string, baseUrl: string): CrawledAudioFile[] {
  const parsed: unknown = JSON.parse(rawJson);
  if (!Array.isArray(parsed)) {
    throw new Error('rclone lsjson did not return a JSON array.');
  }
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const files: CrawledAudioFile[] = [];

  for (const item of parsed as RcloneLsjsonEntry[]) {
    if (!item || item.IsDir || typeof item.Path !== 'string') continue;
    const relativePath = item.Path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relativePath) continue;
    const ext = extname(relativePath).toLowerCase();
    if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) continue;

    const encodedPath = encodeRelativePath(relativePath);
    const size = typeof item.Size === 'number' && Number.isFinite(item.Size) && item.Size >= 0 ? item.Size : undefined;
    const modMs = typeof item.ModTime === 'string' ? Date.parse(item.ModTime) : NaN;
    const modifiedAt = Number.isFinite(modMs) ? modMs : undefined;

    files.push({
      relativePath,
      encodedPath,
      streamUrl: `${normalizedBase}/${encodedPath}`,
      size,
      modifiedAt,
    });
  }

  return files;
}

export async function listAudioFilesViaLsjson(
  baseUrl: string,
  config: Pick<RcloneConfig, 'rclonePath' | 'configPath' | 'remote'>,
  signal?: AbortSignal,
  spawnFn: typeof spawn = spawn,
): Promise<CrawledAudioFile[]> {
  if (!config.remote.trim()) {
    throw new Error('Remote path is required for rclone lsjson.');
  }
  if (config.rclonePath && !existsSync(config.rclonePath)) {
    throw new Error(`rclone binary not found at ${config.rclonePath}`);
  }

  const binary =
    config.rclonePath || detectDefaultRclonePath() || (process.platform === 'win32' ? 'rclone.exe' : 'rclone');
  const args = buildRcloneLsjsonArgs(config);

  const stdout = await new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Scan aborted'));
      return;
    }

    const child = spawnFn(binary, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const chunks: Buffer[] = [];
    let stderrTail = '';
    let settled = false;

    const finish = (err?: Error, out?: string) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(out ?? '');
    };

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if already exited.
      }
      finish(new Error('Scan aborted'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = `${stderrTail}${chunk.toString()}`.slice(-1000);
    });
    child.once('error', (err: Error) => finish(err));
    child.once('close', (code: number | null) => {
      if (code === 0) {
        finish(undefined, Buffer.concat(chunks).toString('utf8'));
      } else {
        finish(new Error(stderrTail.trim() || `rclone lsjson exited with code ${code ?? 'unknown'}`));
      }
    });
  });

  return parseRcloneLsjsonOutput(stdout, baseUrl);
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function stableTrackId(sourcePath: string, sourceId: SourceId = 'rclone'): string {
  const key = sourceId === 'rclone' || sourceId === 'rcl_default' ? sourcePath : `${sourceId}::${sourcePath}`;
  return `rcl_${createHash('sha1').update(key).digest('hex').slice(0, 20)}`;
}

/** Extracts child directory and file hrefs from an `rclone serve http` HTML directory listing. */
export function parseDirectoryListing(html: string): string[] {
  const hrefs: string[] = [];
  const regex = /<a\s+[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const raw = decodeHtmlEntities((match[1] ?? match[2] ?? '').trim());
    if (!raw || raw === '.' || raw === '..' || raw === '../' || raw === './') continue;
    if (raw.startsWith('?') || raw.startsWith('#') || raw.startsWith('/')) continue;
    if (/^[a-z]+:\/\//i.test(raw)) continue;
    hrefs.push(raw);
  }
  return hrefs;
}

export async function crawlAudioFiles(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<CrawledAudioFile[]> {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const queue: string[] = [normalizedBase];
  const visitedDirs = new Set<string>();
  const files: CrawledAudioFile[] = [];

  while (queue.length > 0) {
    if (signal?.aborted) break;
    const dirUrl = queue.shift()!;
    if (visitedDirs.has(dirUrl)) continue;
    visitedDirs.add(dirUrl);

    const response = await fetchFn(dirUrl, { signal });
    if (!response.ok) {
      throw new Error(`Failed listing ${dirUrl}: HTTP ${response.status}`);
    }
    const html = await response.text();
    const hrefs = parseDirectoryListing(html);

    for (const href of hrefs) {
      const resolved = new URL(href, dirUrl);
      if (!resolved.href.startsWith(normalizedBase)) continue;
      if (href.endsWith('/')) {
        if (!visitedDirs.has(resolved.href)) queue.push(resolved.href);
        continue;
      }

      const encodedPath = resolved.href.slice(normalizedBase.length);
      let relativePath = encodedPath;
      try {
        relativePath = encodedPath
          .split('/')
          .map((seg) => decodeURIComponent(seg))
          .join('/');
      } catch {
        // Keep raw if malformed percent encoding.
      }
      const ext = extname(relativePath).toLowerCase();
      if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) continue;

      files.push({
        relativePath,
        encodedPath,
        streamUrl: resolved.href,
      });
    }
  }

  return files;
}

function parseTotalSizeFromHeaders(headers: Headers): number | undefined {
  const contentRange = headers.get('content-range');
  if (contentRange) {
    const match = /\/(\d+)\s*$/i.exec(contentRange);
    if (match) {
      const total = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  const contentLength = headers.get('content-length');
  if (contentLength) {
    const len = Number.parseInt(contentLength, 10);
    if (Number.isFinite(len) && len > 0) return len;
  }
  return undefined;
}

async function fetchRangeChunk(
  url: string,
  endByte: number,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; totalSize?: number; lastModified: number }> {
  const response = await fetchFn(url, {
    headers: { Range: `bytes=0-${endByte}` },
    signal,
  });
  if (!response.ok && response.status !== 206) {
    throw new Error(`HTTP ${response.status} fetching header for ${url}`);
  }
  const totalSize = parseTotalSizeFromHeaders(response.headers);
  const lastModHeader = response.headers.get('last-modified');
  const parsedDate = lastModHeader ? Date.parse(lastModHeader) : NaN;
  const lastModified = Number.isFinite(parsedDate) ? parsedDate : Date.now();
  const buf = new Uint8Array(await response.arrayBuffer());
  return { bytes: buf, totalSize, lastModified };
}

export async function parseAudioTrackWithRange(
  file: CrawledAudioFile,
  db: Pick<LibraryDatabase, 'saveArtwork'>,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
  remoteFolderHint?: string,
  refreshStreamBaseUrl?: () => Promise<string | null>,
  sourceId: SourceId = 'rclone',
  existingId?: string,
): Promise<SourceTrack> {
  const ext = extname(file.relativePath).toLowerCase();
  const mimeType = mimeForAudioExt(ext);
  const fallback = fallbackMetadataFromPath(file.relativePath, remoteFolderHint);

  let streamUrl = file.streamUrl;
  let chunk: { bytes: Uint8Array; totalSize?: number; lastModified: number };
  try {
    chunk = await fetchRangeChunk(streamUrl, INITIAL_RANGE_BYTES - 1, fetchFn, signal);
  } catch (err) {
    // If rclone serve http has a stale 72h dir cache for a newly listed file, restart once and retry.
    const msg = err instanceof Error ? err.message : String(err);
    if (refreshStreamBaseUrl && /\bHTTP (?:404|416)\b/.test(msg)) {
      const nextBase = await refreshStreamBaseUrl();
      if (nextBase) {
        streamUrl = `${nextBase.replace(/\/+$/, '')}/${file.encodedPath}`;
        chunk = await fetchRangeChunk(streamUrl, INITIAL_RANGE_BYTES - 1, fetchFn, signal);
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }
  let meta: IAudioMetadata | null = null;
  const { parseBuffer } = await import('music-metadata');

  const effectiveTotalSize = file.size ?? chunk.totalSize;

  try {
    meta = await parseBuffer(chunk.bytes, { mimeType, size: effectiveTotalSize }, { duration: true, skipCovers: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`BitChord rclone indexer: parseBuffer failed for ${file.relativePath}`, err);
    logWarn('rclone-indexer', `parseBuffer failed for ${file.relativePath}: ${msg}`);
    meta = null;
  }

  // If core tags, artwork, or duration are missing (e.g. large cover art before VORBIS_COMMENT), fetch up to 8 MB.
  const hasCoreTags = Boolean(
    meta?.common.album?.trim() && meta?.common.artist?.trim() && meta?.common.title?.trim(),
  );
  const needsMore =
    (!meta || !hasCoreTags || !meta.common.picture?.length || !meta.format.duration) &&
    (effectiveTotalSize === undefined || effectiveTotalSize > chunk.bytes.byteLength) &&
    chunk.bytes.byteLength < EXPANDED_RANGE_BYTES;

  if (needsMore) {
    try {
      const expanded = await fetchRangeChunk(streamUrl, EXPANDED_RANGE_BYTES - 1, fetchFn, signal);
      chunk = expanded;
      meta = await parseBuffer(
        chunk.bytes,
        { mimeType, size: file.size ?? chunk.totalSize },
        { duration: true, skipCovers: false },
      );
    } catch (err) {
      console.warn(`BitChord rclone indexer: expanded parseBuffer failed for ${file.relativePath}`, err);
      // Keep whatever partial metadata we already got.
    }
  }

  const totalBytes = file.size ?? chunk.totalSize;
  const common = meta?.common;
  const format = meta?.format;
  const resolvedFormat = formatNameForExt(ext, format?.container, format?.codec);
  let duration = format?.duration && Number.isFinite(format.duration) ? format.duration : 0;
  if (
    duration === 0 &&
    (resolvedFormat === 'WAV' || resolvedFormat === 'AIFF') &&
    totalBytes &&
    totalBytes > 44 &&
    format?.sampleRate &&
    format?.bitsPerSample &&
    format?.numberOfChannels
  ) {
    const bytesPerSec = format.sampleRate * format.numberOfChannels * (format.bitsPerSample / 8);
    if (bytesPerSec > 0) {
      duration = (totalBytes - 44) / bytesPerSec;
    }
  }
  const bitrate =
    totalBytes && duration > 0
      ? Math.round((totalBytes * 8) / duration / 1000)
      : format?.bitrate && Number.isFinite(format.bitrate)
        ? Math.round(format.bitrate / 1000)
        : null;

  let artworkPath: string | null = null;
  const pic = common?.picture?.[0];
  if (pic?.data && pic.data.byteLength > 0) {
    artworkPath = db.saveArtwork(pic.data, pic.format || 'image/jpeg');
  }

  const artist = common?.artist?.trim() || common?.artists?.[0]?.trim() || fallback.artist;
  const albumArtist = common?.albumArtist?.trim() || common?.albumArtists?.[0]?.trim() || artist;
  const taggedAlbum = common?.album?.trim();
  if (!taggedAlbum && meta) {
    const msg = `empty album tag for ${file.relativePath} (${resolvedFormat}), falling back to "${fallback.album}"`;
    console.info(`BitChord rclone indexer: ${msg}`);
    logInfo('rclone-indexer', msg);
  } else if (!meta) {
    logWarn('rclone-indexer', `no parsed metadata for ${file.relativePath} (${resolvedFormat}), using fallback`);
  }

  return {
    id: existingId || stableTrackId(file.relativePath, sourceId),
    title: common?.title?.trim() || fallback.title,
    artist,
    album: taggedAlbum || fallback.album,
    albumArtist,
    trackNumber: common?.trackNumber ?? fallback.trackNumber,
    discNumber: common?.discNumber ?? null,
    year: common?.year ?? fallback.year,
    duration,
    format: resolvedFormat,
    bitrate,
    sampleRate: format?.sampleRate ?? null,
    bitDepth: format?.bitsPerSample ?? null,
    artworkPath,
    streamUrl,
    source: sourceId,
    sourcePath: file.relativePath,
    size: totalBytes ?? null,
    modifiedAt: file.modifiedAt ?? chunk.lastModified,
  };
}

export interface IndexerOptions {
  sourceId?: SourceId;
  baseUrl: string;
  db: Pick<LibraryDatabase, 'saveArtwork'> & Partial<Pick<LibraryDatabase, 'getSourceTracks'>>;
  rcloneConfig?: Pick<RcloneConfig, 'rclonePath' | 'configPath' | 'remote'>;
  force?: boolean;
  fetchFn?: typeof fetch;
  listFilesViaLsjson?: (
    baseUrl: string,
    config: Pick<RcloneConfig, 'rclonePath' | 'configPath' | 'remote'>,
    signal?: AbortSignal,
  ) => Promise<CrawledAudioFile[]>;
  refreshServer?: () => Promise<string | null>;
  onProgress?: (progress: ScanProgress) => void;
  signal?: AbortSignal;
  remoteFolderHint?: string;
}

export async function crawlAndIndexRclone({
  sourceId = 'rclone',
  baseUrl,
  db,
  rcloneConfig,
  force = false,
  fetchFn = fetch,
  listFilesViaLsjson = listAudioFilesViaLsjson,
  refreshServer,
  onProgress,
  signal,
  remoteFolderHint,
}: IndexerOptions): Promise<SourceScanResult> {
  const started = Date.now();
  onProgress?.({
    source: sourceId,
    phase: 'listing',
    scanned: 0,
    total: 0,
  });

  let files: CrawledAudioFile[];
  if (rcloneConfig?.remote.trim()) {
    try {
      files = await listFilesViaLsjson(baseUrl, rcloneConfig, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn('BitChord rclone indexer: lsjson failed, falling back to HTTP directory crawl:', err);
      files = await crawlAudioFiles(baseUrl, fetchFn, signal);
    }
  } else {
    files = await crawlAudioFiles(baseUrl, fetchFn, signal);
  }

  const existingTracks = db.getSourceTracks?.(sourceId) ?? [];
  const existingByPath = new Map(existingTracks.map((t) => [t.sourcePath, t]));
  const remotePathSet = new Set(files.map((f) => f.relativePath));
  const removeIds = existingTracks.filter((t) => !remotePathSet.has(t.sourcePath)).map((t) => t.id);

  const skippedTracks: SourceTrack[] = [];
  const toIndex: Array<{ file: CrawledAudioFile; existingId?: string }> = [];

  for (const file of files) {
    const existing = existingByPath.get(file.relativePath);
    const modMatches =
      existing !== undefined && file.modifiedAt !== undefined && existing.modifiedAt === file.modifiedAt;
    const sizeMatches =
      existing !== undefined && (existing.size == null || file.size === undefined || existing.size === file.size);
    if (!force && existing && modMatches && sizeMatches) {
      skippedTracks.push(existing);
    } else {
      toIndex.push({ file, existingId: existing?.id });
    }
  }

  const total = toIndex.length;
  const upserts: SourceTrack[] = [];
  const errors: string[] = [];
  let cursor = 0;
  let scanned = 0;

  let refreshPromise: Promise<string | null> | null = null;
  const refreshOnce = refreshServer
    ? () => {
        if (!refreshPromise) {
          refreshPromise = refreshServer();
        }
        return refreshPromise;
      }
    : undefined;

  const workers = Array.from({ length: Math.min(INDEX_CONCURRENCY, Math.max(1, total)) }, async () => {
    while (cursor < toIndex.length) {
      if (signal?.aborted) return;
      const idx = cursor++;
      const { file, existingId } = toIndex[idx]!;
      onProgress?.({
        source: sourceId,
        phase: 'indexing',
        scanned,
        total,
        currentPath: file.relativePath,
      });
      try {
        const track = await parseAudioTrackWithRange(
          file,
          db,
          fetchFn,
          signal,
          remoteFolderHint,
          refreshOnce,
          sourceId,
          existingId,
        );
        upserts.push(track);
      } catch (error) {
        errors.push(`${file.relativePath}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        scanned += 1;
        onProgress?.({
          source: sourceId,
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
    source: sourceId,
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
      source: sourceId,
      indexedCount: upserts.length,
      skippedCount: skippedTracks.length,
      removedCount: removeIds.length,
      errors,
      durationMs: Date.now() - started,
    },
  };
}
