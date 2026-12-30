import { describe, expect, it, vi } from 'vitest';
import {
  crawlAndIndexRclone,
  crawlAudioFiles,
  fallbackMetadataFromPath,
  parseDirectoryListing,
} from './indexer';

function makeMinimalWav(sampleRate = 44100, channels = 2, bitDepth = 16, durationSec = 2): Uint8Array {
  const dataSize = sampleRate * channels * (bitDepth / 8) * durationSec;
  const buf = new ArrayBuffer(44);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * (bitDepth / 8), true);
  view.setUint16(32, channels * (bitDepth / 8), true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  return new Uint8Array(buf);
}

describe('rclone directory crawler & fallback tag parser', () => {
  it('parses directory listing hrefs while filtering parent/query/external links', () => {
    const html = `
      <a href="../">../</a>
      <a href="?sort=name">Sort</a>
      <a href="https://example.com/">External</a>
      <a href="Radiohead/">Radiohead/</a>
      <a href="01%20Airbag.flac">01 Airbag.flac</a>
      <a href="cover.jpg">cover.jpg</a>
    `;
    expect(parseDirectoryListing(html)).toEqual(['Radiohead/', '01%20Airbag.flac', 'cover.jpg']);
  });

  it('extracts fallback tags from folder and filename conventions', () => {
    expect(fallbackMetadataFromPath('Radiohead/OK Computer (1997)/01 - Airbag.wav')).toEqual({
      title: 'Airbag',
      artist: 'Radiohead',
      album: 'OK Computer',
      trackNumber: 1,
      year: 1997,
    });

    expect(fallbackMetadataFromPath('Singles/02. Untitled Demo.aif')).toEqual({
      title: 'Untitled Demo',
      artist: 'Unknown Artist',
      album: 'Singles',
      trackNumber: 2,
      year: null,
    });

    expect(fallbackMetadataFromPath('1. Karale Nin Kai.flac', 'Devadoothan DFLAC')).toEqual({
      title: 'Karale Nin Kai',
      artist: 'Unknown Artist',
      album: 'Devadoothan DFLAC',
      trackNumber: 1,
      year: null,
    });
  });

  it('crawls nested directories and indexes WAV headers via HTTP Range requests', async () => {
    const wavHeader = makeMinimalWav(96000, 2, 24, 3);
    const totalSize = 96000 * 2 * 3 * 3 + 44;
    const rangeHeadersSeen: string[] = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:8080/') {
        return new Response('<a href="Artist%20A/">Artist A/</a><a href="notes.txt">notes.txt</a>', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8080/Artist%20A/') {
        return new Response('<a href="Album%20One%20(2022)/">Album One (2022)/</a>', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8080/Artist%20A/Album%20One%20(2022)/') {
        return new Response('<a href="01%20-%20Test%20Track.wav">01 - Test Track.wav</a>', { status: 200 });
      }
      if (url === 'http://127.0.0.1:8080/Artist%20A/Album%20One%20(2022)/01%20-%20Test%20Track.wav') {
        const headers = new Headers(init?.headers);
        rangeHeadersSeen.push(headers.get('Range') ?? '');
        return new Response(wavHeader.buffer as ArrayBuffer, {
          status: 206,
          headers: {
            'Content-Range': `bytes 0-${wavHeader.byteLength - 1}/${totalSize}`,
            'Last-Modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
          },
        });
      }
      return new Response('Not found', { status: 404 });
    });

    const crawled = await crawlAudioFiles('http://127.0.0.1:8080', mockFetch as unknown as typeof fetch);
    expect(crawled).toHaveLength(1);
    expect(crawled[0]!.relativePath).toBe('Artist A/Album One (2022)/01 - Test Track.wav');

    const { tracks, result } = await crawlAndIndexRclone({
      baseUrl: 'http://127.0.0.1:8080',
      db: { saveArtwork: () => 'bitchord-artwork://art/none.jpg' },
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    expect(result.indexedCount).toBe(1);
    expect(result.errors).toEqual([]);
    expect(rangeHeadersSeen[0]).toMatch(/^bytes=0-/);
    expect(tracks[0]).toMatchObject({
      title: 'Test Track',
      artist: 'Artist A',
      album: 'Album One',
      trackNumber: 1,
      year: 2022,
      format: 'WAV',
      sampleRate: 96000,
      bitDepth: 24,
      source: 'rclone',
    });
    expect(tracks[0]!.duration).toBeGreaterThan(2.9);
    // 96 kHz * 2 ch * 24-bit = 4608 kbps
    expect(tracks[0]!.bitrate).toBeGreaterThan(4500);
    expect(tracks[0]!.bitrate).toBeLessThan(4700);
  });
});
