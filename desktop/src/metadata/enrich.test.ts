import { afterEach, describe, expect, it, vi } from 'vitest';
import { enrichTrackMetadata } from './enrich';

describe('multi-provider album enrichment (enrichTrackMetadata)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps iTunes album candidates and fetches iTunes tracklist via lookup', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('itunes.apple.com/search')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                collectionId: 12345,
                collectionName: 'Rockstar',
                artistName: 'A.R. Rahman',
                releaseDate: '2011-10-01T07:00:00Z',
                primaryGenreName: 'Soundtrack',
                trackCount: 14,
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('itunes.apple.com/lookup')) {
        return new Response(
          JSON.stringify({
            results: [
              { wrapperType: 'collection', collectionId: 12345 },
              {
                wrapperType: 'track',
                trackName: 'Kun Faya Kun',
                artistName: 'A.R. Rahman, Javed Ali',
                trackNumber: 2,
                discNumber: 1,
                trackTimeMillis: 472000,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const searchRes = await enrichTrackMetadata({
      title: '',
      album: 'Rockstar',
      artist: 'A.R. Rahman',
      provider: 'itunes',
    });

    expect(searchRes.matched).toBe(true);
    expect(searchRes.candidates?.[0]).toMatchObject({
      id: 'itunes:12345',
      source: 'itunes',
      title: 'Rockstar',
      artist: 'A.R. Rahman',
      year: '2011',
      genre: 'Soundtrack',
    });

    const detailRes = await enrichTrackMetadata({
      title: '',
      album: 'Rockstar',
      artist: 'A.R. Rahman',
      releaseId: 'itunes:12345',
      includeTracks: true,
      needArtwork: false,
      needLyrics: false,
    });

    expect(detailRes.matched).toBe(true);
    expect(detailRes.source).toBe('iTunes');
    expect(detailRes.tracks).toEqual([
      {
        trackNumber: 2,
        discNumber: 1,
        title: 'Kun Faya Kun',
        artist: 'A.R. Rahman, Javed Ali',
        isrc: null,
        durationSec: 472,
      },
    ]);
  });

  it('maps Deezer album candidates and fetches Deezer tracklist with ISRC', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('api.deezer.com/search/album')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 9988,
                title: 'Dil Se',
                artist: { name: 'A.R. Rahman' },
                cover_medium: 'https://cdn-images.dzcdn.net/images/cover/med.jpg',
                cover_xl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
                nb_tracks: 6,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('api.deezer.com/album/9988/tracks')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                title: 'Chaiyya Chaiyya',
                track_position: 1,
                disk_number: 1,
                duration: 410,
                isrc: 'INS179800001',
                artist: { name: 'Sukhwinder Singh' },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const searchRes = await enrichTrackMetadata({
      title: '',
      album: 'Dil Se',
      artist: 'A.R. Rahman',
      provider: 'deezer',
    });

    expect(searchRes.matched).toBe(true);
    expect(searchRes.candidates?.[0]).toMatchObject({
      id: 'deezer:9988',
      source: 'deezer',
      title: 'Dil Se',
      artist: 'A.R. Rahman',
    });

    const detailRes = await enrichTrackMetadata({
      title: '',
      album: 'Dil Se',
      artist: 'A.R. Rahman',
      releaseId: 'deezer:9988',
      includeTracks: true,
      needArtwork: false,
      needLyrics: false,
    });

    expect(detailRes.matched).toBe(true);
    expect(detailRes.source).toBe('Deezer');
    expect(detailRes.tracks?.[0]).toMatchObject({
      trackNumber: 1,
      title: 'Chaiyya Chaiyya',
      artist: 'Sukhwinder Singh',
      isrc: 'INS179800001',
      durationSec: 410,
    });
  });

  it('makes zero Audiometa requests when no API key is set, and maps Audiometa albums when configured', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('api.audiometa.io/v1/search')) {
        return new Response(
          JSON.stringify({
            albums: [
              {
                id: 'amalb_77',
                title: 'Devadoothan',
                artist: 'Vidyasagar',
                release_date: '2000-12-25',
                genre: 'Soundtrack',
                label: 'Satyam Audios',
                total_tracks: 6,
                artwork_url: 'https://cdn.audiometa.io/art/77.jpg',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('api.audiometa.io/v1/albums/amalb_77/tracks')) {
        return new Response(
          JSON.stringify({
            tracks: [
              {
                id: 'amtrk_1',
                title: 'Karale Nin Kai',
                artist: 'K.J. Yesudas',
                track_number: 1,
                disc_number: 1,
                duration_sec: 312,
                isrc: 'IN0000000001',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // No API key -> zero requests to api.audiometa.io
    const noKeyRes = await enrichTrackMetadata(
      {
        title: '',
        album: 'Devadoothan',
        artist: 'Vidyasagar',
        provider: 'audiometa',
      },
      { audiometaApiKey: '' },
    );
    expect(noKeyRes.matched).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // With API key -> searches and fetches tracklist
    const searchRes = await enrichTrackMetadata(
      {
        title: '',
        album: 'Devadoothan',
        artist: 'Vidyasagar',
        provider: 'audiometa',
      },
      { audiometaApiKey: 'amsk_test' },
    );
    expect(searchRes.matched).toBe(true);
    expect(searchRes.candidates?.[0]).toMatchObject({
      id: 'audiometa:amalb_77',
      source: 'audiometa',
      title: 'Devadoothan',
      artist: 'Vidyasagar',
      year: '2000',
      label: 'Satyam Audios',
    });

    const detailRes = await enrichTrackMetadata(
      {
        title: '',
        album: 'Devadoothan',
        artist: 'Vidyasagar',
        releaseId: 'audiometa:amalb_77',
        includeTracks: true,
        needArtwork: false,
        needLyrics: false,
      },
      { audiometaApiKey: 'amsk_test' },
    );
    expect(detailRes.matched).toBe(true);
    expect(detailRes.source).toBe('Audiometa');
    expect(detailRes.tracks?.[0]).toMatchObject({
      trackNumber: 1,
      title: 'Karale Nin Kai',
      artist: 'K.J. Yesudas',
      isrc: 'IN0000000001',
      durationSec: 312,
    });
  });
});
