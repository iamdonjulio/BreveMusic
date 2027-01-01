import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  DownloadListItem,
  DownloadRecord,
  DownloadStatus,
  EditableTrackTags,
  SourceAlbum,
  SourceArtist,
  SourceConfigRecord,
  SourceId,
  SourcePlaybackState,
  SourcePlaylist,
  SourceTrack,
  TrackAudioFeatures,
  WritebackJobRecord,
  WritebackJobStatus,
  WritebackQueueSummary,
} from '@bitchord/shared/sources';

export const ARTWORK_SCHEME = 'bitchord-artwork';

export interface AlbumDetail {
  album: SourceAlbum;
  tracks: SourceTrack[];
}

export interface ArtistDetail {
  artist: SourceArtist;
  albums: SourceAlbum[];
  tracks: SourceTrack[];
}

export interface LibrarySearchResult {
  tracks: SourceTrack[];
  albums: SourceAlbum[];
  artists: SourceArtist[];
}

interface TrackRow {
  id: string;
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  track_number: number | null;
  disc_number: number | null;
  year: number | null;
  duration: number | null;
  duration_verified: number;
  verified_size: number | null;
  verified_modtime: string | null;
  md5_checksum: string | null;
  format: string;
  bitrate: number | null;
  sample_rate: number | null;
  bit_depth: number | null;
  artwork_path: string | null;
  stream_url: string;
  source: SourceId;
  source_path: string;
  size: number | null;
  modified_at: number;
  genre: string | null;
  label: string | null;
  copyright: string | null;
  isrc: string | null;
  upc: string | null;
  composer: string | null;
  release_type: string | null;
  explicit: number | null;
  comment: string | null;
  track_total: number | null;
  disc_total: number | null;
  lyrics: string | null;
  metadata_locked: number;
  tag_sync_status: string | null;
  custom_cover_path: string | null;
  remote_mod_time: number | null;
  remote_size: number | null;
}

interface AlbumRow {
  id: string;
  title: string;
  artist: string;
  year: number | null;
  artwork_path: string | null;
  track_count: number;
  duration: number;
  source: SourceId;
}

interface PlaybackStateRow {
  last_track_id: string | null;
  queue_json: string;
  queue_index: number;
  position_sec: number;
  updated_at: number;
}

interface SourceRow {
  id: SourceId;
  name: string;
  enabled: number;
  config_json: string;
  last_scanned_at: number | null;
}

function stableAlbumId(source: SourceId, albumArtist: string, album: string, folderScope?: string): string {
  const scope = folderScope ? `::${folderScope.trim().toLowerCase()}` : '';
  const key = `${source}::${albumArtist.trim().toLowerCase()}::${album.trim().toLowerCase()}${scope}`;
  return `alb_${createHash('sha1').update(key).digest('hex').slice(0, 16)}`;
}

function trackAlbumKey(row: Pick<TrackRow, 'source' | 'album_artist' | 'artist' | 'album' | 'source_path'>): {
  id: string;
  albumArtist: string;
  albumTitle: string;
} {
  const albumArtist = row.album_artist || row.artist || 'Unknown Artist';
  const albumTitle = row.album || 'Unknown Album';
  const isGenericBucket =
    /^unknown album$/i.test(albumTitle.trim()) && /^unknown artist$/i.test(albumArtist.trim());
  const folderScope = isGenericBucket ? dirname(row.source_path.replace(/\\/g, '/')) : undefined;
  return {
    id: stableAlbumId(row.source, albumArtist, albumTitle, folderScope),
    albumArtist,
    albumTitle,
  };
}

function stableArtistId(name: string): string {
  return `art_${createHash('sha1').update(name.trim().toLowerCase()).digest('hex').slice(0, 16)}`;
}

function rowToTrack(row: TrackRow): SourceTrack {
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    albumArtist: row.album_artist,
    trackNumber: row.track_number,
    discNumber: row.disc_number,
    year: row.year,
    duration: row.duration ?? null,
    durationVerified: Boolean(row.duration_verified),
    verifiedSize: row.verified_size ?? null,
    verifiedModtime: row.verified_modtime ?? null,
    md5Checksum: row.md5_checksum ?? null,
    format: row.format,
    bitrate: row.bitrate,
    sampleRate: row.sample_rate,
    bitDepth: row.bit_depth,
    artworkPath: row.custom_cover_path || row.artwork_path,
    streamUrl: row.stream_url,
    source: row.source,
    sourcePath: row.source_path,
    size: row.size ?? null,
    modifiedAt: row.modified_at,
    genre: row.genre ?? null,
    label: row.label ?? null,
    copyright: row.copyright ?? null,
    isrc: row.isrc ?? null,
    upc: row.upc ?? null,
    composer: row.composer ?? null,
    releaseType: row.release_type ?? null,
    explicit: row.explicit != null ? Boolean(row.explicit) : null,
    comment: row.comment ?? null,
    trackTotal: row.track_total ?? null,
    discTotal: row.disc_total ?? null,
    lyrics: row.lyrics ?? null,
    metadataLocked: Boolean(row.metadata_locked),
    tagSyncStatus: (row.tag_sync_status as SourceTrack['tagSyncStatus']) ?? null,
    customCoverPath: row.custom_cover_path ?? null,
    remoteModTime: row.remote_mod_time ?? null,
    remoteSize: row.remote_size ?? null,
  };
}

function rowToAlbum(row: AlbumRow): SourceAlbum {
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    year: row.year,
    artworkPath: row.artwork_path,
    trackCount: row.track_count,
    duration: row.duration,
    source: row.source,
  };
}

export class LibraryDatabase {
  private readonly db: DatabaseSync;
  readonly artworkDir: string;
  private readonly hideRclone: boolean;

  constructor(dbPath: string, artworkDir: string, options: { hideRclone?: boolean } = {}) {
    mkdirSync(dirname(dbPath), { recursive: true });
    mkdirSync(artworkDir, { recursive: true });
    this.artworkDir = artworkDir;
    this.hideRclone = Boolean(options.hideRclone);
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private get activeSourceClause(): string {
    return this.hideRclone ? "source NOT LIKE 'rcl%' AND source != 'rclone'" : '1 = 1';
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tracks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT NOT NULL,
        album_artist TEXT NOT NULL,
        track_number INTEGER,
        disc_number INTEGER,
        year INTEGER,
        duration REAL,
        format TEXT NOT NULL,
        bitrate INTEGER,
        sample_rate INTEGER,
        bit_depth INTEGER,
        artwork_path TEXT,
        stream_url TEXT NOT NULL,
        source TEXT NOT NULL,
        source_path TEXT NOT NULL,
        size INTEGER,
        modified_at INTEGER NOT NULL,
        UNIQUE(source, source_path)
      );

      CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
      CREATE INDEX IF NOT EXISTS idx_tracks_album_artist ON tracks(album_artist);
      CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
      CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);
      CREATE INDEX IF NOT EXISTS idx_tracks_source ON tracks(source);

