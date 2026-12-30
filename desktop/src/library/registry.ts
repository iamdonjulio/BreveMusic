import { jellyfinSourceStub, type ScanProgress, type ScanResult, type SourceHealth, type SourceId, type SourceProvider, type SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from './db';
import { RcloneProcessManager } from '../rclone/process';
import { RcloneSourceProvider } from '../rclone/provider';

export class SourceRegistry {
  private readonly providers = new Map<SourceId, SourceProvider>();
  private readonly activeScans = new Map<SourceId, Promise<ScanResult>>();

  constructor(
    private readonly db: LibraryDatabase,
    readonly rcloneManager = new RcloneProcessManager(),
  ) {
    this.register(new RcloneSourceProvider(db, rcloneManager));
    this.register(jellyfinSourceStub);
  }

  register(provider: SourceProvider): void {
    this.providers.set(provider.id, provider);
  }

  get(id: SourceId): SourceProvider | undefined {
    return this.providers.get(id);
  }

  list(): SourceProvider[] {
    return [...this.providers.values()];
  }

  resolveTrack(track: SourceTrack): SourceTrack {
    const provider = this.providers.get(track.source);
    if (!provider) return track;
    const resolvedUrl = provider.getStreamUrl(track);
    if (typeof resolvedUrl !== 'string' || resolvedUrl === track.streamUrl) return track;
    return { ...track, streamUrl: resolvedUrl };
  }

  async healthCheck(id: SourceId): Promise<SourceHealth> {
    const provider = this.providers.get(id);
    if (!provider) return { ok: false, message: `Unknown source: ${id}` };
    return provider.healthCheck();
  }

  async scanSource(
    id: SourceId,
    onProgress?: (progress: ScanProgress) => void,
    options?: { force?: boolean },
  ): Promise<ScanResult> {
    const inFlight = this.activeScans.get(id);
    if (inFlight) return inFlight;

    const promise = this.runScanSource(id, onProgress, options).finally(() => {
      if (this.activeScans.get(id) === promise) {
        this.activeScans.delete(id);
      }
    });
    this.activeScans.set(id, promise);
    return promise;
  }

  private async runScanSource(
    id: SourceId,
    onProgress?: (progress: ScanProgress) => void,
    options?: { force?: boolean },
  ): Promise<ScanResult> {
    const provider = this.providers.get(id);
    if (!provider) {
      return {
        source: id,
        indexedCount: 0,
        removedCount: 0,
        errors: [`No source provider registered for '${id}'.`],
        durationMs: 0,
      };
    }

    const started = Date.now();
    const { tracks, result, delta } = await provider.scan({ onProgress, force: options?.force });

    if (delta) {
      const hasChangesOrEmptySuccess =
        delta.upserts.length > 0 || delta.removeIds.length > 0 || tracks.length > 0 || result.errors.length === 0;
      if (!hasChangesOrEmptySuccess) return result;

      const { removedCount } = this.db.applyIncrementalSync(provider.id, delta.upserts, delta.removeIds);
      const existing = this.db.getSourceConfig(provider.id);
      this.db.saveSourceConfig({
        id: provider.id,
        name: provider.name,
        enabled: existing?.enabled ?? true,
        configJson: existing?.configJson ?? '{}',
        lastScannedAt: Date.now(),
      });
      return {
        ...result,
        removedCount,
        durationMs: Date.now() - started,
      };
    }

    if (tracks.length > 0 || result.errors.length === 0) {
      const { removedCount } = this.db.replaceSourceTracks(provider.id, tracks);
      const existing = this.db.getSourceConfig(provider.id);
      this.db.saveSourceConfig({
        id: provider.id,
        name: provider.name,
        enabled: existing?.enabled ?? true,
        configJson: existing?.configJson ?? '{}',
        lastScannedAt: Date.now(),
      });
      return {
        ...result,
        removedCount,
        durationMs: Date.now() - started,
      };
    }
    return result;
  }
}
