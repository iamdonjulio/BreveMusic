// @vitest-environment happy-dom
import type { SourceTrack } from '@bitchord/shared/sources';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSongInfoLookupCache, fetchSongInfo, lookupMusicBrainzMetadata } from './songInfo';
import type { Track } from './types';

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    videoId: 'rcl_abc123',
    title: 'Poove Poove Paalappoove',
    artists: [{ name: 'Vidyasagar', id: null }],
    album: { name: 'Devadoothan', id: null },
    durationSec: 372,
    explicit: false,
    thumbnail: null,
    index: 1,
    plays: null,
    ...overrides,
  };
}

function makeSourceTrack(overrides: Partial<SourceTrack> = {}): SourceTrack {
  return {
    id: 'rcl_abc123',
    title: 'Poove Poove Paalappoove',
    artist: 'Vidyasagar',
    album: 'Devadoothan (Original Motion Picture Soundtrack)',
    albumArtist: 'Vidyasagar',
    trackNumber: 1,
    discNumber: 1,
    year: 2000,
    duration: 372,
    format: 'FLAC',
    bitrate: 1619,
    sampleRate: 48000,
    bitDepth: 24,
    artworkPath: null,
    streamUrl: 'http://127.0.0.1:8080/track.flac',
    source: 'rclone',
    sourcePath: 'Devadoothan/01.flac',
    size: 75_300_000,
    modifiedAt: 1700000000000,
    ...overrides,
  };
}

describe('songInfo metadata & MusicBrainz lookup', () => {
  beforeEach(() => {
    clearSongInfoLookupCache();
    vi.restoreAllMocks();
  });

  it('skips web lookup when local year, album, and artist tags are already present', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const info = await fetchSongInfo('rcl_abc123', makeTrack(), makeSourceTrack({ year: 2000 }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(info.webLookupAttempted).toBe(false);
    expect(info.releaseDate).toBe('2000');
    expect(info.album).toBe('Devadoothan (Original Motion Picture Soundtrack)');
    expect(info.artist).toBe('Vidyasagar');
  });

  it('looks up missing release date via MusicBrainz, caches hits, and falls back gracefully on errors', async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          recordings: [
            {
              title: 'Poove Poove Paalappoove',
              'first-release-date': '2000-12-25',
              'artist-credit': [{ name: 'Vidyasagar' }],
              releases: [{ title: 'Devadoothan', date: '2000-12-25' }],
            },
          ],
        }),
        { status: 200 },
      );
    });

    const first = await lookupMusicBrainzMetadata(
      'Poove Poove Paalappoove',
      'Vidyasagar',
      'Devadoothan',
      mockFetch as unknown as typeof fetch,
    );
    expect(first).toEqual({
      album: 'Devadoothan',
      artist: 'Vidyasagar',
      releaseDate: '2000-12-25',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Second call hits cache with zero extra network calls.
    const second = await lookupMusicBrainzMetadata(
      'Poove Poove Paalappoove',
      'Vidyasagar',
      'Devadoothan',
      mockFetch as unknown as typeof fetch,
    );
    expect(second).toEqual(first);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Network failure degrades gracefully to null.
    clearSongInfoLookupCache();
    const failingFetch = vi.fn(async () => {
      throw new Error('offline');
    });
    const failed = await lookupMusicBrainzMetadata(
      'Offline Song',
      'Artist',
      null,
      failingFetch as unknown as typeof fetch,
    );
    expect(failed).toBeNull();
  });
});
