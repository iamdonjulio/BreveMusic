import type { SourceHealth, SourceProvider, SourceScanContext, SourceTrack } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';
import { gdriveLazyArtworkUrl } from './artwork';
import { getGdriveAuthStatus } from './auth';
import { scanGoogleDrive } from './indexer';
import { gdriveStreamUrl } from './protocol';

export class GdriveSourceProvider implements SourceProvider {
  readonly id = 'gdrive' as const;
  readonly name = 'Google Drive';

  constructor(private readonly db: LibraryDatabase) {}

  scan(context?: SourceScanContext) {
    return scanGoogleDrive({
      db: this.db,
      force: context?.force,
      onProgress: context?.onProgress,
      signal: context?.signal,
    });
  }

  getStreamUrl(track: SourceTrack): string {
    return gdriveStreamUrl(track.id);
  }

  getArtwork(track: SourceTrack): string | null {
    return track.artworkPath || gdriveLazyArtworkUrl(track.id);
  }

  async healthCheck(): Promise<SourceHealth> {
    const auth = await getGdriveAuthStatus(this.db);
    if (!auth.connected) {
      return { ok: false, message: 'Google Drive is not signed in' };
    }
    return { ok: true };
  }
}
