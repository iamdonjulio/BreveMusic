import type { SourceProvider } from './provider';
import type { SourceHealth, SourceTrack } from './types';

/**
 * Phase 2 placeholder for Jellyfin media server integration.
 * Implements `SourceProvider` cleanly without touching any UI or playback code.
 */
export class JellyfinSourceStub implements SourceProvider {
  readonly id = 'jellyfin' as const;
  readonly name = 'Jellyfin';

  async scan() {
    return {
      tracks: [],
      result: {
        source: 'jellyfin' as const,
        indexedCount: 0,
        removedCount: 0,
        errors: ['Jellyfin provider is not configured yet (Phase 2).'],
        durationMs: 0,
      },
    };
  }

  getStreamUrl(track: SourceTrack): string {
    return track.streamUrl;
  }

  getArtwork(track: SourceTrack): string | null {
    return track.artworkPath;
  }

  async healthCheck(): Promise<SourceHealth> {
    return { ok: false, message: 'Jellyfin provider not implemented yet (Phase 2).' };
  }
}

export const jellyfinSourceStub = new JellyfinSourceStub();
