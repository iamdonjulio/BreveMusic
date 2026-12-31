import { spawn } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { EditableTrackTags, WritebackQueueSummary } from '@bitchord/shared/sources';
import { parseFile } from 'music-metadata';
import type { LibraryDatabase } from '../library/db';
import { logError, logInfo, logWarn } from '../logging/logger';
import { detectDefaultRclonePath, getRcloneSource, resolveEffectiveRcloneConfig } from '../rclone/config';
import { runRcloneCopyto, writeTagsToFile } from './writer';

export interface RemoteFileStat {
  size: number;
  modTimeMs: number | null;
}

export interface WritebackManagerDeps {
  spawnFn?: typeof spawn;
  tempRoot?: string;
  backoffMs?: number[];
  maxAttempts?: number;
  maxConcurrent?: number;
  copytoFn?: (
    binary: string,
    configPath: string,
    src: string,
    dst: string,
    spawnFn: typeof spawn,
  ) => Promise<void>;
  statRemoteFn?: (
    binary: string,
    configPath: string,
    remoteFile: string,
    spawnFn: typeof spawn,
  ) => Promise<RemoteFileStat | null>;
  writeTagsFn?: (filePath: string, edits: EditableTrackTags) => Promise<void>;
  verifyFileFn?: (filePath: string) => Promise<void>;
}

const DEFAULT_BACKOFF_MS = [10_000, 60_000, 300_000];
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_MAX_CONCURRENT = 2;

export function isTransientWritebackError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('403') ||
    msg.includes('rate limit') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('network') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('500') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504')
  );
}

async function defaultStatRemote(
  binary: string,
  configPath: string,
  remoteFile: string,
  spawnFn: typeof spawn,
): Promise<RemoteFileStat | null> {
  const args = ['lsjson', remoteFile];
  if (configPath.trim()) args.push('--config', configPath.trim());
  return new Promise((resolve) => {
    const child = spawnFn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.once('error', () => resolve(null));
    child.once('exit', (code) => {
      if (code !== 0 || !stdout.trim()) {
        resolve(null);
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as Array<{ Size?: number; ModTime?: string }>;
        const entry = Array.isArray(parsed) ? parsed[0] : undefined;
        if (!entry) {
          resolve(null);
          return;
        }
        const modMs = entry.ModTime ? Date.parse(entry.ModTime) : NaN;
        resolve({
          size: typeof entry.Size === 'number' ? entry.Size : 0,
          modTimeMs: Number.isFinite(modMs) ? modMs : null,
        });
      } catch {
        resolve(null);
      }
    });
  });
}

async function defaultVerifyFile(filePath: string): Promise<void> {
  await parseFile(filePath, { duration: true, skipCovers: true });
}

export class WritebackManager {
  private readonly db: LibraryDatabase;
  private readonly deps: Required<WritebackManagerDeps>;
  private activeCount = 0;
  private stopped = false;
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<(summary: WritebackQueueSummary) => void>();

  constructor(db: LibraryDatabase, deps: WritebackManagerDeps = {}) {
    this.db = db;
    this.deps = {
      spawnFn: deps.spawnFn ?? spawn,
      tempRoot: deps.tempRoot ?? join(tmpdir(), 'breve-writeback'),
      backoffMs: deps.backoffMs ?? DEFAULT_BACKOFF_MS,
      maxAttempts: deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      maxConcurrent: deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
      copytoFn: deps.copytoFn ?? runRcloneCopyto,
      statRemoteFn: deps.statRemoteFn ?? defaultStatRemote,
      writeTagsFn: deps.writeTagsFn ?? writeTagsToFile,
      verifyFileFn: deps.verifyFileFn ?? defaultVerifyFile,
    };
  }

  onChange(listener: (summary: WritebackQueueSummary) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const summary = this.db.getWritebackSummary();
    for (const fn of this.listeners) {
      try {
        fn(summary);
      } catch {
        // Ignore listener errors
      }
    }
  }

  getSummary(): WritebackQueueSummary {
    return this.db.getWritebackSummary();
  }

