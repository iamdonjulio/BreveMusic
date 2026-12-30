import type { SourceHealth, SourceProvider, SourceScanContext, SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { loadRcloneConfig } from './config';
import { crawlAndIndexRclone } from './indexer';
import type { RcloneProcessManager } from './process';

export class RcloneSourceProvider implements SourceProvider {
  readonly id = 'rclone' as const;
  readonly name = 'rclone HTTP';

  constructor(
    private readonly db: LibraryDatabase,
    private readonly processManager: RcloneProcessManager,
  ) {}

  async scan(context?: SourceScanContext) {
    const started = Date.now();
    let status = this.processManager.getStatus();
    if (status.state !== 'running' || !status.baseUrl) {
      const config = loadRcloneConfig(this.db);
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
      onProgress: context?.onProgress,
      signal: context?.signal,
    });
  }

  getStreamUrl(track: SourceTrack): string {
    const baseUrl = this.processManager.getStatus().baseUrl;
    if (!baseUrl) return track.streamUrl;
    const encodedPath = track.sourcePath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `${baseUrl}/${encodedPath}`;
  }

  getArtwork(track: SourceTrack): string | null {
    return track.artworkPath;
  }

  healthCheck(): Promise<SourceHealth> {
    return this.processManager.healthCheck();
  }
}
