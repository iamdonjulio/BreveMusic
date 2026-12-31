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

export type LibraryProviderKind = 'local' | 'rclone' | 'jellyfin' | 'webdav' | 'smb';

export interface LibraryEntryStat {
  size: number;
  modTimeMs: number | null;
  etag?: string | null;
}

export interface LibraryStreamHandle {
  url: string;
  headers?: Record<string, string>;
  abort?: () => void;
}

/**
 * Minimal, source-agnostic provider contract covering list/scan, stream URL/abort,
 * stat (mod_time/size), and optional temp-file writeback so Jellyfin, WebDAV/HTTPS,
 * SMB, rclone, and local folders can plug in cleanly.
 */
export interface LibraryProvider {
  readonly id: SourceId;
  readonly kind: LibraryProviderKind;
  readonly name: string;

  /** Lists or scans tracks for SQLite indexing (supports AbortSignal). */
  scan(context?: SourceScanContext): Promise<SourceScanResult>;

  /** Resolves a stream URL (and optional headers/abort hook) for playback. */
  resolveStream(track: SourceTrack, signal?: AbortSignal): Promise<LibraryStreamHandle>;

  /** Returns current size / mod_time for incremental sync and writeback conflict checks. */
  stat?(sourcePath: string, signal?: AbortSignal): Promise<LibraryEntryStat | null>;

  /** Optional temp-file writeback hooks (download to temp, upload from temp). */
  pullToTemp?(sourcePath: string, destTempPath: string, signal?: AbortSignal): Promise<void>;
  pushFromTemp?(localTempPath: string, sourcePath: string, signal?: AbortSignal): Promise<void>;

  /** Lightweight reachability check without spawning unconfigured external binaries. */
  healthCheck(): Promise<SourceHealth>;
}
