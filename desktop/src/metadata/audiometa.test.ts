import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SourceTrack } from '@bitchord/shared/sources';
import { describe, expect, it, vi } from 'vitest';
import { LibraryDatabase } from '../library/db';
import {
  batchEnrichAudiometa,
  isConfidentTrackMatch,
  mapKeyModeToDisplay,
  resolveAudiometaForTrack,
} from './audiometa';

function makeTempDb(): { db: LibraryDatabase; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'breve-am-test-'));
  const db = new LibraryDatabase(join(dir, 'library.db'), join(dir, 'art'));
  return { db, dir };
}

function makeTrack(overrides: Partial<SourceTrack> = {}): SourceTrack {
  return {
    id: 't1',
    title: 'Kun Faya Kun',
    artist: 'A.R. Rahman',
    album: 'Rockstar',
    albumArtist: 'A.R. Rahman',
    trackNumber: 1,
    discNumber: 1,
    year: 2011,
    duration: 472,
    format: 'FLAC',
    bitrate: 1000,
    sampleRate: 44100,
    bitDepth: 16,
    artworkPath: null,
    streamUrl: 'http://127.0.0.1:8080/rockstar/01.flac',
    source: 'rcl_default',
    sourcePath: 'Rockstar/01.flac',
    modifiedAt: 1000,
    ...overrides,
  };
}

describe('audiometa client & key mapping', () => {
  it('makes zero HTTP requests when API key is empty', async () => {
    const { db, dir } = makeTempDb();
    try {
      const track = makeTrack();
      db.upsertTracks([track]);
      const fetchMock = vi.fn();

      const single = await resolveAudiometaForTrack(db, track, '', fetchMock as unknown as typeof fetch);
      const batch = await batchEnrichAudiometa(db, [track], { apiKey: '', fetchFn: fetchMock as unknown as typeof fetch });

      expect(single).toBeNull();
      expect(batch.enriched).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps (key, mode) integers to musical_key display strings', () => {
    expect(mapKeyModeToDisplay(0, 1)).toBe('C');
    expect(mapKeyModeToDisplay(9, 0)).toBe('Am');
    expect(mapKeyModeToDisplay(11, 0)).toBe('Bm');
    expect(mapKeyModeToDisplay(3, 1)).toBe('Eb');
    expect(mapKeyModeToDisplay(null, 1)).toBeNull();
    expect(mapKeyModeToDisplay(0, null)).toBeNull();
  });

  it('rejects duration/title mismatches and respects 14-day negative-miss TTL', async () => {
    const { db, dir } = makeTempDb();
    try {
      const track = makeTrack({ duration: 472 });
      db.upsertTracks([track]);

      expect(
        isConfidentTrackMatch(track, { id: 'am_1', title: 'Kun Faya Kun', artist: 'A.R. Rahman', duration_sec: 470 }),
      ).toBe(true);
      expect(
        isConfidentTrackMatch(track, { id: 'am_2', title: 'Kun Faya Kun (Karaoke)', artist: 'Karaoke Band', duration_sec: 472 }),
      ).toBe(false);
      expect(
        isConfidentTrackMatch(track, { id: 'am_3', title: 'Kun Faya Kun', artist: 'A.R. Rahman', duration_sec: 200 }),
      ).toBe(false);

      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            tracks: [{ id: 'am_bad', title: 'Kun Faya Kun', artist: 'A.R. Rahman', duration_sec: 120 }],
          }),
          { status: 200 },
        ),
      );

      const first = await resolveAudiometaForTrack(db, track, 'amsk_test', fetchMock as unknown as typeof fetch);
      expect(first).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Second call within TTL must skip network completely.
      const second = await resolveAudiometaForTrack(db, track, 'amsk_test', fetchMock as unknown as typeof fetch);
      expect(second).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles 429 rate limits cleanly in batch enrichment without crashing', async () => {
    const { db, dir } = makeTempDb();
    try {
      const tracks = [
        makeTrack({ id: 't1', sourcePath: 'a/1.flac', title: 'Song One', album: 'Unknown Album' }),
        makeTrack({ id: 't2', sourcePath: 'a/2.flac', title: 'Song Two', album: 'Unknown Album' }),
      ];
      db.upsertTracks(tracks);

      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ error: { status: 429, message: 'Too many requests' } }), { status: 429 }),
      );

      const res = await batchEnrichAudiometa(db, tracks, {
        apiKey: 'amsk_test',
        fetchFn: fetchMock as unknown as typeof fetch,
        throttleMs: 0,
      });

      expect(res.rateLimited).toBe(true);
      expect(res.enriched).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives AutoPlay bonus for compatible (key_num, mode) tracks', () => {
    const { db, dir } = makeTempDb();
    try {
      const seed = makeTrack({ id: 'seed', sourcePath: 'a/seed.flac', album: 'Album A', artist: 'Artist A', genre: 'OST', year: 2010 });
      const sameKey = makeTrack({ id: 'same_key', sourcePath: 'b/1.flac', album: 'Album B', artist: 'Artist B', genre: 'Pop', year: 2000 });
      const clashKey = makeTrack({ id: 'clash_key', sourcePath: 'c/2.flac', album: 'Album C', artist: 'Artist C', genre: 'Pop', year: 2000 });
      db.upsertTracks([seed, sameKey, clashKey]);

      db.saveTrackAudioFeatures('seed', 120, 1, { keyNum: 0, mode: 1, musicalKey: 'C', energy: 0.7, source: 'audiometa' });
      db.saveTrackAudioFeatures('same_key', 120, 1, { keyNum: 9, mode: 0, musicalKey: 'Am', energy: 0.7, source: 'audiometa' });
      db.saveTrackAudioFeatures('clash_key', 120, 1, { keyNum: 6, mode: 1, musicalKey: 'F#', energy: 0.2, source: 'audiometa' });

      const recs = db.getAutoplayRecommendations('seed', [], 2, { jitter: 0 });
      expect(recs[0]?.id).toBe('same_key');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
