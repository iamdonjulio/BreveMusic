import { existsSync } from 'node:fs';
import type { SourceHealth, SourceProvider, SourceScanContext, SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { loadLocalConfig } from './config';
import { localStreamUrl, scanLocalFolders } from './indexer';

export class LocalSourceProvider implements SourceProvider {
  readonly id = 'local' as const;
  readonly name = 'Local Folders';

  constructor(private readonly db: LibraryDatabase) {}

  async scan(context?: SourceScanContext) {
    const config = loadLocalConfig(this.db);
    return scanLocalFolders({
      folders: config.folders,
      db: this.db,
      force: context?.force,
      onProgress: context?.onProgress,
      signal: context?.signal,
    });
  }

  getStreamUrl(track: SourceTrack): string {
    return localStreamUrl(track.id);
  }

  getArtwork(track: SourceTrack): string | null {
    return track.artworkPath;
  }

  async healthCheck(): Promise<SourceHealth> {
    const config = loadLocalConfig(this.db);
    if (config.folders.length === 0) {
      return { ok: false, message: 'No local folders configured.' };
    }
    const missing = config.folders.filter((f) => !existsSync(f.path));
    if (missing.length === config.folders.length) {
      return { ok: false, message: 'Configured local folders are not accessible.' };
    }
    return { ok: true };
  }
}
