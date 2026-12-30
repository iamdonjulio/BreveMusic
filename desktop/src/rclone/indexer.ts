import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import type { IAudioMetadata } from 'music-metadata';
import type { ScanProgress, SourceScanResult, SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { detectDefaultRclonePath, type RcloneConfig } from './config';

export const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  '.flac',
  '.wav',
  '.aif',
  '.aiff',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
]);

const INITIAL_RANGE_BYTES = 1024 * 1024; // 1 MB initial header read
const EXPANDED_RANGE_BYTES = 4 * 1024 * 1024; // 4 MB fallback if large embedded art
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

export interface FallbackTags {
  title: string;
  artist: string;
  album: string;
  trackNumber: number | null;
  year: number | null;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function mimeForExt(ext: string): string | undefined {
  switch (ext.toLowerCase()) {
    case '.flac':
      return 'audio/flac';
    case '.wav':
      return 'audio/wav';
    case '.aif':
    case '.aiff':
      return 'audio/aiff';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
    case '.aac':
      return 'audio/mp4';
    case '.ogg':
      return 'audio/ogg';
    default:
      return undefined;
  }
}

function formatNameForExt(ext: string, container?: string, codec?: string): string {
  const c = (codec || container || '').toUpperCase();
  if (c.includes('FLAC')) return 'FLAC';
  if (c.includes('ALAC')) return 'ALAC';
  if (c.includes('PCM') || ext.toLowerCase() === '.wav') return 'WAV';
  if (c.includes('AIFF') || ext.toLowerCase() === '.aif' || ext.toLowerCase() === '.aiff') return 'AIFF';
  if (c.includes('MP3') || c.includes('MPEG') || ext.toLowerCase() === '.mp3') return 'MP3';
  if (c.includes('AAC') || ext.toLowerCase() === '.m4a' || ext.toLowerCase() === '.aac') return 'AAC';
  if (c.includes('VORBIS') || c.includes('OPUS') || ext.toLowerCase() === '.ogg') return 'OGG';
  return ext.replace(/^\./, '').toUpperCase() || 'AUDIO';
}

export function stableTrackId(sourcePath: string): string {
  return `rcl_${createHash('sha1').update(sourcePath).digest('hex').slice(0, 20)}`;
}

/**
 * Fallback tag extractor for untagged `.wav`, `.aif`, or folder-organized tracks.
 * Handles layouts like `Artist/Album (2001)/01 - Title.flac`, `Album/01 Title.wav`,
 * or single-folder remotes (`remoteFolderHint` used as album when no parent folder exists).
 */
export function fallbackMetadataFromPath(relativePath: string, remoteFolderHint?: string): FallbackTags {
  const segments = relativePath.split('/').filter(Boolean);
  const rawFile = segments.pop() ?? relativePath;
  const ext = extname(rawFile);
  const base = ext ? rawFile.slice(0, -ext.length) : rawFile;

  let trackNumber: number | null = null;
  let title = base.trim();
  const trackMatch = /^(\d{1,3})\s*(?:[-._]|\s)\s*(.+)$/.exec(title);
  if (trackMatch) {
    const parsedNum = Number.parseInt(trackMatch[1]!, 10);
    if (Number.isFinite(parsedNum) && parsedNum > 0) trackNumber = parsedNum;
    title = trackMatch[2]!.trim();
  }

  let album = remoteFolderHint?.trim() || 'Unknown Album';
  let artist = 'Unknown Artist';
  let year: number | null = null;

  if (segments.length >= 2) {
    artist = segments[segments.length - 2]!.trim() || artist;
    album = segments[segments.length - 1]!.trim() || album;
  } else if (segments.length === 1) {
    album = segments[0]!.trim() || album;
  }

  const yearMatch = /\((\d{4})\)\s*$/.exec(album);
  if (yearMatch) {
    const y = Number.parseInt(yearMatch[1]!, 10);
    if (y >= 1900 && y <= 2100) {
      year = y;
      album = album.slice(0, yearMatch.index).trim() || album;
    }
  }

  return {
    title: title || base || 'Untitled',
    artist,
    album,
    trackNumber,
    year,
  };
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
): Promise<SourceTrack> {
  const ext = extname(file.relativePath).toLowerCase();
  const mimeType = mimeForExt(ext);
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
    console.warn(`BitChord rclone indexer: parseBuffer failed for ${file.relativePath}`, err);
    meta = null;
  }

  // If artwork or duration is missing and the file is larger than our initial chunk, fetch up to 4 MB.
  const needsMore =
    (!meta?.common.picture?.length || !meta?.format.duration) &&
    effectiveTotalSize !== undefined &&
    effectiveTotalSize > chunk.bytes.byteLength &&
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
    } catch {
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
  const albumArtist = common?.albumArtist?.trim() || artist;

  return {
    id: stableTrackId(file.relativePath),
    title: common?.title?.trim() || fallback.title,
    artist,
    album: common?.album?.trim() || fallback.album,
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
    source: 'rclone',
    sourcePath: file.relativePath,
    size: totalBytes ?? null,
    modifiedAt: file.modifiedAt ?? chunk.lastModified,
  };
}

export interface IndexerOptions {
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
    source: 'rclone',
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

  const existingTracks = db.getSourceTracks?.('rclone') ?? [];
  const existingByPath = new Map(existingTracks.map((t) => [t.sourcePath, t]));
  const remotePathSet = new Set(files.map((f) => f.relativePath));
  const removeIds = existingTracks.filter((t) => !remotePathSet.has(t.sourcePath)).map((t) => t.id);

  const skippedTracks: SourceTrack[] = [];
  const toIndex: CrawledAudioFile[] = [];

  for (const file of files) {
    const existing = existingByPath.get(file.relativePath);
    const modMatches =
      existing !== undefined && file.modifiedAt !== undefined && existing.modifiedAt === file.modifiedAt;
    const sizeMatches =
      existing !== undefined && (existing.size == null || file.size === undefined || existing.size === file.size);
    if (!force && existing && modMatches && sizeMatches) {
      skippedTracks.push(existing);
    } else {
      toIndex.push(file);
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
      const file = toIndex[idx]!;
      onProgress?.({
        source: 'rclone',
        phase: 'indexing',
        scanned,
        total,
        currentPath: file.relativePath,
      });
      try {
        const track = await parseAudioTrackWithRange(file, db, fetchFn, signal, remoteFolderHint, refreshOnce);
        upserts.push(track);
      } catch (error) {
        errors.push(`${file.relativePath}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        scanned += 1;
        onProgress?.({
          source: 'rclone',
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
    source: 'rclone',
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
      source: 'rclone',
      indexedCount: upserts.length,
      skippedCount: skippedTracks.length,
      removedCount: removeIds.length,
      errors,
      durationMs: Date.now() - started,
    },
  };
}
