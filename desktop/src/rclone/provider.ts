import type {
  SourceHealth,
  SourceId,
  SourceProvider,
  SourceScanContext,
  SourceTrack,
} from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { getRcloneSource, loadRcloneConfig, resolveEffectiveRcloneConfig } from './config';
import { crawlAndIndexRclone, encodeRelativePath } from './indexer';
import type { RcloneProcessPool } from './process';

function extractRemoteFolderHint(remote: string): string | undefined {
  const afterColon = remote.includes(':') ? remote.slice(remote.indexOf(':') + 1) : remote;
  const parts = afterColon.split(/[/\\]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : undefined;
}

export class RcloneSourceProvider implements SourceProvider {
  readonly id: SourceId;
  private sourceName: string;

  constructor(
    id: SourceId,
    name: string,
    private readonly db: LibraryDatabase,
    private readonly processPool: RcloneProcessPool,
  ) {
    this.id = id;
    this.sourceName = name;
  }

  get name(): string {
    return this.sourceName;
  }

  setName(nextName: string): void {
    this.sourceName = nextName;
  }

  async scan(context?: SourceScanContext) {
    const started = Date.now();
    const rawSource = getRcloneSource(this.db, this.id);
    const effective = rawSource ? resolveEffectiveRcloneConfig(this.db, rawSource) : loadRcloneConfig(this.db);

    let status = this.processPool.getStatus(this.id);
    if (context?.force || status.state !== 'running' || !status.baseUrl) {
      status = await this.processPool.start(this.id, effective);
    }

    if (status.state !== 'running' || !status.baseUrl) {
      const message = status.error || 'rclone HTTP server is not running.';
      context?.onProgress?.({
        source: this.id,
        phase: 'error',
        scanned: 0,
        total: 0,
        message,
      });
      return {
        tracks: [],
        result: {
          source: this.id,
          indexedCount: 0,
          removedCount: 0,
          errors: [message],
          durationMs: Date.now() - started,
        },
      };
    }

    return crawlAndIndexRclone({
      sourceId: this.id,
      baseUrl: status.baseUrl,
      db: this.db,
      rcloneConfig: effective,
      force: context?.force,
      refreshServer: context?.force
        ? undefined
        : async () => {
            const restarted = await this.processPool.start(this.id, effective);
            return restarted.state === 'running' ? restarted.baseUrl : null;
          },
      onProgress: context?.onProgress,
      signal: context?.signal,
      remoteFolderHint: extractRemoteFolderHint(effective.remote),
    });
  }

  getStreamUrl(track: SourceTrack): string {
    const baseUrl = this.processPool.getStatus(this.id).baseUrl;
    if (!baseUrl) return track.streamUrl;
    return `${baseUrl}/${encodeRelativePath(track.sourcePath)}`;
  }

  getArtwork(track: SourceTrack): string | null {
    return track.artworkPath;
  }

  healthCheck(): Promise<SourceHealth> {
    return this.processPool.healthCheck(this.id);
  }
}
