import { describe, expect, it, vi } from 'vitest';
import type { SourceAlbum, SourceArtist, SourceTrack } from '@bitchord/shared/sources';
import { sourceAlbumToMusicItem, sourceArtistToMusicItem, sourceTrackToUiTrack } from './sourceAdapter';

const sampleSourceTrack: SourceTrack = {
  id: 'trk_1',
  title: 'Everything In Its Right Place',
  artist: 'Radiohead',
  album: 'Kid A',
  albumArtist: 'Radiohead',
  trackNumber: 1,
  discNumber: 1,
  year: 2000,
  duration: 251,
  format: 'FLAC',
  bitrate: 980,
  sampleRate: 44100,
  bitDepth: 16,
  artworkPath: 'bitchord-artwork://art/abc.jpg',
  streamUrl: 'http://127.0.0.1:8080/Radiohead/Kid%20A/01.flac',
  source: 'rclone',
  sourcePath: 'Radiohead/Kid A/01.flac',
  modifiedAt: 1700000000000,
};

describe('sourceAdapter', () => {
  it('maps SourceTrack, SourceAlbum, and SourceArtist to UI models', () => {
    const uiTrack = sourceTrackToUiTrack(sampleSourceTrack);
    expect(uiTrack.videoId).toBe('trk_1');
    expect(uiTrack.title).toBe('Everything In Its Right Place');
    expect(uiTrack.artists[0]?.name).toBe('Radiohead');
    expect(uiTrack.plays).toBe('FLAC · 16-bit / 44.1 kHz');

    const album: SourceAlbum = {
      id: 'alb_1',
      title: 'Kid A',
      artist: 'Radiohead',
      year: 2000,
      artworkPath: 'bitchord-artwork://art/abc.jpg',
      trackCount: 10,
      duration: 2980,
      source: 'rclone',
    };
    const albumItem = sourceAlbumToMusicItem(album);
    expect(albumItem.kind).toBe('album');
    expect(albumItem.subtitle).toBe('Radiohead • 2000');

    const artist: SourceArtist = {
      id: 'art_1',
      name: 'Radiohead',
      artworkPath: null,
      albumCount: 1,
      trackCount: 10,
    };
    const artistItem = sourceArtistToMusicItem(artist);
    expect(artistItem.kind).toBe('artist');
    expect(artistItem.subtitle).toBe('1 album · 10 songs');
  });

  it('fetchHome returns empty shelves gracefully when desktop library is absent', async () => {
    vi.resetModules();
    const { fetchHome } = await import('./api');
    const home = await fetchHome();
    expect(home.data).toEqual([]);
    expect(home.next).toBeNull();
  });
});
