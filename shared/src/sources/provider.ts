import type { ScanProgress, ScanResult, SourceHealth, SourceId, SourceTrack } from './types';

export interface SourceScanContext {
  onProgress?: (progress: ScanProgress) => void;
  signal?: AbortSignal;
  /** When true, bypasses/flushes remote directory caches before scanning. */
  force?: boolean;
}

export interface SourceScanResult {
  tracks: SourceTrack[];
  result: ScanResult;
  /** Optional incremental delta; when set, registry upserts/deletes without rewriting unchanged rows. */
  delta?: {
    upserts: SourceTrack[];
    removeIds: string[];
  };
}

/**
 * Unified contract that every music backend (`rclone`, `jellyfin`, etc.) implements
 * so the library SQLite indexer and UI remain completely source-agnostic.
 */
export interface SourceProvider {
  readonly id: SourceId;
  readonly name: string;

  /** Crawls the source and returns normalized tracks ready for SQLite indexing. */
  scan(context?: SourceScanContext): Promise<SourceScanResult>;

  /** Resolves a playable HTTP/local stream URL for the given track. */
  getStreamUrl(track: SourceTrack): Promise<string> | string;

  /** Resolves or extracts artwork for the given track (local path, URL, or null). */
  getArtwork(track: SourceTrack): Promise<string | null> | string | null;

  /** Verifies whether the source backend is reachable and ready. */
  healthCheck(): Promise<SourceHealth>;
}
