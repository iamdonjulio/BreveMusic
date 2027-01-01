/** Feature flags for optional legacy/experimental capabilities. */
export const ENABLE_RCLONE_UI = false;
export const ENABLE_CLOUD_WRITEBACK = false;
export const ENABLE_METADATA_EDITING = false;

/** Supported media sources (`local`, `gdrive`, `jellyfin`, legacy `'rclone'`, or named `'rcl_<id>'` sources). */
export type RcloneSourceId = `rcl_${string}`;
export type SourceId = 'local' | 'gdrive' | 'rclone' | 'jellyfin' | RcloneSourceId;

export function isRcloneSourceId(id: string): id is 'rclone' | RcloneSourceId {
  return id === 'rclone' || id.startsWith('rcl_');
}

export function isValidSourceId(id: string): id is SourceId {
  return id === 'local' || id === 'gdrive' || id === 'jellyfin' || isRcloneSourceId(id);
}

/**
 * Source-agnostic normalized track model stored in SQLite and consumed by the renderer UI.
 */
export interface SourceTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  /** Track duration in seconds (null when unverified/unavailable). */
  duration: number | null;
  /** Whether duration was verified by music-metadata within valid bounds. */
  durationVerified?: boolean;
  /** File size in bytes when duration was verified. */
  verifiedSize?: number | null;
  /** File modtime string when duration was verified. */
  verifiedModtime?: string | null;
  /** Container/codec label, e.g. 'FLAC', 'WAV', 'ALAC', 'MP3', 'AAC'. */
  format: string;
  /** Bitrate in kbps when known. */
  bitrate: number | null;
  /** Sample rate in Hz (e.g. 44100, 96000, 192000). */
  sampleRate: number | null;
  /** Bit depth (e.g. 16, 24, 32) when lossless. */
  bitDepth: number | null;
  /** Local cached artwork file path or URI (e.g. bitchord-cover://... or relative filename). */
  artworkPath: string | null;
  /** Direct HTTP or local stream URL for playback. */
  streamUrl: string;
  source: SourceId;
  /** Relative path or remote item ID within the source. */
  sourcePath: string;
  /** File size in bytes when known (used for incremental sync diffing). */
  size?: number | null;
  /** MD5 checksum when provided by cloud sources (e.g. Google Drive). */
  md5Checksum?: string | null;
  /** Last modified timestamp (epoch ms). */
  modifiedAt: number;
  genre?: string | null;
  label?: string | null;
  copyright?: string | null;
  isrc?: string | null;
  upc?: string | null;
  composer?: string | null;
  releaseType?: string | null;
  explicit?: boolean | null;
  comment?: string | null;
  trackTotal?: number | null;
  discTotal?: number | null;
  lyrics?: string | null;
  /** True when user-edited in Breve so rescans preserve user metadata/artwork. */
  metadataLocked?: boolean;
  /** Background file tag writeback status. */
  tagSyncStatus?: 'pending' | 'synced' | 'failed' | 'conflict' | null;
  /** Optional custom cover art URI saved by user when file tags cannot be written. */
  customCoverPath?: string | null;
  remoteModTime?: number | null;
  remoteSize?: number | null;
}

/** Album grouping derived from indexed tracks. */
export interface SourceAlbum {
  id: string;
  title: string;
  artist: string;
  year: number | null;
  artworkPath: string | null;
  trackCount: number;
  duration: number;
  source: SourceId;
}

/** Artist summary derived from indexed tracks. */
export interface SourceArtist {
  id: string;
  name: string;
  artworkPath: string | null;
  albumCount: number;
  trackCount: number;
}

/** Persisted playback resume state stored in SQLite. */
export interface SourcePlaybackState {
  lastTrackId: string | null;
  queue: SourceTrack[];
  queueIndex: number;
  positionSec: number;
  updatedAt: number;
}

/** Per-source configuration record persisted in SQLite `sources` table. */
export interface SourceConfigRecord {
  id: SourceId;
  name: string;
  enabled: boolean;
  configJson: string;
  lastScannedAt: number | null;
}

export interface ScanProgress {
  source: SourceId;
  phase: 'listing' | 'indexing' | 'done' | 'error';
  scanned: number;
  total: number;
  currentPath?: string;
  message?: string;
}

export interface ScanResult {
  source: SourceId;
  indexedCount: number;
  skippedCount?: number;
  removedCount: number;
  errors: string[];
  durationMs: number;
}

export interface SourceHealth {
  ok: boolean;
  message?: string;
}

export type DownloadStatus = 'queued' | 'downloading' | 'completed' | 'failed';

export interface DownloadRecord {
  trackId: string;
  remoteSourceId: SourceId;
  localPath: string;
  status: DownloadStatus;
  bytesDownloaded: number;
  totalBytes: number;
  error: string | null;
  downloadedAt: number | null;
}

export interface DownloadListItem extends DownloadRecord {
  track: SourceTrack | null;
}

export interface EditableTrackTags {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  trackNumber?: number | null;
  trackTotal?: number | null;
  discNumber?: number | null;
  discTotal?: number | null;
  year?: number | null;
  genre?: string | null;
  label?: string | null;
  copyright?: string | null;
  isrc?: string | null;
  upc?: string | null;
  composer?: string | null;
  releaseType?: string | null;
  explicit?: boolean | null;
  comment?: string | null;
  lyrics?: string | null;
  artworkDataUrl?: string | null;
  clearArtwork?: boolean;
}

