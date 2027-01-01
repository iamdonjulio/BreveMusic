import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SourceTrack } from '@bitchord/shared/sources';
import { LibraryDatabase } from './db';

const dirs: string[] = [];

function makeTempDb(): LibraryDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'bitchord-lib-test-'));
  dirs.push(dir);
  return new LibraryDatabase(join(dir, 'library.sqlite'), join(dir, 'artwork'));
}

function sampleTrack(overrides: Partial<SourceTrack> = {}): SourceTrack {
  return {
    id: 'trk_1',
    title: 'Airbag',
    artist: 'Radiohead',
    album: 'OK Computer',
    albumArtist: 'Radiohead',
    trackNumber: 1,
    discNumber: 1,
    year: 1997,
    duration: 284,
    format: 'FLAC',
    bitrate: 1020,
    sampleRate: 44100,
    bitDepth: 16,
    artworkPath: null,
    streamUrl: 'http://127.0.0.1:8080/Radiohead/OK%20Computer/01%20Airbag.flac',
    source: 'rclone',
    sourcePath: 'Radiohead/OK Computer/01 Airbag.flac',
    modifiedAt: 1700000000000,
    ...overrides,
  };
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('LibraryDatabase (SQLite)', () => {
  it('indexes tracks, groups albums & artists, and searches locally', () => {
    const db = makeTempDb();
    const artUrl = db.saveArtwork(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg');
    expect(artUrl.startsWith('bitchord-artwork://art/')).toBe(true);

    const filename = artUrl.replace('bitchord-artwork://art/', '');
    expect(existsSync(join(db.artworkDir, filename))).toBe(true);

    db.replaceSourceTracks('rclone', [
      sampleTrack({ id: 't1', title: 'Airbag', trackNumber: 1, artworkPath: artUrl }),
      sampleTrack({
        id: 't2',
        title: 'Paranoid Android',
        trackNumber: 2,
        duration: 383,
        sourcePath: 'Radiohead/OK Computer/02 Paranoid Android.flac',
      }),
    ]);

    expect(db.getTracks().map((t) => t.title)).toEqual(['Airbag', 'Paranoid Android']);

    const albums = db.getAlbums();
    expect(albums).toHaveLength(1);
    expect(albums[0]!.title).toBe('OK Computer');
    expect(albums[0]!.trackCount).toBe(2);
    expect(albums[0]!.artworkPath).toBe(artUrl);

    const albumDetail = db.getAlbumDetail(albums[0]!.id);
    expect(albumDetail?.tracks.map((t) => t.trackNumber)).toEqual([1, 2]);

    const artists = db.getArtists();
    expect(artists).toHaveLength(1);
    expect(artists[0]!.name).toBe('Radiohead');
    expect(artists[0]!.albumCount).toBe(1);
    expect(artists[0]!.trackCount).toBe(2);

    const search = db.searchLibrary('paranoid');
    expect(search.tracks).toHaveLength(1);
    expect(search.tracks[0]!.id).toBe('t2');

    db.close();
  });

  it('persists playback state and source config', () => {
    const db = makeTempDb();
    const track = sampleTrack();
    db.savePlaybackState({
      lastTrackId: track.id,
      queue: [track],
      queueIndex: 0,
      positionSec: 42.5,
      updatedAt: 1700000001000,
    });

    const loaded = db.getPlaybackState();
    expect(loaded?.lastTrackId).toBe(track.id);
    expect(loaded?.positionSec).toBe(42.5);
    expect(loaded?.queue).toHaveLength(1);

    db.saveSourceConfig({
      id: 'rclone',
      name: 'rclone HTTP',
      enabled: true,
      configJson: JSON.stringify({ remote: 'myremote:Music', port: 8080 }),
      lastScannedAt: null,
    });

    const cfg = db.getSourceConfig('rclone');
    expect(cfg?.enabled).toBe(true);
    expect(JSON.parse(cfg!.configJson).remote).toBe('myremote:Music');

    db.close();
  });

  it('applies incremental sync upserts and deletes while preserving unchanged tracks', () => {
    const db = makeTempDb();
    db.replaceSourceTracks('rclone', [
      sampleTrack({ id: 't1', title: 'Airbag', trackNumber: 1, size: 30_000_000 }),
      sampleTrack({
        id: 't2',
        title: 'Paranoid Android',
        trackNumber: 2,
        sourcePath: 'Radiohead/OK Computer/02 Paranoid Android.flac',
        size: 40_000_000,
      }),
    ]);

    const { removedCount } = db.applyIncrementalSync(
      'rclone',
      [
        sampleTrack({
          id: 't3',
          title: 'Subterranean Homesick Alien',
          trackNumber: 3,
          sourcePath: 'Radiohead/OK Computer/03 Subterranean.flac',
          size: 35_000_000,
        }),
      ],
      ['t2'],
    );

    expect(removedCount).toBe(1);
    const remaining = db.getSourceTracks('rclone');
    expect(remaining.map((t) => t.id)).toEqual(['t1', 't3']);
    expect(remaining[0]!.size).toBe(30_000_000);
    expect(remaining[1]!.size).toBe(35_000_000);

    const albums = db.getAlbums();
    expect(albums).toHaveLength(1);
    expect(albums[0]!.trackCount).toBe(2);

    db.close();
  });

  it('returns deduplicated AutoPlay recommendations prioritized by artist/genre, year, and fallback', () => {
    const db = makeTempDb();
    try {
      db.upsertTracks([
        sampleTrack({ id: 'seed', sourcePath: 'a/seed.flac', title: 'Seed', artist: 'A. R. Rahman', albumArtist: 'A. R. Rahman', genre: 'Soundtrack', year: 2016 }),
        sampleTrack({ id: 'same-art', sourcePath: 'a/same-art.flac', title: 'Same Artist', artist: 'A. R. Rahman', albumArtist: 'A. R. Rahman', genre: 'Pop', year: 2005 }),
        sampleTrack({ id: 'same-year', sourcePath: 'a/same-year.flac', title: 'Same Year', artist: 'Other', albumArtist: 'Other', genre: 'Jazz', year: 2015 }),
        sampleTrack({ id: 'excluded', sourcePath: 'a/excluded.flac', title: 'Already Queued', artist: 'A. R. Rahman', albumArtist: 'A. R. Rahman', year: 2016 }),
        sampleTrack({ id: 'recent', sourcePath: 'a/recent.flac', title: 'Recently Played', artist: 'A. R. Rahman', albumArtist: 'A. R. Rahman', genre: 'Soundtrack', year: 2016 }),
      ]);
      db.recordPlay('recent');

      const recs = db.getAutoplayRecommendations('seed', ['excluded'], 2);
      expect(recs.map((r) => r.id)).toEqual(['same-art', 'same-year']);
    } finally {
      db.close();
    }
  });

  it('rebuilds library cache while preserving playlists, likes, play history, and locked/pending tracks', () => {
    const db = makeTempDb();
    try {
      db.upsertTracks([
        sampleTrack({ id: 'unlocked', sourcePath: 'a/unlocked.flac', title: 'Unlocked', metadataLocked: false }),
        sampleTrack({ id: 'locked', sourcePath: 'a/locked.flac', title: 'Locked Edit', metadataLocked: true }),
        sampleTrack({ id: 'pending', sourcePath: 'a/pending.flac', title: 'Pending Sync', metadataLocked: true, tagSyncStatus: 'pending' }),
      ]);
      const pl = db.createPlaylist('Favorites', ['locked']);
      db.setTrackLiked('locked', true);
      db.recordPlay('locked');

      const stats = db.rebuildLibraryCache();
      expect(stats.clearedUnlocked).toBe(1);
      expect(stats.preservedLocked).toBe(2);
      expect(db.getTrackById('unlocked')).toBeNull();
      expect(db.getTrackById('locked')?.title).toBe('Locked Edit');
      expect(db.getTrackById('pending')?.tagSyncStatus).toBe('pending');
      expect(db.getPlaylistDetail(pl.id)?.tracks).toHaveLength(1);
      expect(db.isTrackLiked('locked')).toBe(true);
      expect(db.getRecentlyPlayed()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('preserves tracks with unresolved writeback_queue jobs during rebuildLibraryCache even if tagSyncStatus is null', () => {
    const db = makeTempDb();
    try {
      const wbTrack = sampleTrack({
        id: 'wb_only',
        sourcePath: 'a/wb.flac',
        title: 'Writeback Only',
        metadataLocked: false,
        tagSyncStatus: null,
      });
      const unlocked = sampleTrack({
        id: 'unlocked_2',
        sourcePath: 'a/unlocked2.flac',
        title: 'Unlocked',
        metadataLocked: false,
        tagSyncStatus: null,
      });
      db.upsertTracks([unlocked]);
      db.enqueueWritebackBatch([{ track: wbTrack, remotePath: wbTrack.sourcePath, edits: { title: 'Writeback Only' } }]);

      const stats = db.rebuildLibraryCache();
      expect(stats.clearedUnlocked).toBe(1);
      expect(stats.preservedLocked).toBe(1);
      expect(db.getTrackById('unlocked_2')).toBeNull();
      expect(db.getTrackById('wb_only')?.title).toBe('Writeback Only');
    } finally {
      db.close();
    }
  });

  it('prioritizes metadata-first (genre, artist, era) and uses BPM, key, and energy as tie-breakers', () => {
    const db = makeTempDb();
    try {
      db.upsertTracks([
        sampleTrack({ id: 'seed', sourcePath: 'a/seed.flac', title: 'Seed', album: 'Rockstar', artist: 'A.R. Rahman', albumArtist: 'A.R. Rahman', genre: 'OST', year: 2011 }),
        sampleTrack({ id: 'meta_no_bpm', sourcePath: 'b/1.flac', title: 'Meta No BPM', album: 'Raanjhanaa', artist: 'A.R. Rahman', albumArtist: 'A.R. Rahman', genre: 'OST', year: 2013 }),
        sampleTrack({ id: 'unrelated_exact_bpm', sourcePath: 'c/2.flac', title: 'Unrelated Exact BPM', album: 'Club Hits', artist: 'DJ X', albumArtist: 'DJ X', genre: 'EDM', year: 1995 }),
        sampleTrack({ id: 'tie_with_bpm', sourcePath: 'd/3.flac', title: 'Tie With BPM', album: 'Dil Se', artist: 'Hariharan', albumArtist: 'Hariharan', genre: 'Pop', year: 2000 }),
        sampleTrack({ id: 'tie_no_bpm', sourcePath: 'e/4.flac', title: 'Tie No BPM', album: 'Roja', artist: 'Hariharan', albumArtist: 'Hariharan', genre: 'Pop', year: 2000 }),
        sampleTrack({ id: 'same_album_bpm', sourcePath: 'a/5.flac', title: 'Same Album BPM', album: 'Rockstar', artist: 'Mohit Chauhan', albumArtist: 'Mohit Chauhan', genre: 'OST', year: 2011 }),
      ]);

      db.saveTrackAudioFeatures('seed', 100, 0.9);
      db.saveTrackAudioFeatures('unrelated_exact_bpm', 100, 0.9);
      db.saveTrackAudioFeatures('tie_with_bpm', 100, 0.9);
      db.saveTrackAudioFeatures('same_album_bpm', 100, 0.9);

      const recs = db.getAutoplayRecommendations('seed', [], 6, { jitter: 0 });
      const ids = recs.map((t) => t.id);

      // Metadata-first: same genre + same artist with NO BPM must beat unrelated genre with exact BPM
      expect(ids.indexOf('meta_no_bpm')).toBeGreaterThan(-1);
      expect(ids.indexOf('unrelated_exact_bpm')).toBeGreaterThan(-1);
      expect(ids.indexOf('meta_no_bpm')).toBeLessThan(ids.indexOf('unrelated_exact_bpm'));

      // Tie-breaker: equal metadata (tie_with_bpm vs tie_no_bpm) breaks in favor of matching BPM
      expect(ids.indexOf('tie_with_bpm')).toBeLessThan(ids.indexOf('tie_no_bpm'));

      // Same-album penalty still pushes same_album_bpm below other-album metadata match
      expect(ids.indexOf('meta_no_bpm')).toBeLessThan(ids.indexOf('same_album_bpm'));
    } finally {
      db.close();
    }
  });

  it('updates duration only on metadata-locked tracks without unlocking or overwriting tags', () => {
    const db = makeTempDb();
    try {
      db.upsertTracks([
        sampleTrack({
          id: 'locked_dur',
          sourcePath: 'a/aadhavan.flac',
          title: 'Hasili Fisiliye',
          album: 'Aadhavan',
          duration: 48,
          metadataLocked: true,
        }),
      ]);
      const ok = db.updateTrackDurationOnly('locked_dur', 312.4, 1540);
      expect(ok).toBe(true);
      const updated = db.getTrackById('locked_dur');
      expect(updated?.duration).toBe(312.4);
      expect(updated?.bitrate).toBe(1540);
      expect(updated?.title).toBe('Hasili Fisiliye');
      expect(updated?.album).toBe('Aadhavan');
      expect(updated?.metadataLocked).toBe(true);
    } finally {
      db.close();
    }
  });

  it('normalizes inflated partial-chunk durations in SQLite on startup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'breve-db-dur-'));
    const dbPath = join(dir, 'library.db');
    const artDir = join(dir, 'art');
    const db1 = new LibraryDatabase(dbPath, artDir);
    try {
      db1.upsertTracks([
        sampleTrack({
          id: 'bad_flac',
          sourcePath: 'a/petta.flac',
          format: 'FLAC',
          size: 35_000_000,
          duration: 36252,
        }),
        sampleTrack({
          id: 'bad_wav',
          sourcePath: 'a/master.wav',
          format: 'WAV',
          size: 40_000_044,
          sampleRate: 44100,
          bitDepth: 16,
          duration: 51501,
        }),
        sampleTrack({
          id: 'bad_flac_23m',
          sourcePath: 'a/master23.flac',
          format: 'FLAC',
          size: 30_000_000,
          duration: 1406, // 23:26 (~170 kbps implied for FLAC -> inflated)
        }),
        sampleTrack({
          id: 'bad_flac_null_size',
          sourcePath: 'a/master_null.flac',
          format: 'FLAC',
          size: undefined,
          duration: 11090, // 3:04:50 with missing size
        }),
        sampleTrack({
          id: 'good_flac',
          sourcePath: 'a/powerhouse.flac',
          format: 'FLAC',
          size: 25_000_000,
          duration: 207,
        }),
      ]);
    } finally {
      db1.close();
    }

    const db2 = new LibraryDatabase(dbPath, artDir);
    try {
      expect(db2.getTrackById('bad_flac')?.duration).toBeNull();
      expect(db2.getTrackById('bad_flac_23m')?.duration).toBeNull();
      expect(db2.getTrackById('bad_flac_null_size')?.duration).toBeNull();
      expect(db2.getTrackById('bad_wav')?.duration).toBeNull();
      expect(db2.getTrackById('good_flac')?.duration).toBe(207);
      expect(db2.getTrackById('good_flac')?.durationVerified).toBe(true);
      expect(db2.getTrackById('bad_flac')?.durationVerified).toBe(false);
    } finally {
      db2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears scanned tracks for one source while preserving other sources, playlists, history, and source config', () => {
    const db = makeTempDb();
    try {
      db.saveSourceConfig({
        id: 'rclone',
        name: 'Cloud Music',
        enabled: true,
        configJson: JSON.stringify({ remote: 'myremote:Music', port: 8080 }),
        lastScannedAt: 123456,
      });
      db.upsertTracks([
        sampleTrack({ id: 'rcl_1', source: 'rclone', sourcePath: 'a/1.flac', album: 'Cloud Album' }),
        sampleTrack({ id: 'rcl_2', source: 'rclone', sourcePath: 'a/2.flac', album: 'Cloud Album' }),
        sampleTrack({ id: 'loc_1', source: 'local', sourcePath: 'C:/Music/1.flac', album: 'Local Album' }),
      ]);
      const playlist = db.createPlaylist('Favorites', ['rcl_1', 'loc_1']);
      db.recordPlay('loc_1');

      expect(db.countSourceTracks('rclone')).toBe(2);
      expect(db.countSourceTracks('local')).toBe(1);

      const cleared = db.clearSourceTracks('rclone');
      expect(cleared.removedTracks).toBe(2);
      expect(cleared.removedIds.sort()).toEqual(['rcl_1', 'rcl_2']);
      expect(db.countSourceTracks('rclone')).toBe(0);
      expect(db.countSourceTracks('local')).toBe(1);
      expect(db.getTrackById('loc_1')).not.toBeNull();

      // Preserves source config (only resets lastScannedAt), playlists, and play history
      const srcCfg = db.getSourceConfig('rclone');
      expect(srcCfg?.enabled).toBe(true);
      expect(srcCfg?.lastScannedAt).toBeNull();
      expect(db.getPlaylistDetail(playlist.id)?.tracks.map((t) => t.id)).toEqual(['loc_1']);
      expect(db.getRecentlyPlayed(5).map((t) => t.id)).toEqual(['loc_1']);
    } finally {
      db.close();
    }
  });
});