  start(): void {
    this.stopped = false;
    const reset = this.db.resetInterruptedWritebacks();
    if (reset > 0) {
      logInfo('WritebackQueue', `Resumed ${reset} interrupted writeback job(s) on startup`);
    }
    this.emit();
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.retryTimers) {
      clearTimeout(t);
    }
    this.retryTimers.clear();
  }

  retryFailed(): number {
    const count = this.db.retryFailedWritebacks();
    if (count > 0) {
      this.emit();
      this.kick();
    }
    return count;
  }

  kick(): void {
    if (this.stopped) return;
    while (this.activeCount < this.deps.maxConcurrent) {
      const claimed = this.db.claimNextPendingWriteback();
      if (!claimed) break;
      this.activeCount += 1;
      this.emit();
      void this.processJob(claimed.job.id, claimed.job.trackId, claimed.job.remotePath, claimed.job.attempts, claimed.edits)
        .finally(() => {
          this.activeCount = Math.max(0, this.activeCount - 1);
          this.emit();
          if (!this.stopped) this.kick();
        });
    }
  }

  async processOneForTest(): Promise<boolean> {
    const claimed = this.db.claimNextPendingWriteback();
    if (!claimed) return false;
    await this.processJob(claimed.job.id, claimed.job.trackId, claimed.job.remotePath, claimed.job.attempts, claimed.edits);
    this.emit();
    return true;
  }

  private async processJob(
    jobId: string,
    trackId: string,
    remotePath: string,
    attempts: number,
    edits: EditableTrackTags,
  ): Promise<void> {
    const track = this.db.getTrackById(trackId);
    if (!track) {
      this.db.updateWritebackJob(jobId, { status: 'failed', lastError: 'Track no longer exists in library' });
      return;
    }

    const srcConfig = getRcloneSource(this.db, track.source);
    if (!srcConfig) {
      this.db.updateWritebackJob(jobId, { status: 'failed', lastError: `rclone source ${track.source} not found` });
      this.db.setTagSyncStatus(trackId, 'failed');
      return;
    }

    const effective = resolveEffectiveRcloneConfig(this.db, srcConfig);
    const binary =
      effective.rclonePath || detectDefaultRclonePath() || (process.platform === 'win32' ? 'rclone.exe' : 'rclone');
    const remoteFile = `${effective.remote.replace(/\/+$/, '')}/${remotePath.replace(/^\/+/, '')}`;
    const ext = extname(remotePath) || '.flac';

    await mkdir(this.deps.tempRoot, { recursive: true });
    const tempFile = join(this.deps.tempRoot, `${jobId}${ext}`);

    try {
      const forceOverwrite = Boolean((edits as EditableTrackTags & { __forceOverwrite?: boolean }).__forceOverwrite);
      // 1. Conflict check against remote mod_time / size (skipped when user explicitly chose Keep Mine)
      if (!forceOverwrite) {
        const remoteStat = await this.deps.statRemoteFn(binary, effective.configPath, remoteFile, this.deps.spawnFn);
        if (remoteStat) {
          const sizeMismatch = track.remoteSize != null && remoteStat.size > 0 && remoteStat.size !== track.remoteSize;
          const modMismatch =
            track.remoteModTime != null &&
            remoteStat.modTimeMs != null &&
            Math.abs(remoteStat.modTimeMs - track.remoteModTime) > 2000;
          if (sizeMismatch || modMismatch) {
            const localTime = track.remoteModTime ? new Date(track.remoteModTime).toLocaleString() : 'unknown';
            const remoteTime = remoteStat.modTimeMs ? new Date(remoteStat.modTimeMs).toLocaleString() : 'unknown';
            const conflictMsg = `Local (${track.remoteSize ?? '?'} B, ${localTime}) vs Remote (${remoteStat.size} B, ${remoteTime})`;
            this.db.updateWritebackJob(jobId, { status: 'conflict', lastError: conflictMsg });
            this.db.setTagSyncStatus(trackId, 'failed');
            logWarn('WritebackQueue', `Conflict detected for ${remotePath}: ${conflictMsg}`);
            return;
          }
        }
      }

      // 2. Download to local temp file
      await this.deps.copytoFn(binary, effective.configPath, remoteFile, tempFile, this.deps.spawnFn);
      const beforeInfo = await stat(tempFile);
      if (beforeInfo.size <= 0) {
        throw new Error('Downloaded temp file is empty');
      }

      // 3. Write tags locally
      await this.deps.writeTagsFn(tempFile, edits);

      // 4. Verify temp file integrity before upload
      const afterInfo = await stat(tempFile);
      if (afterInfo.size <= 0) {
        throw new Error('Tagged temp file is empty');
      }
      if (afterInfo.size < beforeInfo.size * 0.5) {
        throw new Error(`Tagged temp file shrank unexpectedly (${beforeInfo.size} -> ${afterInfo.size} bytes)`);
      }
      await this.deps.verifyFileFn(tempFile);

      // 5. Atomic upload back to remote
      await this.deps.copytoFn(binary, effective.configPath, tempFile, remoteFile, this.deps.spawnFn);

      // 6. Sync completed: update DB + local offline copy if present
      this.db.updateWritebackJob(jobId, { status: 'synced', lastError: null });
      this.db.setTagSyncStatus(trackId, 'synced', afterInfo.size, Math.round(afterInfo.mtimeMs));

      const localCopy = this.db.getCompletedDownloadPath(trackId);
      if (localCopy) {
        await this.deps.writeTagsFn(localCopy, edits).catch(() => {});
      }
      logInfo('WritebackQueue', `Synced tags to remote for ${remotePath}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const nextAttempts = attempts + 1;
      const canRetry = isTransientWritebackError(err) && nextAttempts < this.deps.maxAttempts;
      if (canRetry) {
        const delayIdx = Math.min(attempts, this.deps.backoffMs.length - 1);
        const delay = this.deps.backoffMs[delayIdx] ?? 10_000;
        this.db.updateWritebackJob(jobId, {
          status: 'pending',
          attempts: nextAttempts,
          lastError: `Retry ${nextAttempts}/${this.deps.maxAttempts}: ${msg}`,
        });
        logWarn('WritebackQueue', `Transient error for ${remotePath} (attempt ${nextAttempts}), retrying in ${delay}ms: ${msg}`);
        if (!this.stopped) {
          const timer = setTimeout(() => {
            this.retryTimers.delete(timer);
            this.kick();
          }, delay);
          this.retryTimers.add(timer);
        }
      } else {
        this.db.updateWritebackJob(jobId, {
          status: 'failed',
          attempts: nextAttempts,
          lastError: msg,
        });
        this.db.setTagSyncStatus(trackId, 'failed');
        logError('WritebackQueue', `Writeback failed for ${remotePath}: ${msg}`);
      }
    } finally {
      await rm(tempFile, { force: true }).catch(() => {});
    }
  }
}
