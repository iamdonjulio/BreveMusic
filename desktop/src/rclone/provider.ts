import type { SourceHealth, SourceProvider, SourceScanContext, SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { loadRcloneConfig } from './config';
import { crawlAndIndexRclone, encodeRelativePath } from './indexer';
import type { RcloneProcessManager } from './process';

function extractRemoteFolderHint(remote: string): string | undefined {
  const afterColon = remote.includes(':') ? remote.slice(remote.indexOf(':') + 1) : remote;
  const parts = afterColon.split(/[/\\]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : undefined;
}

export class RcloneSourceProvider implements SourceProvider {
  readonly id = 'rclone' as const;
  readonly name = 'rclone HTTP';

  constructor(
    private readonly db: LibraryDatabase,
    private readonly processManager: RcloneProcessManager,
  ) {}

  async scan(context?: SourceScanContext) {
    const started = Date.now();
    const config = loadRcloneConfig(this.db);
    let status = this.processManager.getStatus();
    if (context?.force || status.state !== 'running' || !status.baseUrl) {
      status = await this.processManager.start(config);
    }

    if (status.state !== 'running' || !status.baseUrl) {
      const message = status.error || 'rclone HTTP server is not running.';
      context?.onProgress?.({
        source: 'rclone',
        phase: 'error',
        scanned: 0,
        total: 0,
        message,
      });
      return {
        tracks: [],
        result: {
          source: 'rclone' as const,
          indexedCount: 0,
          removedCount: 0,
          errors: [message],
          durationMs: Date.now() - started,
        },
      };
    }

    return crawlAndIndexRclone({
      baseUrl: status.baseUrl,
      db: this.db,
      rcloneConfig: config,
      force: context?.force,
      refreshServer: context?.force
        ? undefined
        : async () => {
            const restarted = await this.processManager.start(config);
            return restarted.state === 'running' ? restarted.baseUrl : null;
          },
      onProgress: context?.onProgress,
      signal: context?.signal,
      remoteFolderHint: extractRemoteFolderHint(config.remote),
    });
  }

  getStreamUrl(track: SourceTrack): string {
    const baseUrl = this.processManager.getStatus().baseUrl;
    if (!baseUrl) return track.streamUrl;
    return `${baseUrl}/${encodeRelativePath(track.sourcePath)}`;
  }

  getArtwork(track: SourceTrack): string | null {
    return track.artworkPath;
  }

  healthCheck(): Promise<SourceHealth> {
    return this.processManager.healthCheck();
  }
}