export interface DetailedTrackTags {
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  trackNumber: number | null;
  trackTotal?: number | null;
  discNumber: number | null;
  discTotal?: number | null;
  year: number | null;
  genre: string | null;
  label: string | null;
  copyright: string | null;
  isrc: string | null;
  upc?: string | null;
  composer?: string | null;
  releaseType?: string | null;
  explicit?: boolean | null;
  comment?: string | null;
  lyrics: string | null;
  artworkDataUrl: string | null;
}

export type WritebackJobStatus = 'pending' | 'in_progress' | 'synced' | 'failed' | 'conflict';

export interface WritebackJobRecord {
  id: string;
  trackId: string;
  remotePath: string;
  status: WritebackJobStatus;
  attempts: number;
  lastError: string | null;
  updatedAt: number;
}

export interface WritebackQueueSummary {
  pending: number;
  inProgress: number;
  synced: number;
  failed: number;
  conflict: number;
  jobs: WritebackJobRecord[];
}

export interface SaveTrackTagsResult {
  track: SourceTrack;
  tags: DetailedTrackTags;
  storage: 'file-and-library' | 'library-only' | 'pending-sync';
  warning?: string | null;
}

export interface AlbumEnrichFields {
  coverArt?: boolean;
  albumInfo?: boolean;
  trackTitles?: boolean;
  trackArtists?: boolean;
  trackNumbers?: boolean;
  title?: boolean;
  artist?: boolean;
  album?: boolean;
  albumArtist?: boolean;
  year?: boolean;
  trackNumber?: boolean;
  trackTotal?: boolean;
  discNumber?: boolean;
  discTotal?: boolean;
  genre?: boolean;
  isrc?: boolean;
  lyrics?: boolean;
  label?: boolean;
  copyright?: boolean;
  composer?: boolean;
  comment?: boolean;
  releaseType?: boolean;
  explicit?: boolean;
  upc?: boolean;
}

export interface SaveAlbumTagsRequest {
  albumId: string;
  trackIds?: string[];
  album: string;
  albumArtist?: string | null;
  artist?: string | null;
  year?: number | null;
  genre?: string | null;
  label?: string | null;
  copyright?: string | null;
  upc?: string | null;
  releaseType?: string | null;
  trackTotal?: number | null;
  discTotal?: number | null;
  releaseMbid?: string | null;
  artworkDataUrl?: string | null;
  overwriteLocked?: boolean;
  fields?: AlbumEnrichFields;
  tracks?: EnrichTrackEntry[];
}

export interface SaveAlbumTagsResult {
  updatedCount: number;
  skippedLockedCount: number;
  albumId: string;
  tracks: SourceTrack[];
}

export type EnrichSource = 'musicbrainz' | 'itunes' | 'deezer' | 'audiometa';

export interface TrackAudioFeatures {
  trackId: string;
  bpm: number | null;
  bpmConfidence: number | null;
  musicalKey: string | null;
  keyNum: number | null;
  mode: number | null;
  energy: number | null;
  danceability: number | null;
  valence: number | null;
  loudness: number | null;
  timeSignature: number | null;
  audiometaId: string | null;
  source: 'audiometa' | 'essentia' | null;
  analyzedAt: number | null;
}

export interface EnrichTrackEntry {
  trackNumber: number | null;
  discNumber: number | null;
  title: string;
  artist: string | null;
  isrc: string | null;
  durationSec?: number | null;
  composer?: string | null;
  explicit?: boolean | null;
  lyrics?: string | null;
  comment?: string | null;
}

export interface EnrichTagsRequest {
  title: string;
  artist?: string | null;
  album?: string | null;
  isrc?: string | null;
  provider?: 'auto' | EnrichSource;
  releaseId?: string | null;
  artworkUrl?: string | null;
  includeTracks?: boolean;
  needArtwork?: boolean;
  needLyrics?: boolean;
}

export interface EnrichCandidate {
  id: string;
  source?: EnrichSource;
  title: string;
  artist: string | null;
  album?: string | null;
  year: string | null;
  format: string | null;
  label: string | null;
  genre?: string | null;
  upc?: string | null;
  releaseType?: string | null;
  trackTotal?: number | null;
  discTotal?: number | null;
  isrc?: string | null;
  artworkUrl: string | null;
  highResArtworkUrl?: string | null;
}

export interface SourcePlaylist {
  id: string;
  title: string;
  description: string | null;
  artworkPath: string | null;
  trackCount: number;
  duration: number;
  createdAt: number;
  updatedAt: number;
}

export interface EnrichTagsResult {
  matched: boolean;
  source: string | null;
  queryUsed: string | null;
  statusMessage: string;
  error?: string | null;
  candidates?: EnrichCandidate[];
  tracks?: EnrichTrackEntry[];
  fields: {
    artist?: string | null;
    album?: string | null;
    year?: string | null;
    label?: string | null;
    genre?: string | null;
    upc?: string | null;
    releaseType?: string | null;
    isrc?: string | null;
    artworkDataUrl?: string | null;
    lyrics?: string | null;
  };
}
