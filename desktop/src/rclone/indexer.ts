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
  resolveTrackDurationSeconds,
  SUPPORTED_AUDIO_EXTENSIONS,
  type FallbackTags,
} from '../library/metadata';
import { detectDefaultRclonePath, type RcloneConfig } from './config';

export { SUPPORTED_AUDIO_EXTENSIONS, fallbackMetadataFromPath, type FallbackTags };

const INITIAL_RANGE_BYTES = 256 * 1024; // 256 KB initial header read
const WAV_INITIAL_RANGE_BYTES = 64 * 1024; // 64 KB RIFF header read for WAV/AIFF
const WAV_TAIL_RANGE_BYTES = 128 * 1024; // 128 KB tail read for trailing ID3/LIST chunks
const EXPANDED_RANGE_BYTES = 2 * 1024 * 1024; // 2 MB fallback for large embedded art / tags
const INDEX_CONCURRENCY = 8;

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
  startByte = 0,
): Promise<{ bytes: Uint8Array; totalSize?: number; lastModified: number }> {
  const retryDelays = [400, 1000, 2500];
  let attempt = 0;
  while (true) {
    const response = await fetchFn(url, {
      headers: { Range: `bytes=${startByte}-${endByte}` },
      signal,
    });
    if ((response.status === 429 || response.status === 503) && attempt < retryDelays.length) {
      const waitMs = retryDelays[attempt++]!;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const timer = setTimeout(resolve, waitMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
      continue;
    }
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
}

function parseRiffListInfo(bytes: Uint8Array): Partial<{
  title: string;
  artist: string;
  album: string;
  year: number;
  trackNumber: number;
  genre: string;
  copyright: string;
}> {
  const out: Partial<{
    title: string;
    artist: string;
    album: string;
    year: number;
    trackNumber: number;
    genre: string;
    copyright: string;
  }> = {};
  const decoder = new TextDecoder('utf-8', { fatal: false });
  // Locate 'LIST' ... 'INFO'
  for (let i = 0; i + 12 <= bytes.length; i++) {
    if (
      bytes[i] === 0x4c &&
      bytes[i + 1] === 0x49 &&
      bytes[i + 2] === 0x53 &&
      bytes[i + 3] === 0x54 &&
      bytes[i + 8] === 0x49 &&
      bytes[i + 9] === 0x4e &&
      bytes[i + 10] === 0x46 &&
      bytes[i + 11] === 0x4f
    ) {
      const listSize =
        bytes[i + 4]! | (bytes[i + 5]! << 8) | (bytes[i + 6]! << 16) | (bytes[i + 7]! << 24);
      const listEnd = Math.min(bytes.length, i + 8 + Math.max(4, listSize));
      let pos = i + 12;
      while (pos + 8 <= listEnd) {
        const tag = String.fromCharCode(bytes[pos]!, bytes[pos + 1]!, bytes[pos + 2]!, bytes[pos + 3]!);
        const subSize =
          bytes[pos + 4]! | (bytes[pos + 5]! << 8) | (bytes[pos + 6]! << 16) | (bytes[pos + 7]! << 24);
        const valStart = pos + 8;
        const valEnd = Math.min(listEnd, valStart + Math.max(0, subSize));
        const val = decoder.decode(bytes.subarray(valStart, valEnd)).replace(/\0+$/, '').trim();
        if (val) {
          if (tag === 'INAM' && !out.title) out.title = val;
          else if (tag === 'IART' && !out.artist) out.artist = val;
          else if (tag === 'IPRD' && !out.album) out.album = val;
          else if (tag === 'IGNR' && !out.genre) out.genre = val;
          else if (tag === 'ICOP' && !out.copyright) out.copyright = val;
          else if (tag === 'ICRD' && !out.year) {
            const y = Number.parseInt(val.slice(0, 4), 10);
            if (Number.isFinite(y) && y >= 1900 && y <= 2100) out.year = y;
          } else if (tag === 'ITRK' && !out.trackNumber) {
            const tr = Number.parseInt(val, 10);
            if (Number.isFinite(tr) && tr > 0) out.trackNumber = tr;
          }
        }
        pos = valStart + subSize + (subSize % 2);
      }
    }
  }
  return out;
}

async function parseWavTailMetadata(
  tailBytes: Uint8Array,
  parseBufferFn: typeof import('music-metadata').parseBuffer,
  skipCovers: boolean,
): Promise<{
  id3Meta: IAudioMetadata | null;
  listInfo: ReturnType<typeof parseRiffListInfo>;
}> {
  let id3Meta: IAudioMetadata | null = null;
  // Scan for an embedded ID3v2 header ('ID3' + version 2..4 + flags)
  for (let i = 0; i + 10 <= tailBytes.length; i++) {
    if (
      tailBytes[i] === 0x49 &&
      tailBytes[i + 1] === 0x44 &&
      tailBytes[i + 2] === 0x33 &&
      tailBytes[i + 3]! >= 2 &&
      tailBytes[i + 3]! <= 4
    ) {
      try {
        id3Meta = await parseBufferFn(
          tailBytes.subarray(i),
          { mimeType: 'audio/mpeg' },
          { duration: false, skipCovers },
        );
        if (id3Meta?.common.title || id3Meta?.common.album || id3Meta?.common.artist) {
          break;
        }
      } catch {
        // Continue scanning
      }
    }
  }
  const listInfo = parseRiffListInfo(tailBytes);
  return { id3Meta, listInfo };
}

function parseIeee80Extended(buf: Uint8Array, offset: number): number {
  if (offset + 10 > buf.length) return 0;
  const view = new DataView(buf.buffer, buf.byteOffset + offset, 10);
  const exponRaw = view.getUint16(0, false);
  const sign = (exponRaw & 0x8000) !== 0 ? -1 : 1;
  const expon = exponRaw & 0x7fff;
  const hiMant = view.getUint32(2, false);
  const loMant = view.getUint32(6, false);
  if (expon === 0 && hiMant === 0 && loMant === 0) return 0;
  if (expon === 0x7fff) return 0;
  const f = hiMant * 2 ** (expon - 16383 - 31) + loMant * 2 ** (expon - 16383 - 63);
  return sign * f;
}

/**
 * Parses AIFF/AIFC `COMM` header directly from a partial Range buffer when
 * `music-metadata` throws `AiffContentError` on truncated `SSND` chunks.
 */
export function parseAiffHeaderFallback(
  bytes: Uint8Array,
): { sampleRate?: number; bitsPerSample?: number; numberOfChannels?: number; numberOfSamples?: number } | null {
  if (bytes.byteLength < 12) return null;
  const form = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  const kind = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
  if (form !== 'FORM' || (kind !== 'AIFF' && kind !== 'AIFC')) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const chunkSize = view.getUint32(offset + 4, false);
    const dataStart = offset + 8;
    if (chunkId === 'COMM' && dataStart + 18 <= bytes.byteLength) {
      const numberOfChannels = view.getInt16(dataStart, false);
      const numberOfSamples = view.getUint32(dataStart + 2, false);
      const bitsPerSample = view.getInt16(dataStart + 6, false);
      const sampleRate = Math.round(parseIeee80Extended(bytes, dataStart + 8));
      return {
        numberOfChannels: numberOfChannels > 0 ? numberOfChannels : undefined,
        numberOfSamples: numberOfSamples > 0 ? numberOfSamples : undefined,
        bitsPerSample: bitsPerSample > 0 ? bitsPerSample : undefined,
        sampleRate: sampleRate > 0 ? sampleRate : undefined,
      };
    }
    const padded = chunkSize + (chunkSize % 2);
    if (padded <= 0) break;
    offset = dataStart + padded;
  }
  return null;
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
  albumCoverCache?: Map<string, string>,
  scanStats?: { missingAlbumCount: number; aiffFallbackCount: number },
): Promise<SourceTrack> {
  const ext = extname(file.relativePath).toLowerCase();
  const mimeType = mimeForAudioExt(ext);
  const fallback = fallbackMetadataFromPath(file.relativePath, remoteFolderHint);

  const isWavLike = ext === '.wav' || ext === '.aif' || ext === '.aiff';
  const initialEndByte = (isWavLike ? WAV_INITIAL_RANGE_BYTES : INITIAL_RANGE_BYTES) - 1;

  let streamUrl = file.streamUrl;
  let chunk: { bytes: Uint8Array; totalSize?: number; lastModified: number };
  try {
    chunk = await fetchRangeChunk(streamUrl, initialEndByte, fetchFn, signal);
  } catch (err) {
    // If rclone serve http has a stale 72h dir cache for a newly listed file, restart once and retry.
    const msg = err instanceof Error ? err.message : String(err);
    if (refreshStreamBaseUrl && /\bHTTP (?:404|416)\b/.test(msg)) {
      const nextBase = await refreshStreamBaseUrl();
      if (nextBase) {
        streamUrl = `${nextBase.replace(/\/+$/, '')}/${file.encodedPath}`;
        chunk = await fetchRangeChunk(streamUrl, initialEndByte, fetchFn, signal);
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
  const folderKey = file.relativePath.includes('/')
    ? file.relativePath.slice(0, file.relativePath.lastIndexOf('/'))
    : '';
  const cachedFolderCover = folderKey ? albumCoverCache?.get(folderKey) : undefined;
  const skipCovers = Boolean(cachedFolderCover);

  try {
    meta = await parseBuffer(chunk.bytes, { mimeType, size: effectiveTotalSize }, { duration: true, skipCovers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isAiffTruncated = (ext === '.aif' || ext === '.aiff') && /SSND|AiffContentError|FORM/i.test(msg);
    if (isAiffTruncated) {
      if (scanStats) scanStats.aiffFallbackCount += 1;
      else logInfo('rclone-indexer', `AIFF partial range fallback for ${file.relativePath}: ${msg}`);
    } else {
      console.warn(`Breve rclone indexer: parseBuffer failed for ${file.relativePath}`, err);
      logWarn('rclone-indexer', `parseBuffer failed for ${file.relativePath}: ${msg}`);
    }
    meta = null;
  }

  // For WAV/AIFF files, node-taglib-sharp & TagLib write ID3/LIST INFO chunks at the END of the file.
  let tailInfo: ReturnType<typeof parseRiffListInfo> = {};
  if (
    isWavLike &&
    (!meta?.common.album?.trim() || !meta?.common.title?.trim()) &&
    effectiveTotalSize &&
    effectiveTotalSize > chunk.bytes.byteLength
  ) {
    try {
      const tailStart = Math.max(chunk.bytes.byteLength, effectiveTotalSize - WAV_TAIL_RANGE_BYTES);
      const tailChunk = await fetchRangeChunk(streamUrl, effectiveTotalSize - 1, fetchFn, signal, tailStart);
      const parsedTail = await parseWavTailMetadata(tailChunk.bytes, parseBuffer, skipCovers);
      tailInfo = parsedTail.listInfo;
      if (parsedTail.id3Meta) {
        meta = {
          ...(meta ?? parsedTail.id3Meta),
          common: {
            ...(meta?.common ?? parsedTail.id3Meta.common),
            title: meta?.common.title?.trim() || parsedTail.id3Meta.common.title,
            artist: meta?.common.artist?.trim() || parsedTail.id3Meta.common.artist,
            artists: meta?.common.artists?.length ? meta.common.artists : parsedTail.id3Meta.common.artists,
            album: meta?.common.album?.trim() || parsedTail.id3Meta.common.album,
            albumArtist: meta?.common.albumArtist?.trim() || parsedTail.id3Meta.common.albumArtist,
            albumArtists: meta?.common.albumArtists?.length
              ? meta.common.albumArtists
              : parsedTail.id3Meta.common.albumArtists,
            trackNumber: meta?.common.trackNumber ?? parsedTail.id3Meta.common.trackNumber,
            discNumber: meta?.common.discNumber ?? parsedTail.id3Meta.common.discNumber,
            year: meta?.common.year || parsedTail.id3Meta.common.year,
            genres: meta?.common.genres?.length ? meta.common.genres : parsedTail.id3Meta.common.genres,
            picture: meta?.common.picture?.length ? meta.common.picture : parsedTail.id3Meta.common.picture,
            isrcs: meta?.common.isrcs?.length ? meta.common.isrcs : parsedTail.id3Meta.common.isrcs,
          },
        };
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      // Ignore tail read failures; fall back cleanly.
    }
  }

  // Expand to 2 MB when non-WAV headers/duration OR embedded cover art were truncated in the first 256 KB.
  const needsMore =
    !isWavLike &&
    (!meta ||
      (!meta.common.title?.trim() && !meta.common.album?.trim()) ||
      !meta.format.duration ||
      (!skipCovers && !meta.common.picture?.length)) &&
    (effectiveTotalSize === undefined || effectiveTotalSize > chunk.bytes.byteLength) &&
    chunk.bytes.byteLength < EXPANDED_RANGE_BYTES;

  if (needsMore) {
    try {
      const expanded = await fetchRangeChunk(streamUrl, EXPANDED_RANGE_BYTES - 1, fetchFn, signal);
      chunk = expanded;
      meta = await parseBuffer(
        chunk.bytes,
        { mimeType, size: file.size ?? chunk.totalSize },
        { duration: true, skipCovers },
      );
    } catch (err) {
      console.warn(`Breve rclone indexer: expanded parseBuffer failed for ${file.relativePath}`, err);
      // Keep whatever partial metadata we already got.
    }
  }

  const totalBytes = file.size ?? chunk.totalSize;
  const common = meta?.common;
  const aiffHeader =
    !meta?.format?.duration && (ext === '.aif' || ext === '.aiff') ? parseAiffHeaderFallback(chunk.bytes) : null;
  const format = aiffHeader ? { ...meta?.format, ...aiffHeader } : meta?.format;
  const resolvedFormat = formatNameForExt(ext, format?.container, format?.codec);
  const duration = resolveTrackDurationSeconds(format, resolvedFormat, totalBytes, chunk.bytes.byteLength);
  const bitrate =
    totalBytes && duration > 0
      ? Math.round((totalBytes * 8) / duration / 1000)
      : format?.bitrate && Number.isFinite(format.bitrate)
        ? Math.round(format.bitrate / 1000)
        : null;

  let artworkPath: string | null = cachedFolderCover ?? null;
  if (!artworkPath) {
    const pic = common?.picture?.[0];
    if (pic?.data && pic.data.byteLength > 0) {
      artworkPath = db.saveArtwork(pic.data, pic.format || 'image/jpeg');
      if (folderKey && artworkPath) {
        albumCoverCache?.set(folderKey, artworkPath);
      }
    }
  }

  const artist =
    common?.artist?.trim() ||
    common?.artists?.filter(Boolean).join(', ').trim() ||
    tailInfo.artist ||
    fallback.artist;
  const albumArtist =
    common?.albumArtist?.trim() ||
    common?.albumArtists?.filter(Boolean).join(', ').trim() ||
    artist;
  const isrc = common?.isrcs?.find((s) => Boolean(s?.trim()))?.trim() || null;
  const taggedAlbum = common?.album?.trim() || tailInfo.album;
  if (!taggedAlbum && meta) {
    if (scanStats) {
      scanStats.missingAlbumCount += 1;
    } else {
      const msg = `no embedded album tag in ${isWavLike ? 'header/tail' : 'header'} for ${file.relativePath} (${resolvedFormat}), falling back to "${fallback.album}"`;
      console.info(`Breve rclone indexer: ${msg}`);
      logInfo('rclone-indexer', msg);
    }
  } else if (!meta && !aiffHeader) {
    logWarn('rclone-indexer', `no parsed metadata for ${file.relativePath} (${resolvedFormat}), using fallback`);
  }

  return {
    id: existingId || stableTrackId(file.relativePath, sourceId),
    title: common?.title?.trim() || tailInfo.title || fallback.title,
    artist,
    album: taggedAlbum || fallback.album,
    albumArtist,
    trackNumber: common?.trackNumber ?? tailInfo.trackNumber ?? fallback.trackNumber,
    discNumber: common?.discNumber ?? null,
    year: common?.year ?? tailInfo.year ?? fallback.year,
    isrc,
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
    remoteSize: totalBytes ?? null,
    remoteModTime: file.modifiedAt ?? null,
    genre: common?.genres?.filter(Boolean).join(', ').trim() || tailInfo.genre || null,
    copyright: common?.copyright?.trim() || tailInfo.copyright || null,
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
      console.warn('Breve rclone indexer: lsjson failed, falling back to HTTP directory crawl:', err);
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
    const isLockedValid =
      existing !== undefined && (existing.metadataLocked || existing.tagSyncStatus === 'pending') && existing.duration > 0;
    if ((!force && existing && modMatches && sizeMatches) || (isLockedValid && modMatches && sizeMatches)) {
      skippedTracks.push(existing);
    } else {
      toIndex.push({ file, existingId: existing?.id });
    }
  }

  const total = toIndex.length;
  const upserts: SourceTrack[] = [];
  const errors: string[] = [];
  const albumCoverCache = new Map<string, string>();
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

  const scanStats = { missingAlbumCount: 0, aiffFallbackCount: 0 };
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
          albumCoverCache,
          scanStats,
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

  if (scanStats.missingAlbumCount > 0) {
    const summary = `${scanStats.missingAlbumCount} track(s) had no embedded album tag and fell back to folder/filename metadata.`;
    console.info(`Breve rclone indexer: ${summary}`);
    logInfo('rclone-indexer', summary);
  }
  if (scanStats.aiffFallbackCount > 0) {
    logInfo(
      'rclone-indexer',
      `${scanStats.aiffFallbackCount} AIFF track(s) used COMM header fallback after partial-range SSND parse error.`,
    );
  }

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
