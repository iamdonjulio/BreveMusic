import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  DownloadListItem,
  DownloadRecord,
  DownloadStatus,
  SourceAlbum,
  SourceArtist,
  SourceConfigRecord,
  SourceId,
  SourcePlaybackState,
  SourceTrack,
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
  duration: number;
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
  lyrics: string | null;
  metadata_locked: number;
  custom_cover_path: string | null;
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

function stableAlbumId(source: SourceId, albumArtist: string, album: string): string {
  const key = `${source}::${albumArtist.trim().toLowerCase()}::${album.trim().toLowerCase()}`;
  return `alb_${createHash('sha1').update(key).digest('hex').slice(0, 16)}`;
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
    duration: row.duration,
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
    lyrics: row.lyrics ?? null,
    metadataLocked: Boolean(row.metadata_locked),
    customCoverPath: row.custom_cover_path ?? null,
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

  constructor(dbPath: string, artworkDir: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    mkdirSync(artworkDir, { recursive: true });
    this.artworkDir = artworkDir;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.migrate();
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
        duration REAL NOT NULL,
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
    `);

    const cols = this.db.prepare('PRAGMA table_info(tracks)').all() as unknown as Array<{ name: string }>;
    const existingCols = new Set(cols.map((c) => c.name));
    const additions: Array<[string, string]> = [
      ['size', 'INTEGER'],
      ['genre', 'TEXT'],
      ['label', 'TEXT'],
      ['copyright', 'TEXT'],
      ['isrc', 'TEXT'],
      ['lyrics', 'TEXT'],
      ['metadata_locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['custom_cover_path', 'TEXT'],
    ];
    for (const [col, def] of additions) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE tracks ADD COLUMN ${col} ${def}`);
      }
    }

    this.migrateLegacyRcloneSource();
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
        duration, format, bitrate, sample_rate, bit_depth, artwork_path,
        stream_url, source, source_path, size, modified_at,
        genre, label, copyright, isrc, lyrics, metadata_locked, custom_cover_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.title ELSE excluded.title END,
        artist = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.artist ELSE excluded.artist END,
        album = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.album ELSE excluded.album END,
        album_artist = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.album_artist ELSE excluded.album_artist END,
        track_number = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.track_number ELSE excluded.track_number END,
        disc_number = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.disc_number ELSE excluded.disc_number END,
        year = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.year ELSE excluded.year END,
        genre = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.genre ELSE excluded.genre END,
        label = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.label ELSE excluded.label END,
        copyright = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.copyright ELSE excluded.copyright END,
        isrc = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.isrc ELSE excluded.isrc END,
        lyrics = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.lyrics ELSE excluded.lyrics END,
        artwork_path = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.artwork_path ELSE excluded.artwork_path END,
        custom_cover_path = CASE WHEN tracks.metadata_locked = 1 AND excluded.metadata_locked = 0 THEN tracks.custom_cover_path ELSE excluded.custom_cover_path END,
        metadata_locked = CASE WHEN tracks.metadata_locked = 1 OR excluded.metadata_locked = 1 THEN 1 ELSE 0 END,
        duration = excluded.duration,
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
      stmt.run(
        t.id,
        t.title,
        t.artist,
        t.album,
        t.albumArtist,
        t.trackNumber,
        t.discNumber,
        t.year,
        t.duration,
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
        t.lyrics ?? null,
        t.metadataLocked ? 1 : 0,
        t.customCoverPath ?? null,
      );
    }
  }

  private rebuildAlbums(): void {
    this.db.exec('DELETE FROM albums');
    const rows = this.db
      .prepare('SELECT * FROM tracks ORDER BY album_artist ASC, album ASC, disc_number ASC, track_number ASC, title ASC')
      .all() as unknown as TrackRow[];

    const groups = new Map<string, SourceAlbum>();
    for (const row of rows) {
      const albumArtist = row.album_artist || row.artist || 'Unknown Artist';
      const albumTitle = row.album || 'Unknown Album';
      const id = stableAlbumId(row.source, albumArtist, albumTitle);
      const existing = groups.get(id);
      if (existing) {
        existing.trackCount += 1;
        existing.duration += row.duration;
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
          duration: row.duration,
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
      .prepare('SELECT * FROM tracks ORDER BY artist ASC, album ASC, disc_number ASC, track_number ASC, title ASC LIMIT ? OFFSET ?')
      .all(limit, offset) as unknown as TrackRow[];
    return rows.map(rowToTrack);
  }

  getTrackById(id: string): SourceTrack | null {
    const row = this.db.prepare('SELECT * FROM tracks WHERE id = ?').get(id) as unknown as TrackRow | undefined;
    return row ? rowToTrack(row) : null;
  }

  getAlbums(): SourceAlbum[] {
    const rows = this.db.prepare('SELECT * FROM albums ORDER BY title ASC, artist ASC').all() as unknown as AlbumRow[];
    return rows.map(rowToAlbum);
  }

  getAlbumDetail(albumId: string): AlbumDetail | null {
    const albumRow = this.db.prepare('SELECT * FROM albums WHERE id = ?').get(albumId) as unknown as AlbumRow | undefined;
    if (!albumRow) return null;
    const album = rowToAlbum(albumRow);
    const trackRows = this.db
      .prepare(
        `SELECT * FROM tracks
         WHERE source = ? AND lower(trim(album)) = lower(trim(?))
           AND lower(trim(COALESCE(NULLIF(album_artist, ''), artist))) = lower(trim(?))
         ORDER BY disc_number ASC, track_number ASC, title ASC`,
      )
      .all(album.source, album.title, album.artist) as unknown as TrackRow[];
    return { album, tracks: trackRows.map(rowToTrack) };
  }

  getArtists(): SourceArtist[] {
    const albumRows = this.db.prepare('SELECT * FROM albums').all() as unknown as AlbumRow[];
    const trackRows = this.db.prepare('SELECT * FROM tracks').all() as unknown as TrackRow[];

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
    const match = artists.find((a) => a.id === idOrName || a.name.toLowerCase() === idOrName.toLowerCase());
    if (!match) return null;

    const albums = this.db
      .prepare('SELECT * FROM albums WHERE lower(trim(artist)) = lower(trim(?)) ORDER BY year DESC, title ASC')
      .all(match.name) as unknown as AlbumRow[];

    const tracks = this.db
      .prepare(
        `SELECT * FROM tracks
         WHERE lower(trim(album_artist)) = lower(trim(?)) OR lower(trim(artist)) = lower(trim(?))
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
         WHERE title LIKE ? COLLATE NOCASE
            OR artist LIKE ? COLLATE NOCASE
            OR album LIKE ? COLLATE NOCASE
         ORDER BY title ASC
         LIMIT 100`,
      )
      .all(like, like, like) as unknown as TrackRow[];

    const albumRows = this.db
      .prepare(
        `SELECT * FROM albums
         WHERE title LIKE ? COLLATE NOCASE
            OR artist LIKE ? COLLATE NOCASE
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
}