      CREATE TABLE IF NOT EXISTS albums (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        year INTEGER,
        artwork_path TEXT,
        track_count INTEGER NOT NULL,
        duration REAL NOT NULL,
        source TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_albums_artist ON albums(artist);
      CREATE INDEX IF NOT EXISTS idx_albums_title ON albums(title);

      CREATE TABLE IF NOT EXISTS playback_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_track_id TEXT,
        queue_json TEXT NOT NULL,
        queue_index INTEGER NOT NULL,
        position_sec REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        config_json TEXT NOT NULL,
        last_scanned_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS downloads (
        track_id TEXT PRIMARY KEY,
        remote_source_id TEXT NOT NULL,
        local_path TEXT NOT NULL,
        status TEXT NOT NULL,
        bytes_downloaded INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        downloaded_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads(status);

      CREATE TABLE IF NOT EXISTS playlists (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS playlist_tracks (
        playlist_id TEXT NOT NULL,
        track_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (playlist_id, track_id)
      );

      CREATE TABLE IF NOT EXISTS recently_played (
        track_id TEXT PRIMARY KEY,
        played_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS liked_songs (
        track_id TEXT PRIMARY KEY,
        liked_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS writeback_queue (
        id TEXT PRIMARY KEY,
        track_id TEXT NOT NULL,
        remote_path TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_writeback_status ON writeback_queue(status);

      CREATE TABLE IF NOT EXISTS track_audio_features (
        track_id TEXT PRIMARY KEY,
        bpm REAL,
        bpm_confidence REAL,
        analyzed_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS audiometa_miss_cache (
        cache_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        checked_at INTEGER NOT NULL
      );
    `);

    const featureCols = this.db.prepare('PRAGMA table_info(track_audio_features)').all() as unknown as Array<{ name: string }>;
    const existingFeatureCols = new Set(featureCols.map((c) => c.name));
    const featureAdditions: Array<[string, string]> = [
      ['musical_key', 'TEXT'],
      ['key_num', 'INTEGER'],
      ['mode', 'INTEGER'],
      ['energy', 'REAL'],
      ['danceability', 'REAL'],
      ['valence', 'REAL'],
      ['loudness', 'REAL'],
      ['time_signature', 'INTEGER'],
      ['audiometa_id', 'TEXT'],
      ['source', 'TEXT'],
    ];
    for (const [col, def] of featureAdditions) {
      if (!existingFeatureCols.has(col)) {
        this.db.exec(`ALTER TABLE track_audio_features ADD COLUMN ${col} ${def}`);
      }
    }

    const cols = this.db.prepare('PRAGMA table_info(tracks)').all() as unknown as Array<{ name: string; notnull: number }>;
    const existingCols = new Set(cols.map((c) => c.name));
    const durationCol = cols.find((c) => c.name === 'duration');
    const additions: Array<[string, string]> = [
      ['size', 'INTEGER'],
      ['genre', 'TEXT'],
      ['label', 'TEXT'],
      ['copyright', 'TEXT'],
      ['isrc', 'TEXT'],
      ['upc', 'TEXT'],
      ['composer', 'TEXT'],
      ['release_type', 'TEXT'],
      ['explicit', 'INTEGER'],
      ['comment', 'TEXT'],
      ['track_total', 'INTEGER'],
      ['disc_total', 'INTEGER'],
      ['lyrics', 'TEXT'],
      ['metadata_locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['tag_sync_status', 'TEXT'],
      ['custom_cover_path', 'TEXT'],
      ['remote_mod_time', 'INTEGER'],
      ['remote_size', 'INTEGER'],
      ['duration_verified', 'INTEGER DEFAULT 0'],
      ['verified_size', 'INTEGER'],
      ['verified_modtime', 'TEXT'],
      ['md5_checksum', 'TEXT'],
    ];
    for (const [col, def] of additions) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE tracks ADD COLUMN ${col} ${def}`);
      }
    }

    if (durationCol?.notnull === 1) {
      this.makeDurationNullable();
    }

    this.migrateLegacyRcloneSource();
    this.cleanupBogusDurationsOnce();
    this.normalizeInflatedDurations();
  }

  private makeDurationNullable(): void {
    this.db.exec('PRAGMA foreign_keys = OFF; BEGIN;');
    try {
      this.db.exec(`
        ALTER TABLE tracks RENAME TO tracks_legacy_dur;
        CREATE TABLE tracks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          album_artist TEXT NOT NULL,
          track_number INTEGER,
          disc_number INTEGER,
          year INTEGER,
          duration REAL,
          format TEXT NOT NULL,
          bitrate INTEGER,
          sample_rate INTEGER,
          bit_depth INTEGER,
          artwork_path TEXT,
          stream_url TEXT NOT NULL,
          source TEXT NOT NULL,
          source_path TEXT NOT NULL,
          size INTEGER,
          modified_at INTEGER NOT NULL,
          genre TEXT,
          label TEXT,
          copyright TEXT,
          isrc TEXT,
          upc TEXT,
          composer TEXT,
          release_type TEXT,
          explicit INTEGER,
          comment TEXT,
          track_total INTEGER,
          disc_total INTEGER,
          lyrics TEXT,
          metadata_locked INTEGER NOT NULL DEFAULT 0,
          tag_sync_status TEXT,
          custom_cover_path TEXT,
          remote_mod_time INTEGER,
          remote_size INTEGER,
          duration_verified INTEGER DEFAULT 0,
          verified_size INTEGER,
          verified_modtime TEXT,
          UNIQUE(source, source_path)
        );
        INSERT INTO tracks SELECT
          id, title, artist, album, album_artist, track_number, disc_number, year,
          duration, format, bitrate, sample_rate, bit_depth, artwork_path,
          stream_url, source, source_path, size, modified_at,
          genre, label, copyright, isrc, upc, composer, release_type, explicit, comment,
          track_total, disc_total, lyrics, metadata_locked, tag_sync_status, custom_cover_path,
          remote_mod_time, remote_size, duration_verified, verified_size, verified_modtime
        FROM tracks_legacy_dur;
        DROP TABLE tracks_legacy_dur;
        CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
        CREATE INDEX IF NOT EXISTS idx_tracks_album_artist ON tracks(album_artist);
        CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
        CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);
        CREATE INDEX IF NOT EXISTS idx_tracks_source ON tracks(source);
      `);
      this.db.exec('COMMIT; PRAGMA foreign_keys = ON;');
    } catch (err) {
      this.db.exec('ROLLBACK; PRAGMA foreign_keys = ON;');
      throw err;
    }
  }

  /**
   * One-time migration clearing existing bogus durations (null, <=0, or >3600s)
   * so they re-verify cleanly via music-metadata on the next scan.
   */
  private cleanupBogusDurationsOnce(): void {
    const done = this.getSetting<boolean>('duration_verified_cleanup_v1');
    if (done) return;
    const info = this.db
      .prepare(
        `UPDATE tracks
         SET duration = NULL,
             duration_verified = 0,
             verified_size = NULL,
             verified_modtime = NULL,
             modified_at = CASE WHEN metadata_locked = 0 THEN 0 ELSE modified_at END
         WHERE duration IS NULL OR duration <= 0 OR duration > 3600`,
      )
      .run();
    this.setSetting('duration_verified_cleanup_v1', true);
    if (Number(info.changes ?? 0) > 0) {
      this.rebuildAlbums();
    }
  }

  /**
   * Repairs or resets impossible durations left behind by partial-chunk bitrate
   * estimation bugs (e.g. 23m–14h estimates on 3–5 min lossless/compressed tracks).
   */
  private normalizeInflatedDurations(): void {
    const suspects = this.db
      .prepare(
        `SELECT id, format, size, sample_rate, bit_depth, duration, metadata_locked
         FROM tracks
         WHERE (
           format IN ('FLAC', 'WAV', 'AIFF', 'ALAC')
           AND duration > 1200
           AND (
             (size IS NOT NULL AND size > 0 AND ((size * 8.0) / duration) < 250000)
             OR ((size IS NULL OR size <= 0) AND duration > 3600)
           )
         ) OR (
           format NOT IN ('FLAC', 'WAV', 'AIFF', 'ALAC')
           AND duration > 1800
           AND (
             (size IS NOT NULL AND size > 0 AND ((size * 8.0) / duration) < 48000)
             OR ((size IS NULL OR size <= 0) AND duration > 7200)
           )
         )`,
      )
      .all() as unknown as Array<{
      id: string;
      format: string;
      size: number | null;
      sample_rate: number | null;
      bit_depth: number | null;
      duration: number;
      metadata_locked: number;
    }>;
    if (suspects.length === 0) return;

    const updateWav = this.db.prepare(
      'UPDATE tracks SET duration = ?, duration_verified = 1, verified_size = size, verified_modtime = CAST(modified_at AS TEXT) WHERE id = ?',
    );
    const resetLocked = this.db.prepare(
      'UPDATE tracks SET duration = NULL, duration_verified = 0, verified_size = NULL, verified_modtime = NULL WHERE id = ?',
    );
    const resetUnlocked = this.db.prepare(
      'UPDATE tracks SET duration = NULL, duration_verified = 0, verified_size = NULL, verified_modtime = NULL, modified_at = 0 WHERE id = ?',
    );

    this.db.exec('BEGIN');
    try {
      for (const row of suspects) {
        if (
          (row.format === 'WAV' || row.format === 'AIFF') &&
          row.size &&
          row.size > 44 &&
          row.sample_rate &&
          row.sample_rate > 0 &&
          row.bit_depth &&
          row.bit_depth > 0
        ) {
          const bytesPerSec = row.sample_rate * 2 * (row.bit_depth / 8);
          const pcmDuration = bytesPerSec > 0 ? (row.size - 44) / bytesPerSec : 0;
          if (pcmDuration > 0 && pcmDuration <= 3600) {
            updateWav.run(pcmDuration, row.id);
            continue;
          }
        }
        if (row.metadata_locked) {
          resetLocked.run(row.id);
        } else {
          resetUnlocked.run(row.id);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.rebuildAlbums();
  }

  /**
   * Migrates a legacy single `'rclone'` source row and its tracks/albums to `'rcl_default'`
   * so existing library metadata and playback history remain intact under multi-source rclone.
   */
  migrateLegacyRcloneSource(): void {
    const legacySource = this.db.prepare("SELECT * FROM sources WHERE id = 'rclone'").get() as unknown as SourceRow | undefined;
    const hasDefault = this.db.prepare("SELECT 1 FROM sources WHERE id = 'rcl_default'").get();
    const hasLegacyTracks = this.db.prepare("SELECT 1 FROM tracks WHERE source = 'rclone' LIMIT 1").get();
    if ((!legacySource && !hasLegacyTracks) || hasDefault) return;

    this.db.exec('BEGIN');
    try {
      if (legacySource) {
        let nextName = legacySource.name;
        try {
          const parsed = JSON.parse(legacySource.config_json) as { name?: string; remote?: string };
          nextName = parsed.name?.trim() || parsed.remote?.trim() || 'rclone HTTP';
        } catch {
          // Keep existing name if JSON is malformed.
        }
        this.db
          .prepare(
            `INSERT INTO sources (id, name, enabled, config_json, last_scanned_at)
             VALUES ('rcl_default', ?, ?, ?, ?)`,
          )
          .run(nextName, legacySource.enabled, legacySource.config_json, legacySource.last_scanned_at);
        this.db.exec("DELETE FROM sources WHERE id = 'rclone'");
      }
      this.db.exec("UPDATE tracks SET source = 'rcl_default' WHERE source = 'rclone'");
      this.db.exec("UPDATE albums SET source = 'rcl_default' WHERE source = 'rclone'");
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Saves extracted cover art bytes under `artworkDir` keyed by content hash
   * and returns the `bitchord-artwork://` URL to store on tracks/albums.
   */
  saveArtwork(bytes: Uint8Array, mimeOrExt: string): string {
    const ext = mimeOrExt.includes('png') ? 'png' : mimeOrExt.includes('webp') ? 'webp' : 'jpg';
    const hash = createHash('sha1').update(bytes).digest('hex');
    const filename = `${hash}.${ext}`;
    const fullPath = join(this.artworkDir, filename);
    if (!existsSync(fullPath)) {
      writeFileSync(fullPath, bytes);
    }
    return `${ARTWORK_SCHEME}://art/${filename}`;
  }

  /**
   * Persists resolved cover art onto a track (and optionally its album/sibling tracks).
   */
  updateTrackArtwork(trackId: string, artworkPath: string, applyToAlbum = false): void {
    const row = this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId) as unknown as TrackRow | undefined;
    if (!row) return;
    this.db.prepare('UPDATE tracks SET artwork_path = ? WHERE id = ?').run(artworkPath, trackId);

    const albumKey = trackAlbumKey(row);
    this.db
      .prepare("UPDATE albums SET artwork_path = ? WHERE id = ? AND (artwork_path IS NULL OR artwork_path = '')")
      .run(artworkPath, albumKey.id);

    if (applyToAlbum && row.album?.trim()) {
      this.db
        .prepare(
          `UPDATE tracks
           SET artwork_path = ?
           WHERE source = ?
             AND lower(trim(COALESCE(NULLIF(album, ''), 'Unknown Album'))) = lower(trim(?))
             AND (artwork_path IS NULL OR artwork_path = '')`,
        )
        .run(artworkPath, row.source, row.album);
    }
  }

  /** Replaces all indexed tracks for [source] inside a single transaction and rebuilds album groupings. */
  replaceSourceTracks(source: SourceId, tracks: SourceTrack[]): { removedCount: number } {
    this.db.exec('BEGIN');
    try {
      const prevRow = this.db.prepare('SELECT COUNT(*) as cnt FROM tracks WHERE source = ?').get(source) as { cnt: number };
      this.db.prepare('DELETE FROM tracks WHERE source = ?').run(source);
      this.insertTracksInternal(tracks);
      this.rebuildAlbums();
      this.db.exec('COMMIT');
      return { removedCount: prevRow?.cnt ?? 0 };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  upsertTracks(tracks: SourceTrack[]): void {
    if (!tracks.length) return;
    this.db.exec('BEGIN');
    try {
      this.insertTracksInternal(tracks);
      this.rebuildAlbums();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Applies incremental upserts and deletes for [source] in a single transaction, skipping album rebuild if unchanged. */
  applyIncrementalSync(source: SourceId, upserts: SourceTrack[], removeIds: string[]): { removedCount: number } {
    if (upserts.length === 0 && removeIds.length === 0) {
      return { removedCount: 0 };
    }
    this.db.exec('BEGIN');
    try {
      let removedCount = 0;
      if (removeIds.length > 0) {
        const delStmt = this.db.prepare('DELETE FROM tracks WHERE source = ? AND id = ?');
        for (const id of removeIds) {
          const info = delStmt.run(source, id);
          removedCount += Number(info.changes ?? 0);
        }
      }
      if (upserts.length > 0) {
        this.insertTracksInternal(upserts);
      }
      if (removedCount > 0 || upserts.length > 0) {
        this.rebuildAlbums();
      }
      this.db.exec('COMMIT');
      return { removedCount };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getSourceTracks(source: SourceId): SourceTrack[] {
    const rows = this.db
      .prepare('SELECT * FROM tracks WHERE source = ? ORDER BY source_path ASC')
      .all(source) as unknown as TrackRow[];
    return rows.map(rowToTrack);
  }

  private insertTracksInternal(tracks: SourceTrack[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO tracks (
        id, title, artist, album, album_artist, track_number, disc_number, year,
        duration, duration_verified, verified_size, verified_modtime, md5_checksum,
        format, bitrate, sample_rate, bit_depth, artwork_path,
        stream_url, source, source_path, size, modified_at,
        genre, label, copyright, isrc, upc, composer, release_type, explicit, comment,
        track_total, disc_total, lyrics, metadata_locked, tag_sync_status, custom_cover_path,
        remote_mod_time, remote_size
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.title ELSE excluded.title END,
        artist = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.artist ELSE excluded.artist END,
        album = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.album ELSE excluded.album END,
        album_artist = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.album_artist ELSE excluded.album_artist END,
        track_number = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.track_number ELSE excluded.track_number END,
        disc_number = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.disc_number ELSE excluded.disc_number END,
        year = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.year ELSE excluded.year END,
        genre = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.genre ELSE excluded.genre END,
        label = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.label ELSE excluded.label END,
        copyright = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.copyright ELSE excluded.copyright END,
        isrc = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.isrc ELSE excluded.isrc END,
        upc = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.upc ELSE excluded.upc END,
        composer = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.composer ELSE excluded.composer END,
        release_type = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.release_type ELSE excluded.release_type END,
        explicit = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.explicit ELSE excluded.explicit END,
        comment = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.comment ELSE excluded.comment END,
        track_total = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.track_total ELSE excluded.track_total END,
        disc_total = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.disc_total ELSE excluded.disc_total END,
        lyrics = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.lyrics ELSE excluded.lyrics END,
        artwork_path = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.artwork_path ELSE excluded.artwork_path END,
        custom_cover_path = CASE WHEN (tracks.metadata_locked = 1 OR tracks.tag_sync_status = 'pending') AND excluded.metadata_locked = 0 THEN tracks.custom_cover_path ELSE excluded.custom_cover_path END,
        metadata_locked = CASE WHEN tracks.metadata_locked = 1 OR excluded.metadata_locked = 1 THEN 1 ELSE 0 END,
        tag_sync_status = CASE WHEN excluded.metadata_locked = 1 THEN excluded.tag_sync_status ELSE tracks.tag_sync_status END,
        remote_mod_time = COALESCE(excluded.remote_mod_time, tracks.remote_mod_time),
        remote_size = COALESCE(excluded.remote_size, tracks.remote_size),
        duration = excluded.duration,
        duration_verified = excluded.duration_verified,
        verified_size = excluded.verified_size,
        verified_modtime = excluded.verified_modtime,
        md5_checksum = excluded.md5_checksum,
        format = excluded.format,
        bitrate = excluded.bitrate,
        sample_rate = excluded.sample_rate,
        bit_depth = excluded.bit_depth,
        stream_url = excluded.stream_url,
        source = excluded.source,
        source_path = excluded.source_path,
        size = excluded.size,
        modified_at = excluded.modified_at
    `);

    for (const t of tracks) {
      const validDur =
        typeof t.duration === 'number' && Number.isFinite(t.duration) && t.duration > 1 && t.duration < 7200
          ? t.duration
          : null;
      const verified = validDur !== null ? (t.durationVerified === false ? 0 : 1) : 0;
      const verSize = validDur !== null ? (t.verifiedSize ?? t.size ?? null) : null;
      const verMod = validDur !== null ? (t.verifiedModtime ?? (t.modifiedAt ? String(t.modifiedAt) : null)) : null;
      stmt.run(
        t.id,
        t.title,
        t.artist,
        t.album,
        t.albumArtist,
        t.trackNumber,
        t.discNumber,
        t.year,
        validDur,
        verified,
        verSize,
        verMod,
        t.md5Checksum ?? null,
        t.format,
        t.bitrate,
        t.sampleRate,
        t.bitDepth,
        t.artworkPath,
        t.streamUrl,
        t.source,
        t.sourcePath,
        t.size ?? null,
        t.modifiedAt,
        t.genre ?? null,
        t.label ?? null,
        t.copyright ?? null,
        t.isrc ?? null,
        t.upc ?? null,
        t.composer ?? null,
        t.releaseType ?? null,
        t.explicit == null ? null : t.explicit ? 1 : 0,
        t.comment ?? null,
        t.trackTotal ?? null,
        t.discTotal ?? null,
        t.lyrics ?? null,
        t.metadataLocked ? 1 : 0,
        t.tagSyncStatus ?? null,
        t.customCoverPath ?? null,
        t.remoteModTime ?? null,
        t.remoteSize ?? null,
      );
    }
  }

  setTagSyncStatus(
    trackId: string,
    status: NonNullable<SourceTrack['tagSyncStatus']>,
    size?: number | null,
    modifiedAt?: number | null,
  ): void {
    if (size != null && modifiedAt != null) {
      this.db
        .prepare('UPDATE tracks SET tag_sync_status = ?, size = ?, modified_at = ? WHERE id = ?')
        .run(status, size, modifiedAt, trackId);
    } else {
      this.db.prepare('UPDATE tracks SET tag_sync_status = ? WHERE id = ?').run(status, trackId);
    }
  }

  private rebuildAlbums(): void {
    this.db.exec('DELETE FROM albums');
    const rows = this.db
      .prepare(
        `SELECT * FROM tracks WHERE ${this.activeSourceClause} ORDER BY album_artist ASC, album ASC, disc_number ASC, track_number ASC, title ASC`,
      )
      .all() as unknown as TrackRow[];

    const groups = new Map<string, SourceAlbum>();
    for (const row of rows) {
      const { id, albumArtist, albumTitle } = trackAlbumKey(row);
      const existing = groups.get(id);
      if (existing) {
        existing.trackCount += 1;
        existing.duration += row.duration ?? 0;
        if (!existing.artworkPath && row.artwork_path) existing.artworkPath = row.artwork_path;
        if (!existing.year && row.year) existing.year = row.year;
      } else {
        groups.set(id, {
          id,
          title: albumTitle,
          artist: albumArtist,
          year: row.year,
          artworkPath: row.artwork_path,
          trackCount: 1,
          duration: row.duration ?? 0,
          source: row.source,
        });
      }
    }

    const insertAlbum = this.db.prepare(`
      INSERT INTO albums (id, title, artist, year, artwork_path, track_count, duration, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const album of groups.values()) {
      insertAlbum.run(
        album.id,
        album.title,
        album.artist,
        album.year,
        album.artworkPath,
        album.trackCount,
        album.duration,
        album.source,
      );
    }
  }

  getTracks(limit = 500, offset = 0): SourceTrack[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tracks WHERE ${this.activeSourceClause} ORDER BY artist ASC, album ASC, disc_number ASC, track_number ASC, title ASC LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as unknown as TrackRow[];
    return rows.map(rowToTrack);
  }

  getTrackById(id: string): SourceTrack | null {
    const row = this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(id) as unknown as TrackRow | undefined;
    return row ? rowToTrack(row) : null;
  }

  getAlbums(): SourceAlbum[] {
    const rows = this.db
      .prepare(`SELECT * FROM albums WHERE ${this.activeSourceClause} ORDER BY title ASC, artist ASC`)
      .all() as unknown as AlbumRow[];
    return rows.map(rowToAlbum);
  }

  getAlbumDetail(albumId: string): AlbumDetail | null {
    const albumRow =
      (this.db
        .prepare(`SELECT * FROM albums WHERE id = ? AND ${this.activeSourceClause}`)
        .get(albumId) as unknown as AlbumRow | undefined) ??
      (this.db
        .prepare(`SELECT * FROM albums WHERE lower(trim(title)) = lower(trim(?)) AND ${this.activeSourceClause} LIMIT 1`)
        .get(albumId) as unknown as AlbumRow | undefined);
    if (!albumRow) return null;
    const album = rowToAlbum(albumRow);
    const trackRows = this.db
      .prepare(
        `SELECT * FROM tracks
         WHERE source = ? AND lower(trim(COALESCE(NULLIF(album, ''), 'Unknown Album'))) = lower(trim(?))
           AND lower(trim(COALESCE(NULLIF(album_artist, ''), NULLIF(artist, ''), 'Unknown Artist'))) = lower(trim(?))
         ORDER BY disc_number ASC, track_number ASC, title ASC`,
      )
      .all(album.source, album.title, album.artist) as unknown as TrackRow[];
    const filteredRows =
      /^unknown album$/i.test(album.title.trim()) && /^unknown artist$/i.test(album.artist.trim())
        ? trackRows.filter((r) => trackAlbumKey(r).id === album.id)
        : trackRows;
    return { album, tracks: filteredRows.map(rowToTrack) };
  }

  getArtists(): SourceArtist[] {
    const albumRows = this.db.prepare(`SELECT * FROM albums WHERE ${this.activeSourceClause}`).all() as unknown as AlbumRow[];
    const trackRows = this.db.prepare(`SELECT * FROM tracks WHERE ${this.activeSourceClause}`).all() as unknown as TrackRow[];

    const byKey = new Map<string, { artist: SourceArtist; albumIds: Set<string> }>();

    for (const t of trackRows) {
      const name = (t.album_artist || t.artist || 'Unknown Artist').trim();
      const key = name.toLowerCase();
      let entry = byKey.get(key);
      if (!entry) {
        entry = {
          artist: {
            id: stableArtistId(name),
            name,
            artworkPath: t.artwork_path,
            albumCount: 0,
            trackCount: 0,
          },
          albumIds: new Set(),
        };
        byKey.set(key, entry);
      }
      entry.artist.trackCount += 1;
      if (!entry.artist.artworkPath && t.artwork_path) entry.artist.artworkPath = t.artwork_path;
    }

    for (const a of albumRows) {
      const key = a.artist.trim().toLowerCase();
      const entry = byKey.get(key);
      if (entry) {
        entry.albumIds.add(a.id);
        entry.artist.albumCount = entry.albumIds.size;
        if (!entry.artist.artworkPath && a.artwork_path) entry.artist.artworkPath = a.artwork_path;
      }
    }

    return [...byKey.values()].map((e) => e.artist).sort((a, b) => a.name.localeCompare(b.name));
  }

  getArtistDetail(idOrName: string): ArtistDetail | null {
    const artists = this.getArtists();
    let match = artists.find((a) => a.id === idOrName || a.name.toLowerCase() === idOrName.trim().toLowerCase());
    if (!match) {
      const needle = idOrName.trim().toLowerCase();
      if (!needle) return null;
      const trackMatches = this.db
        .prepare(
          `SELECT * FROM tracks
           WHERE (${this.activeSourceClause}) AND (lower(trim(album_artist)) = ? OR lower(trim(artist)) = ?)
           ORDER BY album ASC, disc_number ASC, track_number ASC, title ASC`,
        )
        .all(needle, needle) as unknown as TrackRow[];
      if (trackMatches.length === 0) return null;
      const displayName = trackMatches[0]!.artist.trim() || idOrName.trim();
      const albumSet = new Set(trackMatches.map((t) => t.album.trim()).filter(Boolean));
      match = {
        id: stableArtistId(displayName),
        name: displayName,
        artworkPath: trackMatches.find((t) => t.custom_cover_path || t.artwork_path)?.custom_cover_path ??
          trackMatches.find((t) => t.artwork_path)?.artwork_path ??
          null,
        albumCount: albumSet.size,
        trackCount: trackMatches.length,
      };
      const albums = this.db
        .prepare(
          `SELECT DISTINCT a.* FROM albums a
           JOIN tracks t ON t.source = a.source AND lower(trim(t.album)) = lower(trim(a.title))
           WHERE lower(trim(t.album_artist)) = ? OR lower(trim(t.artist)) = ?
           ORDER BY a.year DESC, a.title ASC`,
        )
        .all(needle, needle) as unknown as AlbumRow[];
      return {
        artist: match,
        albums: albums.map(rowToAlbum),
        tracks: trackMatches.map(rowToTrack),
      };
    }

    const albums = this.db
      .prepare('SELECT * FROM albums WHERE lower(trim(artist)) = lower(trim(?)) ORDER BY year DESC, title ASC')
      .all(match.name) as unknown as AlbumRow[];

    const tracks = this.db
      .prepare(
        `SELECT * FROM tracks
         WHERE (${this.activeSourceClause}) AND (lower(trim(album_artist)) = lower(trim(?)) OR lower(trim(artist)) = lower(trim(?)))
         ORDER BY album ASC, disc_number ASC, track_number ASC, title ASC`,
      )
      .all(match.name, match.name) as unknown as TrackRow[];

    return {
      artist: match,
      albums: albums.map(rowToAlbum),
      tracks: tracks.map(rowToTrack),
    };
  }

  searchLibrary(query: string): LibrarySearchResult {
    const q = query.trim();
    if (!q) return { tracks: [], albums: [], artists: [] };
    const like = `%${q}%`;

    const trackRows = this.db
      .prepare(
        `SELECT * FROM tracks
         WHERE (${this.activeSourceClause}) AND (
           title LIKE ? COLLATE NOCASE
           OR artist LIKE ? COLLATE NOCASE
           OR album LIKE ? COLLATE NOCASE
         )
         ORDER BY title ASC
         LIMIT 100`,
      )
      .all(like, like, like) as unknown as TrackRow[];

    const albumRows = this.db
      .prepare(
        `SELECT * FROM albums
         WHERE (${this.activeSourceClause}) AND (
           title LIKE ? COLLATE NOCASE
           OR artist LIKE ? COLLATE NOCASE
         )
         ORDER BY title ASC
         LIMIT 50`,
      )
      .all(like, like) as unknown as AlbumRow[];

    const needle = q.toLowerCase();
    const artists = this.getArtists().filter((a) => a.name.toLowerCase().includes(needle)).slice(0, 50);

    return {
      tracks: trackRows.map(rowToTrack),
      albums: albumRows.map(rowToAlbum),
      artists,
    };
  }

  getPlaybackState(): SourcePlaybackState | null {
    const row = this.db.prepare('SELECT * FROM playback_state WHERE id = 1').get() as unknown as PlaybackStateRow | undefined;
    if (!row) return null;
    let queue: SourceTrack[] = [];
    try {
      const parsed = JSON.parse(row.queue_json);
      if (Array.isArray(parsed)) queue = parsed as SourceTrack[];
    } catch {
      queue = [];
    }
    return {
      lastTrackId: row.last_track_id,
      queue,
      queueIndex: row.queue_index,
      positionSec: row.position_sec,
      updatedAt: row.updated_at,
    };
  }

  savePlaybackState(state: SourcePlaybackState): void {
    this.db
      .prepare(`
        INSERT INTO playback_state (id, last_track_id, queue_json, queue_index, position_sec, updated_at)
        VALUES (1, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          last_track_id = excluded.last_track_id,
          queue_json = excluded.queue_json,
          queue_index = excluded.queue_index,
          position_sec = excluded.position_sec,
          updated_at = excluded.updated_at
      `)
      .run(
        state.lastTrackId,
        JSON.stringify(state.queue),
        state.queueIndex,
        state.positionSec,
        state.updatedAt || Date.now(),
      );
  }

  getSourceConfig(id: SourceId): SourceConfigRecord | null {
    const row = this.db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as unknown as SourceRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      enabled: Boolean(row.enabled),
      configJson: row.config_json,
      lastScannedAt: row.last_scanned_at,
    };
  }

  saveSourceConfig(record: SourceConfigRecord): void {
    this.db
      .prepare(`
        INSERT INTO sources (id, name, enabled, config_json, last_scanned_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          enabled = excluded.enabled,
          config_json = excluded.config_json,
          last_scanned_at = excluded.last_scanned_at
      `)
      .run(record.id, record.name, record.enabled ? 1 : 0, record.configJson, record.lastScannedAt);
  }

  listSources(): SourceConfigRecord[] {
    const rows = this.db.prepare('SELECT * FROM sources ORDER BY id ASC').all() as unknown as SourceRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      enabled: Boolean(row.enabled),
      configJson: row.config_json,
      lastScannedAt: row.last_scanned_at,
    }));
  }

  /** Counts indexed tracks belonging to a specific source. */
  countSourceTracks(source: SourceId): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM tracks WHERE source = ?').get(source) as
      | { cnt: number }
      | undefined;
    return row?.cnt ?? 0;
  }

  /**
   * Clears all scanned tracks for a specific source while preserving its source config,
   * user playlists, play history, and all unrelated sources.
   */
  clearSourceTracks(source: SourceId): { removedTracks: number; removedIds: string[] } {
    this.db.exec('BEGIN');
    try {
      const idRows = this.db.prepare('SELECT id FROM tracks WHERE source = ?').all(source) as unknown as Array<{
        id: string;
      }>;
      const removedIds = idRows.map((r) => r.id);
      const info = this.db.prepare('DELETE FROM tracks WHERE source = ?').run(source);
      this.db.prepare('UPDATE sources SET last_scanned_at = NULL WHERE id = ?').run(source);
      this.rebuildAlbums();
      this.db.exec('COMMIT');
      return { removedTracks: Number(info.changes ?? 0), removedIds };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Removes a source config and all tracks/albums belonging to it. */
  deleteSource(id: SourceId): { removedTracks: number } {
    this.db.exec('BEGIN');
    try {
      const info = this.db.prepare('DELETE FROM tracks WHERE source = ?').run(id);
      this.db.prepare('DELETE FROM sources WHERE id = ?').run(id);
      this.rebuildAlbums();
      this.db.exec('COMMIT');
      return { removedTracks: Number(info.changes ?? 0) };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getSetting<T = unknown>(key: string): T | null {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(key, JSON.stringify(value));
  }

  upsertDownload(record: DownloadRecord): void {
    this.db
      .prepare(
        `INSERT INTO downloads (
           track_id, remote_source_id, local_path, status, bytes_downloaded, total_bytes, error, downloaded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(track_id) DO UPDATE SET
           remote_source_id = excluded.remote_source_id,
           local_path = excluded.local_path,
           status = excluded.status,
           bytes_downloaded = excluded.bytes_downloaded,
           total_bytes = excluded.total_bytes,
           error = excluded.error,
           downloaded_at = excluded.downloaded_at`,
      )
      .run(
        record.trackId,
        record.remoteSourceId,
        record.localPath,
        record.status,
        record.bytesDownloaded,
        record.totalBytes,
        record.error,
        record.downloadedAt,
      );
  }

  getDownload(trackId: string): DownloadRecord | null {
    const row = this.db.prepare('SELECT * FROM downloads WHERE track_id = ?').get(trackId) as
      | {
          track_id: string;
          remote_source_id: SourceId;
          local_path: string;
          status: DownloadStatus;
          bytes_downloaded: number;
          total_bytes: number;
          error: string | null;
          downloaded_at: number | null;
        }
      | undefined;
    if (!row) return null;
    return {
      trackId: row.track_id,
      remoteSourceId: row.remote_source_id,
      localPath: row.local_path,
      status: row.status,
      bytesDownloaded: row.bytes_downloaded ?? 0,
      totalBytes: row.total_bytes ?? 0,
      error: row.error ?? null,
      downloadedAt: row.downloaded_at ?? null,
    };
  }

  listDownloads(): DownloadListItem[] {
    const rows = this.db
      .prepare(
        `SELECT
           d.track_id, d.remote_source_id, d.local_path, d.status,
           d.bytes_downloaded, d.total_bytes, d.error, d.downloaded_at,
           t.id as t_id, t.title, t.artist, t.album, t.album_artist,
           t.track_number, t.disc_number, t.year, t.duration, t.format,
           t.bitrate, t.sample_rate, t.bit_depth, t.artwork_path,
           t.stream_url, t.source, t.source_path, t.size, t.modified_at
         FROM downloads d
         LEFT JOIN tracks t ON t.id = d.track_id
         ORDER BY COALESCE(d.downloaded_at, 0) DESC, d.track_id ASC`,
      )
      .all() as unknown as Array<
      Partial<TrackRow> & {
        track_id: string;
        remote_source_id: SourceId;
        local_path: string;
        status: DownloadStatus;
        bytes_downloaded: number;
        total_bytes: number;
        error: string | null;
        downloaded_at: number | null;
        t_id: string | null;
      }
    >;

    return rows.map((row) => ({
      trackId: row.track_id,
      remoteSourceId: row.remote_source_id,
      localPath: row.local_path,
      status: row.status,
      bytesDownloaded: row.bytes_downloaded ?? 0,
      totalBytes: row.total_bytes ?? 0,
      error: row.error ?? null,
      downloadedAt: row.downloaded_at ?? null,
      track: row.t_id ? rowToTrack({ ...(row as TrackRow), id: row.t_id }) : null,
    }));
  }

  deleteDownload(trackId: string): boolean {
    const info = this.db.prepare('DELETE FROM downloads WHERE track_id = ?').run(trackId);
    return Number(info.changes ?? 0) > 0;
  }

  getCompletedDownloadPath(trackId: string): string | null {
    const rec = this.getDownload(trackId);
    if (!rec || rec.status !== 'completed' || !rec.localPath) return null;
    return existsSync(rec.localPath) ? rec.localPath : null;
  }

  // ---- Liked Songs & Local Playlists -------------------------------------------

  isTrackLiked(trackId: string): boolean {
    if (!trackId) return false;
    const row = this.db.prepare('SELECT 1 FROM liked_songs WHERE track_id = ?').get(trackId);
    return Boolean(row);
  }

  setTrackLiked(trackId: string, liked: boolean): boolean {
    if (!trackId) return false;
    if (liked) {
      this.db
        .prepare(
          `INSERT INTO liked_songs (track_id, liked_at) VALUES (?, ?)
           ON CONFLICT(track_id) DO UPDATE SET liked_at = excluded.liked_at`,
        )
        .run(trackId, Date.now());
      return true;
    }
    this.db.prepare('DELETE FROM liked_songs WHERE track_id = ?').run(trackId);
    return false;
  }

  getLikedTrackIds(): string[] {
    const rows = this.db
      .prepare('SELECT track_id FROM liked_songs ORDER BY liked_at DESC')
      .all() as unknown as Array<{ track_id: string }>;
    return rows.map((r) => r.track_id);
  }

  getLikedTracks(): SourceTrack[] {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM liked_songs l
         JOIN tracks t ON t.id = l.track_id
         ORDER BY l.liked_at DESC`,
      )
      .all() as unknown as TrackRow[];
    return rows.map(rowToTrack);
  }

  getLikedPlaylist(): SourcePlaylist | null {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(t.id) as track_count,
           COALESCE(SUM(t.duration), 0) as duration,
           MIN(l.liked_at) as created_at,
           MAX(l.liked_at) as updated_at,
           (SELECT COALESCE(t2.custom_cover_path, t2.artwork_path)
            FROM liked_songs l2
            JOIN tracks t2 ON t2.id = l2.track_id
            WHERE COALESCE(t2.custom_cover_path, t2.artwork_path) IS NOT NULL
            ORDER BY l2.liked_at DESC LIMIT 1) as artwork_path
         FROM liked_songs l
         JOIN tracks t ON t.id = l.track_id`,
      )
      .get() as
      | {
          track_count: number;
          duration: number;
          created_at: number | null;
          updated_at: number | null;
          artwork_path: string | null;
        }
      | undefined;

    const count = Number(row?.track_count ?? 0);
    if (count === 0) return null;
    const now = Date.now();
    return {
      id: 'LM',
      title: 'Liked Songs',
      description: 'Songs you have liked',
      artworkPath: row?.artwork_path ?? null,
      trackCount: count,
      duration: Number(row?.duration ?? 0),
      createdAt: Number(row?.created_at ?? now),
      updatedAt: Number(row?.updated_at ?? now),
    };
  }

  listPlaylists(): SourcePlaylist[] {
    const rows = this.db
      .prepare(
        `SELECT
           p.id, p.title, p.description, p.created_at, p.updated_at,
           COUNT(pt.track_id) as track_count,
           COALESCE(SUM(t.duration), 0) as duration,
           (SELECT COALESCE(t2.custom_cover_path, t2.artwork_path)
            FROM playlist_tracks pt2
            JOIN tracks t2 ON t2.id = pt2.track_id
            WHERE pt2.playlist_id = p.id AND COALESCE(t2.custom_cover_path, t2.artwork_path) IS NOT NULL
            ORDER BY pt2.position ASC LIMIT 1) as artwork_path
         FROM playlists p
         LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
         LEFT JOIN tracks t ON t.id = pt.track_id
         GROUP BY p.id
         ORDER BY p.updated_at DESC, p.title COLLATE NOCASE ASC`,
      )
      .all() as unknown as Array<{
      id: string;
      title: string;
      description: string | null;
      created_at: number;
      updated_at: number;
      track_count: number;
      duration: number;
      artwork_path: string | null;
    }>;

    const userPlaylists: SourcePlaylist[] = rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description ?? null,
      artworkPath: r.artwork_path ?? null,
      trackCount: Number(r.track_count ?? 0),
      duration: Number(r.duration ?? 0),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
    const liked = this.getLikedPlaylist();
    return liked ? [liked, ...userPlaylists] : userPlaylists;
  }

  getPlaylistDetail(id: string): { playlist: SourcePlaylist; tracks: SourceTrack[] } | null {
    if (id === 'LM' || id === 'VLLM') {
      const playlist = this.getLikedPlaylist();
      if (!playlist) return null;
      return { playlist, tracks: this.getLikedTracks() };
    }
    const playlist = this.listPlaylists().find((p) => p.id === id);
    if (!playlist) return null;
    const rows = this.db
      .prepare(
        `SELECT t.* FROM playlist_tracks pt
         JOIN tracks t ON t.id = pt.track_id
         WHERE pt.playlist_id = ?
         ORDER BY pt.position ASC, pt.added_at ASC`,
      )
      .all(id) as unknown as TrackRow[];
    return { playlist, tracks: rows.map(rowToTrack) };
  }

  createPlaylist(title: string, trackIds: string[] = [], description = ''): SourcePlaylist {
    const clean = title.trim() || 'Untitled Playlist';
    const now = Date.now();
    const id = `pl_${createHash('sha1').update(`${clean}:${now}:${Math.random()}`).digest('hex').slice(0, 12)}`;
    this.db
      .prepare('INSERT INTO playlists (id, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, clean, description.trim() || null, now, now);
    if (trackIds.length > 0) {
      this.addToPlaylist(id, trackIds);
    }
    return this.listPlaylists().find((p) => p.id === id)!;
  }

  addToPlaylist(playlistId: string, trackIds: string[]): void {
    if (!trackIds.length) return;
    if (playlistId === 'LM' || playlistId === 'VLLM') {
      for (const trackId of trackIds) {
        if (trackId) this.setTrackLiked(trackId, true);
      }
      return;
    }
    const now = Date.now();
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(position), -1) as max_pos FROM playlist_tracks WHERE playlist_id = ?')
      .get(playlistId) as { max_pos: number } | undefined;
    let pos = (maxRow?.max_pos ?? -1) + 1;

    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)`,
    );
    this.db.exec('BEGIN');
    try {
      for (const trackId of trackIds) {
        if (!trackId) continue;
        stmt.run(playlistId, trackId, pos++, now);
      }
      this.db.prepare('UPDATE playlists SET updated_at = ? WHERE id = ?').run(now, playlistId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  removeFromPlaylist(playlistId: string, trackId: string): boolean {
    if (playlistId === 'LM' || playlistId === 'VLLM') {
      this.setTrackLiked(trackId, false);
      return true;
    }
    const info = this.db
      .prepare('DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?')
      .run(playlistId, trackId);
    if (Number(info.changes ?? 0) > 0) {
      this.db.prepare('UPDATE playlists SET updated_at = ? WHERE id = ?').run(Date.now(), playlistId);
      return true;
    }
    return false;
  }

  deletePlaylist(playlistId: string): boolean {
    if (playlistId === 'LM' || playlistId === 'VLLM') return false;
    this.db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(playlistId);
    const info = this.db.prepare('DELETE FROM playlists WHERE id = ?').run(playlistId);
    return Number(info.changes ?? 0) > 0;
  }

  // ---- Recently Played ---------------------------------------------------------

  recordPlay(trackId: string): void {
    if (!trackId) return;
    this.db
      .prepare(
        `INSERT INTO recently_played (track_id, played_at) VALUES (?, ?)
         ON CONFLICT(track_id) DO UPDATE SET played_at = excluded.played_at`,
      )
      .run(trackId, Date.now());
  }

  getRecentlyPlayed(limit = 30): SourceTrack[] {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM recently_played rp
         JOIN tracks t ON t.id = rp.track_id
         WHERE ${this.activeSourceClause}
         ORDER BY rp.played_at DESC
         LIMIT ?`,
      )
      .all(Math.max(1, limit)) as unknown as TrackRow[];
    return rows.map(rowToTrack);
  }

  saveTrackAudioFeatures(
    trackId: string,
    bpm: number | null,
    bpmConfidence: number | null = null,
    extra: Partial<Omit<TrackAudioFeatures, 'trackId' | 'bpm' | 'bpmConfidence'>> = {},
  ): void {
    const cleanBpm = bpm !== null && Number.isFinite(bpm) && bpm > 0 ? Math.round(bpm * 10) / 10 : null;
    const cleanConf =
      bpmConfidence !== null && Number.isFinite(bpmConfidence) ? Math.max(0, Math.min(1, bpmConfidence)) : null;
    const cleanNum = (v: number | null | undefined): number | null =>
      v !== undefined && v !== null && Number.isFinite(v) ? v : null;
    const cleanInt = (v: number | null | undefined): number | null =>
      v !== undefined && v !== null && Number.isFinite(v) ? Math.round(v) : null;
    const source = extra.source ?? 'essentia';
    this.db
      .prepare(
        `INSERT INTO track_audio_features (
           track_id, bpm, bpm_confidence, musical_key, key_num, mode,
           energy, danceability, valence, loudness, time_signature,
           audiometa_id, source, analyzed_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(track_id) DO UPDATE SET
           bpm = COALESCE(excluded.bpm, track_audio_features.bpm),
           bpm_confidence = COALESCE(excluded.bpm_confidence, track_audio_features.bpm_confidence),
           musical_key = COALESCE(excluded.musical_key, track_audio_features.musical_key),
           key_num = COALESCE(excluded.key_num, track_audio_features.key_num),
           mode = COALESCE(excluded.mode, track_audio_features.mode),
           energy = COALESCE(excluded.energy, track_audio_features.energy),
           danceability = COALESCE(excluded.danceability, track_audio_features.danceability),
           valence = COALESCE(excluded.valence, track_audio_features.valence),
           loudness = COALESCE(excluded.loudness, track_audio_features.loudness),
           time_signature = COALESCE(excluded.time_signature, track_audio_features.time_signature),
           audiometa_id = COALESCE(excluded.audiometa_id, track_audio_features.audiometa_id),
           source = COALESCE(excluded.source, track_audio_features.source),
           analyzed_at = excluded.analyzed_at`,
      )
      .run(
        trackId,
        cleanBpm,
        cleanConf,
        extra.musicalKey ?? null,
        cleanInt(extra.keyNum),
        cleanInt(extra.mode),
        cleanNum(extra.energy),
        cleanNum(extra.danceability),
        cleanNum(extra.valence),
        cleanNum(extra.loudness),
        cleanInt(extra.timeSignature),
        extra.audiometaId ?? null,
        source,
        extra.analyzedAt ?? Date.now(),
      );
  }

  getTrackAudioFeatures(trackId: string): TrackAudioFeatures | null {
    const row = this.db
      .prepare(
        `SELECT track_id, bpm, bpm_confidence, musical_key, key_num, mode,
                energy, danceability, valence, loudness, time_signature,
                audiometa_id, source, analyzed_at
         FROM track_audio_features WHERE track_id = ?`,
      )
      .get(trackId) as
      | {
          track_id: string;
          bpm: number | null;
          bpm_confidence: number | null;
          musical_key: string | null;
          key_num: number | null;
          mode: number | null;
          energy: number | null;
          danceability: number | null;
          valence: number | null;
          loudness: number | null;
          time_signature: number | null;
          audiometa_id: string | null;
          source: 'audiometa' | 'essentia' | null;
          analyzed_at: number | null;
        }
      | undefined;
    if (!row) return null;
    return {
      trackId: row.track_id,
      bpm: row.bpm,
      bpmConfidence: row.bpm_confidence,
      musicalKey: row.musical_key,
      keyNum: row.key_num,
      mode: row.mode,
      energy: row.energy,
      danceability: row.danceability,
      valence: row.valence,
      loudness: row.loudness,
      timeSignature: row.time_signature,
      audiometaId: row.audiometa_id,
      source: row.source,
      analyzedAt: row.analyzed_at,
    };
  }

  getAudiometaApiKey(): string {
    const val = this.getSetting<string>('audiometa_api_key');
    return typeof val === 'string' ? val.trim() : '';
  }

  setAudiometaApiKey(apiKey: string): void {
    this.setSetting('audiometa_api_key', apiKey.trim());
  }

  getAudiometaMiss(cacheKey: string, ttlMs = 14 * 24 * 60 * 60 * 1000): boolean {
    const row = this.db
      .prepare('SELECT checked_at FROM audiometa_miss_cache WHERE cache_key = ?')
      .get(cacheKey) as { checked_at: number } | undefined;
    if (!row) return false;
    if (Date.now() - row.checked_at > ttlMs) {
      this.db.prepare('DELETE FROM audiometa_miss_cache WHERE cache_key = ?').run(cacheKey);
      return false;
    }
    return true;
  }

  setAudiometaMiss(cacheKey: string, kind: 'album' | 'track'): void {
    this.db
      .prepare(
        `INSERT INTO audiometa_miss_cache (cache_key, kind, checked_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET kind = excluded.kind, checked_at = excluded.checked_at`,
      )
      .run(cacheKey, kind, Date.now());
  }

  clearAudiometaCache(): { clearedMisses: number; clearedFeatures: number } {
    const m = this.db.prepare('DELETE FROM audiometa_miss_cache').run();
    const f = this.db.prepare("DELETE FROM track_audio_features WHERE source = 'audiometa'").run();
    return {
      clearedMisses: Number(m.changes ?? 0),
      clearedFeatures: Number(f.changes ?? 0),
    };
  }

  updateTrackDurationOnly(trackId: string, duration: number, bitrate?: number | null): boolean {
    if (!Number.isFinite(duration) || duration <= 1 || duration >= 7200) return false;
    const info =
      bitrate !== undefined && bitrate !== null
        ? this.db
            .prepare(
              `UPDATE tracks
               SET duration = ?, bitrate = ?, duration_verified = 1, verified_size = size, verified_modtime = CAST(modified_at AS TEXT)
               WHERE id = ?`,
            )
            .run(duration, bitrate, trackId)
        : this.db
            .prepare(
              `UPDATE tracks
               SET duration = ?, duration_verified = 1, verified_size = size, verified_modtime = CAST(modified_at AS TEXT)
               WHERE id = ?`,
            )
            .run(duration, trackId);
    if (Number(info.changes ?? 0) > 0) {
      this.rebuildAlbums();
      return true;
    }
    return false;
  }

  getAutoplayRecommendations(
    seedTrackId: string,
    excludeTrackIds: string[] = [],
    limit = 12,
    options: { jitter?: number } = {},
  ): SourceTrack[] {
    const seed = this.getTrackById(seedTrackId);
    const excludeSet = new Set<string>([seedTrackId, ...excludeTrackIds].filter(Boolean));
    const recentRows = this.db
      .prepare('SELECT track_id FROM recently_played ORDER BY played_at DESC LIMIT 25')
      .all() as unknown as Array<{ track_id: string }>;
    const recentSet = new Set(recentRows.map((r) => r.track_id));

    const allRows = this.db
      .prepare(`SELECT * FROM tracks WHERE ${this.activeSourceClause}`)
      .all() as unknown as TrackRow[];
    const available = allRows.filter((r) => !excludeSet.has(r.id));
    if (available.length === 0) return [];

    const nonRecent = available.filter((r) => !recentSet.has(r.id));
    const pool = nonRecent.length >= limit ? nonRecent : [...nonRecent, ...available.filter((r) => recentSet.has(r.id))];

    const featureRows = this.db
      .prepare('SELECT track_id, bpm, bpm_confidence, key_num, mode, energy FROM track_audio_features')
      .all() as unknown as Array<{
      track_id: string;
      bpm: number | null;
      bpm_confidence: number | null;
      key_num: number | null;
      mode: number | null;
      energy: number | null;
    }>;
    const featuresById = new Map(
      featureRows.map((f) => [
        f.track_id,
        {
          bpm: f.bpm,
          confidence: f.bpm_confidence,
          keyNum: f.key_num,
          mode: f.mode,
          energy: f.energy,
        },
      ]),
    );

    const seedFeat = featuresById.get(seedTrackId);
    const seedBpm = seedFeat?.bpm ?? null;
    const seedKeyNum = seedFeat?.keyNum ?? null;
    const seedMode = seedFeat?.mode ?? null;
    const seedEnergy = seedFeat?.energy ?? null;
    const seedGenre = seed?.genre?.trim().toLowerCase() || '';
    const seedAlbumArtist = seed?.albumArtist?.trim().toLowerCase() || '';
    const seedArtist = seed?.artist?.trim().toLowerCase() || '';
    const seedComposer = seed?.composer?.trim().toLowerCase() || '';
    const seedAlbum = seed?.album?.trim().toLowerCase() || '';
    const seedYear = seed?.year ?? null;
    const jitterMax = options.jitter ?? 5;

    const scored = pool.map((row) => {
      let score = 0;
      const feat = featuresById.get(row.id);
      const candBpm = feat?.bpm ?? null;
      let bpmDiff = Number.POSITIVE_INFINITY;

      if (seedBpm && candBpm && candBpm > 0) {
        const directDiff = Math.abs(candBpm - seedBpm);
        const halfDiff = Math.abs(candBpm - seedBpm * 0.5);
        const doubleDiff = Math.abs(candBpm - seedBpm * 2);
        const harmonicDiff = Math.min(halfDiff, doubleDiff);
        bpmDiff = Math.min(directDiff, harmonicDiff);

        if (directDiff <= 3) {
          score += 18;
        } else if (directDiff <= 8) {
          score += 12;
        } else if (harmonicDiff <= 5) {
          score += 10;
        } else if (directDiff <= 15) {
          score += 5;
        }
        if (feat?.confidence != null) {
          score += feat.confidence * 2;
        }
      }

      const rGenre = row.genre?.trim().toLowerCase() || '';
      const rAlbumArtist = row.album_artist?.trim().toLowerCase() || '';
      const rArtist = row.artist?.trim().toLowerCase() || '';
      const rComposer = row.composer?.trim().toLowerCase() || '';
      const rAlbum = row.album?.trim().toLowerCase() || '';

      if (seedGenre && rGenre && rGenre === seedGenre) score += 35;
      if (
        (seedAlbumArtist && (rAlbumArtist === seedAlbumArtist || rArtist === seedAlbumArtist)) ||
        (seedArtist && (rArtist === seedArtist || rAlbumArtist === seedArtist))
      ) {
        score += 28;
      }
      if (seedComposer && rComposer && rComposer === seedComposer) score += 20;
      if (seedYear && row.year && Math.abs(row.year - seedYear) <= 5) {
        score += Math.max(5, 15 - Math.abs(row.year - seedYear) * 2);
      }

      if (seedAlbum && rAlbum && rAlbum === seedAlbum) {
        score -= 35;
      }

      if (
        seedKeyNum !== null &&
        seedMode !== null &&
        feat?.keyNum !== null &&
        feat?.keyNum !== undefined &&
        feat?.mode !== null &&
        feat?.mode !== undefined
      ) {
        if (feat.keyNum === seedKeyNum && feat.mode === seedMode) {
          score += 6;
        } else if (
          (seedMode === 1 && feat.mode === 0 && (seedKeyNum + 9) % 12 === feat.keyNum) ||
          (seedMode === 0 && feat.mode === 1 && (feat.keyNum + 9) % 12 === seedKeyNum)
        ) {
          // Relative major/minor (e.g., C major <-> A minor)
          score += 4;
        } else if (
          feat.mode === seedMode &&
          ((seedKeyNum + 7) % 12 === feat.keyNum || (seedKeyNum + 5) % 12 === feat.keyNum)
        ) {
          // Adjacent fifth on the circle of fifths
          score += 3;
        }
      }

      if (seedEnergy !== null && feat?.energy !== null && feat?.energy !== undefined) {
        const energyDiff = Math.abs(seedEnergy - feat.energy);
        if (energyDiff <= 0.15) score += 4;
        else if (energyDiff <= 0.3) score += 2;
      }

      if (jitterMax > 0) {
        score += Math.random() * jitterMax;
      }

      return { row, score, bpmDiff, albumKey: rAlbum || row.id };
    });

    scored.sort((a, b) => b.score - a.score);

    // Cap consecutive/total picks per album (max 2) when enough variety exists
    const targetCount = Math.max(1, limit);
    const albumCounts = new Map<string, number>();
    const picked: typeof scored = [];
    const deferred: typeof scored = [];

    for (const item of scored) {
      const cnt = albumCounts.get(item.albumKey) ?? 0;
      if (cnt < 2) {
        albumCounts.set(item.albumKey, cnt + 1);
        picked.push(item);
        if (picked.length >= targetCount) break;
      } else {
        deferred.push(item);
      }
    }

    if (picked.length < targetCount) {
      for (const item of deferred) {
        picked.push(item);
        if (picked.length >= targetCount) break;
      }
    }

    return picked.map((p) => rowToTrack(p.row));
  }

  rebuildLibraryCache(): { preservedLocked: number; clearedUnlocked: number } {
    this.db.exec('BEGIN');
    try {
      const lockedRow = this.db
        .prepare(
          `SELECT COUNT(*) as cnt FROM tracks
           WHERE metadata_locked = 1
              OR tag_sync_status = 'pending'
              OR id IN (SELECT track_id FROM writeback_queue WHERE status IN ('pending', 'in_progress', 'conflict', 'failed'))`,
        )
        .get() as { cnt: number } | undefined;
      const preservedLocked = Number(lockedRow?.cnt ?? 0);

      const delInfo = this.db
        .prepare(
          `DELETE FROM tracks
           WHERE metadata_locked = 0
             AND COALESCE(tag_sync_status, '') != 'pending'
             AND id NOT IN (SELECT track_id FROM writeback_queue WHERE status IN ('pending', 'in_progress', 'conflict', 'failed'))`,
        )
        .run();
      const clearedUnlocked = Number(delInfo.changes ?? 0);

      this.rebuildAlbums();
      this.db.exec('COMMIT');
      return { preservedLocked, clearedUnlocked };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- Persistent Tag Writeback Queue -----------------------------------------

  enqueueWritebackBatch(
    items: Array<{ track: SourceTrack; remotePath: string; edits: EditableTrackTags }>,
  ): WritebackJobRecord[] {
    if (items.length === 0) return [];
    const now = Date.now();
    const out: WritebackJobRecord[] = [];
    this.db.exec('BEGIN');
    try {
      this.insertTracksInternal(items.map((i) => i.track));
      this.rebuildAlbums();

      const findPending = this.db.prepare(
        "SELECT id FROM writeback_queue WHERE track_id = ? AND status = 'pending' LIMIT 1",
      );
      const updateExisting = this.db.prepare(
        'UPDATE writeback_queue SET remote_path = ?, payload_json = ?, updated_at = ?, last_error = NULL WHERE id = ?',
      );
      const insertNew = this.db.prepare(
        `INSERT INTO writeback_queue (id, track_id, remote_path, payload_json, status, attempts, last_error, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?)`,
      );

      for (const item of items) {
        const existing = findPending.get(item.track.id) as { id: string } | undefined;
        const payload = JSON.stringify(item.edits);
        if (existing) {
          // Coalesce/debounce multiple edits to the same pending track
          updateExisting.run(item.remotePath, payload, now, existing.id);
          out.push({
            id: existing.id,
            trackId: item.track.id,
            remotePath: item.remotePath,
            status: 'pending',
            attempts: 0,
            lastError: null,
            updatedAt: now,
          });
        } else {
          const id = `wb_${createHash('sha1').update(`${item.track.id}:${now}:${Math.random()}`).digest('hex').slice(0, 14)}`;
          insertNew.run(id, item.track.id, item.remotePath, payload, now);
          out.push({
            id,
            trackId: item.track.id,
            remotePath: item.remotePath,
            status: 'pending',
            attempts: 0,
            lastError: null,
            updatedAt: now,
          });
        }
      }
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  resetInterruptedWritebacks(): number {
    const info = this.db
      .prepare("UPDATE writeback_queue SET status = 'pending', updated_at = ? WHERE status = 'in_progress'")
      .run(Date.now());
    return Number(info.changes ?? 0);
  }

  claimNextPendingWriteback(): { job: WritebackJobRecord; edits: EditableTrackTags } | null {
    this.db.exec('BEGIN');
    try {
      const row = this.db
        .prepare("SELECT * FROM writeback_queue WHERE status = 'pending' ORDER BY updated_at ASC LIMIT 1")
        .get() as
        | {
            id: string;
            track_id: string;
            remote_path: string;
            payload_json: string;
            status: string;
            attempts: number;
            last_error: string | null;
            updated_at: number;
          }
        | undefined;
      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }
      const now = Date.now();
      this.db
        .prepare("UPDATE writeback_queue SET status = 'in_progress', updated_at = ? WHERE id = ?")
        .run(now, row.id);
      this.db.exec('COMMIT');
      let edits: EditableTrackTags = {};
      try {
        edits = JSON.parse(row.payload_json) as EditableTrackTags;
      } catch {
        edits = {};
      }
      return {
        job: {
          id: row.id,
          trackId: row.track_id,
          remotePath: row.remote_path,
          status: 'in_progress',
          attempts: row.attempts,
          lastError: row.last_error,
          updatedAt: now,
        },
        edits,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  updateWritebackJob(
    id: string,
    patch: { status: WritebackJobStatus; attempts?: number; lastError?: string | null },
  ): void {
    const now = Date.now();
    if (patch.attempts !== undefined) {
      this.db
        .prepare('UPDATE writeback_queue SET status = ?, attempts = ?, last_error = ?, updated_at = ? WHERE id = ?')
        .run(patch.status, patch.attempts, patch.lastError ?? null, now, id);
    } else {
      this.db
        .prepare('UPDATE writeback_queue SET status = ?, last_error = ?, updated_at = ? WHERE id = ?')
        .run(patch.status, patch.lastError ?? null, now, id);
    }
  }

  retryFailedWritebacks(): number {
    const info = this.db
      .prepare("UPDATE writeback_queue SET status = 'pending', attempts = 0, last_error = NULL, updated_at = ? WHERE status IN ('failed', 'conflict')")
      .run(Date.now());
    return Number(info.changes ?? 0);
  }

  resolveWritebackConflict(
    jobId: string,
    resolution: 'keep-mine' | 'use-remote',
  ): { trackId: string; source: SourceId } | null {
    const row = this.db
      .prepare('SELECT id, track_id, payload_json FROM writeback_queue WHERE id = ?')
      .get(jobId) as { id: string; track_id: string; payload_json: string } | undefined;
    if (!row) return null;
    const track = this.getTrackById(row.track_id);
    if (!track) return null;

    const now = Date.now();
    if (resolution === 'keep-mine') {
      let edits: Record<string, unknown> = {};
      try {
        edits = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        edits = {};
      }
      edits.__forceOverwrite = true;
      this.db
        .prepare("UPDATE writeback_queue SET status = 'pending', attempts = 0, last_error = NULL, payload_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(edits), now, jobId);
      this.db.prepare("UPDATE tracks SET tag_sync_status = 'pending' WHERE id = ?").run(row.track_id);
    } else {
      this.db
        .prepare("UPDATE writeback_queue SET status = 'synced', last_error = NULL, updated_at = ? WHERE id = ?")
        .run(now, jobId);
      this.db
        .prepare('UPDATE tracks SET metadata_locked = 0, tag_sync_status = NULL, modified_at = NULL WHERE id = ?')
        .run(row.track_id);
    }
    return { trackId: row.track_id, source: track.source };
  }

  getWritebackSummary(limit = 50): WritebackQueueSummary {
    const counts = this.db
      .prepare('SELECT status, COUNT(*) as cnt FROM writeback_queue GROUP BY status')
      .all() as unknown as Array<{ status: string; cnt: number }>;
    const byStatus = new Map(counts.map((c) => [c.status, Number(c.cnt)]));
    const rows = this.db
      .prepare('SELECT * FROM writeback_queue ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as Array<{
      id: string;
      track_id: string;
      remote_path: string;
      status: string;
      attempts: number;
      last_error: string | null;
      updated_at: number;
    }>;
    return {
      pending: byStatus.get('pending') ?? 0,
      inProgress: byStatus.get('in_progress') ?? 0,
      synced: byStatus.get('synced') ?? 0,
      failed: byStatus.get('failed') ?? 0,
      conflict: byStatus.get('conflict') ?? 0,
      jobs: rows.map((r) => ({
        id: r.id,
        trackId: r.track_id,
        remotePath: r.remote_path,
        status: r.status as WritebackJobStatus,
        attempts: r.attempts,
        lastError: r.last_error,
        updatedAt: r.updated_at,
      })),
    };
  }
}
