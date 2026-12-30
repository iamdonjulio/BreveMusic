import { app, shell } from 'electron';
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import {
  isRcloneSourceId,
  type DownloadListItem,
  type DownloadRecord,
  type SourceTrack,
} from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { logError, logInfo, logWarn } from '../logging/logger';
import { getRcloneSource, resolveEffectiveRcloneConfig } from '../rclone/config';
import { detectDefaultRclonePath } from '../rclone/config';

export const DOWNLOADS_DIR_SETTING_KEY = 'downloads.dir';
export const MAX_CONCURRENT_DOWNLOADS = 2;

export function getDefaultDownloadsDir(): string {
  const candidates: string[] = [];
  try {
    candidates.push(join(app.getPath('music'), 'Breve Music'));
  } catch {
    // Ignore when Electron app isn't initialized (e.g. unit tests).
  }
  try {
    candidates.push(join(app.getPath('downloads'), 'Breve Music'));
  } catch {
    // Ignore.
  }
  try {
    candidates.push(join(app.getPath('userData'), 'downloads'));
  } catch {
    // Ignore.
  }
  candidates.push(join(process.cwd(), 'Breve Music Downloads'));

  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true });
      return dir;
    } catch (err) {
      logWarn('downloads', `Cannot use downloads dir "${dir}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return candidates[candidates.length - 1]!;
}

/** Sanitizes a single folder or filename segment for Windows/macOS/Linux filesystems. */
export function sanitizePathSegment(raw: string, fallback = 'Unknown'): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 150);
  if (!cleaned || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

/** Builds `<downloadsDir>/<Album Artist>/<Album>/<Original Filename>` for a track. */
export function buildDownloadTargetPath(downloadsDir: string, track: SourceTrack): string {
  const albumArtist = sanitizePathSegment(track.albumArtist || track.artist || 'Unknown Artist', 'Unknown Artist');
  const album = sanitizePathSegment(track.album || 'Unknown Album', 'Unknown Album');
  const rawName = basename(track.sourcePath.replace(/\\/g, '/')) || `${track.title || track.id}.flac`;
  const ext = extname(rawName);
  const stem = ext ? rawName.slice(0, -ext.length) : rawName;
  const safeName = `${sanitizePathSegment(stem, sanitizePathSegment(track.title, track.id))}${ext}`;
  return join(downloadsDir, albumArtist, album, safeName);
}

export interface DownloadManagerOptions {
  fetchFn?: typeof fetch;
  spawnFn?: typeof spawn;
  defaultDir?: string;
  resolveStreamUrl?: (track: SourceTrack) => Promise<string | null> | string | null;
}

export class CloudDownloadManager {
  private readonly db: LibraryDatabase;
  private readonly fetchFn: typeof fetch;
  private readonly spawnFn: typeof spawn;
  private readonly defaultDir: string;
  private readonly resolveStreamUrl?: (track: SourceTrack) => Promise<string | null> | string | null;
  private readonly queue: string[] = [];
  private readonly active = new Map<string, AbortController>();
  private readonly listeners = new Set<(items: DownloadListItem[]) => void>();

  constructor(db: LibraryDatabase, options: DownloadManagerOptions = {}) {
    this.db = db;
    this.fetchFn = options.fetchFn ?? fetch;
    this.spawnFn = options.spawnFn ?? spawn;
    this.defaultDir = options.defaultDir ?? getDefaultDownloadsDir();
    this.resolveStreamUrl = options.resolveStreamUrl;
  }

  getDownloadsDir(): string {
    const saved = this.db.getSetting<string>(DOWNLOADS_DIR_SETTING_KEY);
    if (typeof saved === 'string' && saved.trim()) {
      try {
        mkdirSync(saved.trim(), { recursive: true });
        return saved.trim();
      } catch (err) {
        logWarn(
          'downloads',
          `Saved downloads dir "${saved.trim()}" is not writable (${err instanceof Error ? err.message : String(err)}), using default`,
        );
      }
    }
    return this.defaultDir;
  }

  setDownloadsDir(dir: string): string {
    const trimmed = dir.trim() || this.defaultDir;
    this.db.setSetting(DOWNLOADS_DIR_SETTING_KEY, trimmed);
    return trimmed;
  }

  async openDownloadsFolder(): Promise<boolean> {
    const dir = this.getDownloadsDir();
    await mkdir(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return !err;
  }

  onChange(listener: (items: DownloadListItem[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = this.listDownloads();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  listDownloads(): DownloadListItem[] {
    return this.db.listDownloads();
  }

  getDownload(trackId: string): DownloadRecord | null {
    return this.db.getDownload(trackId);
  }

  queueTrack(trackId: string): DownloadRecord | null {
    const track = this.db.getTrackById(trackId);
    if (!track) {
      logWarn('downloads', `queueTrack skipped: track ${trackId} not found in SQLite`);
      return null;
    }
    if (track.source === 'local') {
      logWarn('downloads', `queueTrack skipped: track ${trackId} is already a local folder file`);
      return null;
    }

    const existing = this.db.getDownload(trackId);
    if (existing && existing.status === 'completed' && existsSync(existing.localPath)) {
      return existing;
    }
    if (this.active.has(trackId) || this.queue.includes(trackId)) {
      return existing;
    }

    const targetPath = buildDownloadTargetPath(this.getDownloadsDir(), track);
    logInfo('downloads', `Queued ${track.sourcePath} -> ${targetPath}`);
    const record: DownloadRecord = {
      trackId,
      remoteSourceId: track.source,
      localPath: targetPath,
      status: 'queued',
      bytesDownloaded: 0,
      totalBytes: track.size ?? 0,
      error: null,
      downloadedAt: null,
    };
    this.db.upsertDownload(record);
    this.queue.push(trackId);
    this.emit();
    this.pump();
    return record;
  }

  queueAlbum(albumId: string): DownloadRecord[] {
    const detail = this.db.getAlbumDetail(albumId);
    if (!detail) return [];
    const queued: DownloadRecord[] = [];
    for (const track of detail.tracks) {
      if (track.source === 'local') continue;
      const rec = this.queueTrack(track.id);
      if (rec) queued.push(rec);
    }
    return queued;
  }

  async cancelDownload(trackId: string): Promise<boolean> {
    const qIdx = this.queue.indexOf(trackId);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
    }
    const ctrl = this.active.get(trackId);
    if (ctrl) {
      ctrl.abort();
      this.active.delete(trackId);
    }
    const existing = this.db.getDownload(trackId);
    if (existing && existing.status !== 'completed') {
      await unlink(`${existing.localPath}.part`).catch(() => {});
      this.db.deleteDownload(trackId);
      this.emit();
      this.pump();
      return true;
    }
    return false;
  }

  retryDownload(trackId: string): DownloadRecord | null {
    const existing = this.db.getDownload(trackId);
    if (existing && existing.status === 'failed') {
      this.db.deleteDownload(trackId);
    }
    return this.queueTrack(trackId);
  }

  async deleteLocalCopy(trackId: string): Promise<boolean> {
    await this.cancelDownload(trackId);
    const existing = this.db.getDownload(trackId);
    if (!existing) return false;
    await unlink(existing.localPath).catch(() => {});
    await unlink(`${existing.localPath}.part`).catch(() => {});
    const deleted = this.db.deleteDownload(trackId);
    this.emit();
    return deleted;
  }

  private pump(): void {
    while (this.active.size < MAX_CONCURRENT_DOWNLOADS && this.queue.length > 0) {
      const nextId = this.queue.shift()!;
      void this.runOne(nextId);
    }
  }

  private async runOne(trackId: string): Promise<void> {
    const track = this.db.getTrackById(trackId);
    const existing = this.db.getDownload(trackId);
    if (!track || !existing) {
      this.pump();
      return;
    }

    const ctrl = new AbortController();
    this.active.set(trackId, ctrl);
    const targetPath = existing.localPath;
    const partPath = `${targetPath}.part`;

    this.db.upsertDownload({
      ...existing,
      status: 'downloading',
      bytesDownloaded: 0,
      error: null,
    });
    this.emit();

    try {
      await mkdir(dirname(targetPath), { recursive: true });

      const downloadedBytes = await this.downloadToPart(track, partPath, existing.totalBytes, ctrl.signal, (bytes, total) => {
        const cur = this.db.getDownload(trackId);
        if (!cur || cur.status !== 'downloading') return;
        this.db.upsertDownload({
          ...cur,
          bytesDownloaded: bytes,
          totalBytes: total > 0 ? total : cur.totalBytes,
        });
        this.emit();
      });

      if (ctrl.signal.aborted) {
        await unlink(partPath).catch(() => {});
        return;
      }

      await rename(partPath, targetPath);
      const info = await stat(targetPath).catch(() => null);
      const finalBytes = info?.size ?? downloadedBytes;

      this.db.upsertDownload({
        trackId,
        remoteSourceId: track.source,
        localPath: targetPath,
        status: 'completed',
        bytesDownloaded: finalBytes,
        totalBytes: finalBytes,
        error: null,
        downloadedAt: Date.now(),
      });
      this.emit();
    } catch (err) {
      await unlink(partPath).catch(() => {});
      if (!ctrl.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        logError('downloads', `Failed downloading ${track.sourcePath}: ${msg}`);
        this.db.upsertDownload({
          ...existing,
          status: 'failed',
          error: msg,
        });
        this.emit();
      }
    } finally {
      this.active.delete(trackId);
      this.pump();
    }
  }

  private async downloadToPart(
    track: SourceTrack,
    partPath: string,
    knownTotal: number,
    signal: AbortSignal,
    onProgress: (bytes: number, total: number) => void,
  ): Promise<number> {
    const liveUrl = (await this.resolveStreamUrl?.(track)) ?? track.streamUrl;

    // Prefer HTTP stream from rclone serve http if it's an HTTP URL so progress is byte-accurate;
    // fall back to `rclone copyto` when streamUrl isn't HTTP or HTTP fails.
    if (/^https?:\/\//i.test(liveUrl)) {
      try {
        logInfo('downloads', `Downloading via HTTP: ${liveUrl} -> ${partPath}`);
        return await this.downloadViaHttp(liveUrl, partPath, knownTotal, signal, onProgress);
      } catch (httpErr) {
        const msg = httpErr instanceof Error ? httpErr.message : String(httpErr);
        logWarn('downloads', `HTTP download failed for ${track.sourcePath} (${msg}), trying rclone copyto`);
        if (signal.aborted || !isRcloneSourceId(track.source)) throw httpErr;
      }
    }

    if (isRcloneSourceId(track.source)) {
      return await this.downloadViaRcloneCopyto(track, partPath, knownTotal, signal, onProgress);
    }

    throw new Error(`No supported download transport for source ${track.source}`);
  }

  private async downloadViaHttp(
    url: string,
    partPath: string,
    knownTotal: number,
    signal: AbortSignal,
    onProgress: (bytes: number, total: number) => void,
  ): Promise<number> {
    const res = await this.fetchFn(url, { signal });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} downloading ${url}`);
    }
    const headerLen = Number.parseInt(res.headers.get('content-length') ?? '', 10);
    const total = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : knownTotal;

    const reader = res.body.getReader();
    const out = createWriteStream(partPath);
    let bytes = 0;
    let lastEmit = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          bytes += value.byteLength;
          await new Promise<void>((resolve, reject) => {
            out.write(value, (err) => (err ? reject(err) : resolve()));
          });
          const now = Date.now();
          if (now - lastEmit >= 200) {
            lastEmit = now;
            onProgress(bytes, total);
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      onProgress(bytes, total > 0 ? total : bytes);
      return bytes;
    } catch (err) {
      out.destroy();
      throw err;
    }
  }

  private async downloadViaRcloneCopyto(
    track: SourceTrack,
    partPath: string,
    knownTotal: number,
    signal: AbortSignal,
    onProgress: (bytes: number, total: number) => void,
  ): Promise<number> {
    const srcConfig = getRcloneSource(this.db, track.source);
    if (!srcConfig) throw new Error(`rclone source ${track.source} not found`);
    const effective = resolveEffectiveRcloneConfig(this.db, srcConfig);
    const remoteBase = effective.remote.replace(/\/+$/, '');
    const remoteFile = `${remoteBase}/${track.sourcePath.replace(/^\/+/, '')}`;
    const binary =
      effective.rclonePath || detectDefaultRclonePath() || (process.platform === 'win32' ? 'rclone.exe' : 'rclone');
    const args = ['copyto', remoteFile, partPath];
    if (effective.configPath) {
      args.push('--config', effective.configPath);
    }
    logInfo('downloads', `Running rclone copyto: ${binary} ${args.join(' ')}`);

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('Download cancelled'));
        return;
      }
      const child = this.spawnFn(binary, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      const onAbort = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
        reject(new Error('Download cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      child.stderr?.on('data', (d: Buffer | string) => {
        stderr = `${stderr}${d.toString()}`.slice(-1000);
      });
      child.once('error', (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      });
      child.once('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `rclone copyto exited with code ${code ?? 'unknown'}`));
      });
    });

    const info = await stat(partPath).catch(() => null);
    const bytes = info?.size ?? knownTotal;
    onProgress(bytes, bytes);
    return bytes;
  }
}
