import {
  isRcloneSourceId,
  jellyfinSourceStub,
  type ScanProgress,
  type ScanResult,
  type SourceHealth,
  type SourceId,
  type SourceProvider,
  type SourceTrack,
} from '@bitchord/shared/sources';
import { GdriveSourceProvider } from '../gdrive/provider';
import { LocalSourceProvider } from '../local/provider';
import { listRcloneSources } from '../rclone/config';
import { RcloneProcessPool } from '../rclone/process';
import { RcloneSourceProvider } from '../rclone/provider';
import type { LibraryDatabase } from './db';

export class SourceRegistry {
  private readonly providers = new Map<SourceId, SourceProvider>();
  private readonly activeScans = new Map<SourceId, Promise<ScanResult>>();
  readonly localProvider: LocalSourceProvider;
  private readonly enableRclone: boolean;

  constructor(
    private readonly db: LibraryDatabase,
    readonly rclonePool = new RcloneProcessPool(),
    options: { enableRclone?: boolean } = {},
  ) {
    this.enableRclone = options.enableRclone ?? true;
    this.localProvider = new LocalSourceProvider(db);
    this.register(this.localProvider);
    this.register(new GdriveSourceProvider(db));
    this.register(jellyfinSourceStub);
    if (this.enableRclone) {
      this.syncRcloneProviders();
    }
  }

  register(provider: SourceProvider): void {
    this.providers.set(provider.id, provider);
  }

  unregister(id: SourceId): void {
    this.providers.delete(id);
  }

  syncRcloneProviders(): void {
    const configured = listRcloneSources(this.db);
    const activeIds = new Set<SourceId>(configured.map((s) => s.id));

    for (const existingId of [...this.providers.keys()]) {
      if (isRcloneSourceId(existingId) && !activeIds.has(existingId)) {
        this.providers.delete(existingId);
      }
    }

    for (const src of configured) {
      const existing = this.providers.get(src.id);
      if (existing instanceof RcloneSourceProvider) {
        existing.setName(src.name);
      } else {
        this.register(new RcloneSourceProvider(src.id, src.name, this.db, this.rclonePool));
      }
    }
  }

  get(id: SourceId): SourceProvider | undefined {
    return this.providers.get(id);
  }

  list(): SourceProvider[] {
    return [...this.providers.values()];
  }

  resolveTrack(track: SourceTrack): SourceTrack {
    let provider = this.providers.get(track.source);
    if (!provider && track.source === 'rclone') {
      provider =
        this.providers.get('rcl_default') ??
        [...this.providers.values()].find((p) => isRcloneSourceId(p.id));
    }
    if (!provider) return track;
    const resolvedUrl = provider.getStreamUrl(track);
    const rawArt = !track.artworkPath && track.source === 'gdrive' ? provider.getArtwork(track) : track.artworkPath;
    const resolvedArt = typeof rawArt === 'string' ? rawArt : track.artworkPath;
    if (
      (typeof resolvedUrl !== 'string' || resolvedUrl === track.streamUrl) &&
      resolvedArt === track.artworkPath
    ) {
      return track;
    }
    return {
      ...track,
      streamUrl: typeof resolvedUrl === 'string' ? resolvedUrl : track.streamUrl,
      artworkPath: resolvedArt ?? track.artworkPath,
    };
  }

  async healthCheck(id: SourceId): Promise<SourceHealth> {
    const provider = this.providers.get(id);
    if (!provider) return { ok: false, message: `Unknown source: ${id}` };
    return provider.healthCheck();
  }

  async scanSource(
    id: SourceId,
    onProgress?: (progress: ScanProgress) => void,
    options?: { force?: boolean; signal?: AbortSignal },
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
    options?: { force?: boolean; signal?: AbortSignal },
  ): Promise<ScanResult> {
    if (isRcloneSourceId(id)) {
      if (!this.enableRclone) {
        return {
          source: id,
          indexedCount: 0,
          removedCount: 0,
          errors: ['rclone source is disabled.'],
          durationMs: 0,
        };
      }
      this.syncRcloneProviders();
    }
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
    const { tracks, result, delta } = await provider.scan({
      onProgress,
      force: options?.force,
      signal: options?.signal,
    });

    if (delta) {
      const hasChangesOrEmptySuccess =
        delta.upserts.length > 0 || delta.removeIds.length > 0 || tracks.length > 0 || result.errors.length === 0;
      if (!hasChangesOrEmptySuccess) return result;

      const { removedCount } = this.db.applyIncrementalSync(provider.id, delta.upserts, delta.removeIds);
      const existing = this.db.getSourceConfig(provider.id);
      if (existing) {
        this.db.saveSourceConfig({
          ...existing,
          name: provider.name,
          lastScannedAt: Date.now(),
        });
      }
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
