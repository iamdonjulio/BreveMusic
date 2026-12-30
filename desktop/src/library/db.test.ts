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
});
