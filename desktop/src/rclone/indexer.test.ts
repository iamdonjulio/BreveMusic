import { describe, expect, it, vi } from 'vitest';
import {
  buildRcloneLsjsonArgs,
  crawlAndIndexRclone,
  crawlAudioFiles,
  fallbackMetadataFromPath,
  parseDirectoryListing,
  parseRcloneLsjsonOutput,
  stableTrackId,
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

  it('extracts fallback album from immediate folder and keeps Unknown Artist for untagged paths', () => {
    expect(fallbackMetadataFromPath('Radiohead/OK Computer (1997)/01 - Airbag.wav')).toEqual({
      title: 'Airbag',
      artist: 'Unknown Artist',
      album: 'OK Computer',
      trackNumber: 1,
      year: 1997,
    });
    expect(fallbackMetadataFromPath('ACDs/24 [2016-ACDRip-WAV]/01 - Kaalam.wav')).toEqual({
      title: 'Kaalam',
      artist: 'Unknown Artist',
      album: '24 [2016-ACDRip-WAV]',
      trackNumber: 1,
      year: null,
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
      artist: 'Unknown Artist',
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

  it('builds lsjson args and parses Path/Size/ModTime entries', () => {
    expect(buildRcloneLsjsonArgs({ remote: 'myremote:Music', configPath: 'C:\\rclone.conf' })).toEqual([
      'lsjson',
      '-R',
      '--files-only',
      'myremote:Music',
      '--config',
      'C:\\rclone.conf',
    ]);

    const files = parseRcloneLsjsonOutput(
      JSON.stringify([
        { Path: 'Album/01 Track.flac', Size: 42000000, ModTime: '2025-02-01T10:00:00Z', IsDir: false },
        { Path: 'Album/cover.jpg', Size: 120000, ModTime: '2025-02-01T10:00:00Z', IsDir: false },
        { Path: 'Album', Size: -1, ModTime: '2025-02-01T10:00:00Z', IsDir: true },
      ]),
      'http://127.0.0.1:8080/',
    );

    expect(files).toHaveLength(1);
    expect(files[0]).toEqual({
      relativePath: 'Album/01 Track.flac',
      encodedPath: 'Album/01%20Track.flac',
      streamUrl: 'http://127.0.0.1:8080/Album/01%20Track.flac',
      size: 42000000,
      modifiedAt: Date.parse('2025-02-01T10:00:00Z'),
    });
  });

  it('skips unchanged tracks, re-indexes new/modified tracks, flags deleted tracks, and falls back on lsjson error', async () => {
    const wavHeader = makeMinimalWav(44100, 2, 16, 2);
    const wavSize = 44100 * 2 * 2 * 2 + 44;
    const modUnchanged = Date.parse('2025-01-01T00:00:00Z');
    const modChanged = Date.parse('2025-03-01T00:00:00Z');

    const existing = [
      {
        id: stableTrackId('Keep.wav'),
        title: 'Keep',
        artist: 'Artist',
        album: 'Album',
        albumArtist: 'Artist',
        trackNumber: 1,
        discNumber: null,
        year: 2025,
        duration: 2,
        durationVerified: true,
        format: 'WAV',
        bitrate: 1411,
        sampleRate: 44100,
        bitDepth: 16,
        artworkPath: null,
        streamUrl: 'http://127.0.0.1:8080/Keep.wav',
        source: 'rclone' as const,
        sourcePath: 'Keep.wav',
        size: wavSize,
        modifiedAt: modUnchanged,
      },
      {
        id: stableTrackId('Modified.wav'),
        title: 'Modified Old',
        artist: 'Artist',
        album: 'Album',
        albumArtist: 'Artist',
        trackNumber: 2,
        discNumber: null,
        year: 2025,
        duration: 2,
        format: 'WAV',
        bitrate: 1411,
        sampleRate: 44100,
        bitDepth: 16,
        artworkPath: null,
        streamUrl: 'http://127.0.0.1:8080/Modified.wav',
        source: 'rclone' as const,
        sourcePath: 'Modified.wav',
        size: wavSize,
        modifiedAt: modUnchanged,
      },
      {
        id: stableTrackId('Deleted.wav'),
        title: 'Deleted',
        artist: 'Artist',
        album: 'Album',
        albumArtist: 'Artist',
        trackNumber: 3,
        discNumber: null,
        year: 2025,
        duration: 2,
        format: 'WAV',
        bitrate: 1411,
        sampleRate: 44100,
        bitDepth: 16,
        artworkPath: null,
        streamUrl: 'http://127.0.0.1:8080/Deleted.wav',
        source: 'rclone' as const,
        sourcePath: 'Deleted.wav',
        size: wavSize,
        modifiedAt: modUnchanged,
      },
    ];

    const fetchedUrls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      return new Response(wavHeader.buffer as ArrayBuffer, {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${wavHeader.byteLength - 1}/${wavSize}` },
      });
    });

    const listed = [
      {
        relativePath: 'Keep.wav',
        encodedPath: 'Keep.wav',
        streamUrl: 'http://127.0.0.1:8080/Keep.wav',
        size: wavSize,
        modifiedAt: modUnchanged,
      },
      {
        relativePath: 'Modified.wav',
        encodedPath: 'Modified.wav',
        streamUrl: 'http://127.0.0.1:8080/Modified.wav',
        size: wavSize,
        modifiedAt: modChanged,
      },
      {
        relativePath: 'New.wav',
        encodedPath: 'New.wav',
        streamUrl: 'http://127.0.0.1:8080/New.wav',
        size: wavSize,
        modifiedAt: modChanged,
      },
    ];

    const out = await crawlAndIndexRclone({
      baseUrl: 'http://127.0.0.1:8080',
      db: { saveArtwork: () => 'bitchord-artwork://art/none.jpg', getSourceTracks: () => existing },
      rcloneConfig: { rclonePath: '', configPath: '', remote: 'myremote:Music' },
      listFilesViaLsjson: async () => listed,
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    expect([...new Set(fetchedUrls)].sort()).toEqual([
      'http://127.0.0.1:8080/Modified.wav',
      'http://127.0.0.1:8080/New.wav',
    ]);
    expect(out.result.indexedCount).toBe(2);
    expect(out.result.skippedCount).toBe(1);
    expect(out.result.removedCount).toBe(1);
    expect(out.delta?.removeIds).toEqual([stableTrackId('Deleted.wav')]);
    expect(out.delta?.upserts.map((t) => t.sourcePath)).toEqual(['Modified.wav', 'New.wav']);

    // Force rescan ignores matching ModTime + Size and fetches all files.
    fetchedUrls.length = 0;
    const forced = await crawlAndIndexRclone({
      baseUrl: 'http://127.0.0.1:8080',
      db: { saveArtwork: () => 'bitchord-artwork://art/none.jpg', getSourceTracks: () => existing },
      rcloneConfig: { rclonePath: '', configPath: '', remote: 'myremote:Music' },
      force: true,
      listFilesViaLsjson: async () => listed,
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    expect(new Set(fetchedUrls).size).toBe(3);
    expect(forced.result.indexedCount).toBe(3);
    expect(forced.result.skippedCount).toBe(0);

    // Fallback to HTTP directory crawler when lsjson fails.
    const fallbackFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:8080/') {
        return new Response('<a href="Fallback.wav">Fallback.wav</a>', { status: 200 });
      }
      return new Response(wavHeader.buffer as ArrayBuffer, {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${wavHeader.byteLength - 1}/${wavSize}` },
      });
    });

    const fallbackOut = await crawlAndIndexRclone({
      baseUrl: 'http://127.0.0.1:8080',
      db: { saveArtwork: () => 'bitchord-artwork://art/none.jpg', getSourceTracks: () => [] },
      rcloneConfig: { rclonePath: '', configPath: '', remote: 'myremote:Music' },
      listFilesViaLsjson: async () => {
        throw new Error('lsjson unavailable');
      },
      fetchFn: fallbackFetch as unknown as typeof fetch,
    });
    expect(fallbackOut.result.indexedCount).toBe(1);
    expect(fallbackOut.tracks[0]!.sourcePath).toBe('Fallback.wav');
  });

  it('reads trailing LIST INFO tags from large WAV files via tail HTTP Range request', async () => {
    const totalSize = 300_000;
    const headWav = makeMinimalWav(44100, 2, 16, 2);
    const tailBuf = Buffer.alloc(131_072, 0);
    // Write a RIFF LIST INFO chunk at offset 1000 in the tail buffer
    const sub = (id: string, val: string) => {
      const text = Buffer.from(val + '\0', 'utf8');
      const pad = text.length % 2;
      const out = Buffer.alloc(8 + text.length + pad);
      out.write(id, 0, 'ascii');
      out.writeUInt32LE(text.length, 4);
      text.copy(out, 8);
      return out;
    };
    const subchunks = Buffer.concat([
      sub('INAM', 'Kaatu Mooliyo'),
      sub('IART', 'Shaan Rahman'),
      sub('IPRD', 'Om Shanti Oshaana'),
      sub('ICRD', '2014'),
    ]);
    const listChunk = Buffer.alloc(12 + subchunks.length);
    listChunk.write('LIST', 0, 'ascii');
    listChunk.writeUInt32LE(4 + subchunks.length, 4);
    listChunk.write('INFO', 8, 'ascii');
    subchunks.copy(listChunk, 12);
    listChunk.copy(tailBuf, 1000);

    const ranges: string[] = [];
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const range = String((init?.headers as Record<string, string>)?.Range ?? '');
      ranges.push(range);
      if (range.startsWith('bytes=0-')) {
        return new Response(new Uint8Array(headWav), {
          status: 206,
          headers: { 'Content-Range': `bytes 0-${headWav.byteLength - 1}/${totalSize}` },
        });
      }
      return new Response(new Uint8Array(tailBuf), {
        status: 206,
        headers: { 'Content-Range': `bytes=${totalSize - tailBuf.length}-${totalSize - 1}/${totalSize}` },
      });
    });

    const { parseAudioTrackWithRange } = await import('./indexer');
    const track = await parseAudioTrackWithRange(
      {
        relativePath: '01. Kaatu Mooliyo.wav',
        encodedPath: '01.%20Kaatu%20Mooliyo.wav',
        streamUrl: 'http://127.0.0.1:8080/01.%20Kaatu%20Mooliyo.wav',
        size: totalSize,
      },
      { saveArtwork: () => 'bitchord-artwork://art/none.jpg' },
      mockFetch as unknown as typeof fetch,
    );

    expect(ranges.length).toBe(2);
    expect(track.album).toBe('Om Shanti Oshaana');
    expect(track.artist).toBe('Shaan Rahman');
    expect(track.title).toBe('Kaatu Mooliyo');
    expect(track.year).toBe(2014);
  });

  it('falls back to AIFF COMM header & parent release folder when SSND is truncated on partial range', async () => {
    const aiffHead = Buffer.alloc(64, 0);
    aiffHead.write('FORM', 0, 'ascii');
    aiffHead.writeUInt32BE(10_000_000, 4);
    aiffHead.write('AIFF', 8, 'ascii');
    aiffHead.write('COMM', 12, 'ascii');
    aiffHead.writeUInt32BE(18, 16);
    aiffHead.writeInt16BE(2, 20);
    aiffHead.writeUInt32BE(44100 * 180, 22);
    aiffHead.writeInt16BE(16, 26);
    aiffHead.writeUInt16BE(0x400e, 28);
    aiffHead.writeUInt32BE(0xac440000, 30);
    aiffHead.writeUInt32BE(0, 34);
    aiffHead.write('SSND', 38, 'ascii');
    aiffHead.writeUInt32BE(9_999_900, 42);

    const mockFetch = vi.fn(async () =>
      new Response(new Uint8Array(aiffHead), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-63/10000008' },
      }),
    );

    const { parseAudioTrackWithRange } = await import('./indexer');
    const track = await parseAudioTrackWithRange(
      {
        relativePath: 'Artist X/Master (2021)/CD 1/AIFF/01 - Vaathi Coming.aiff',
        encodedPath: 'Artist%20X/Master%20(2021)/CD%201/AIFF/01%20-%20Vaathi%20Coming.aiff',
        streamUrl: 'http://127.0.0.1:8080/01.aiff',
        size: 10_000_008,
      },
      { saveArtwork: () => 'bitchord-artwork://art/none.jpg' },
      mockFetch as unknown as typeof fetch,
    );

    expect(track.format).toBe('AIFF');
    expect(track.album).toBe('Master');
    expect(track.year).toBe(2021);
    expect(track.title).toBe('Vaathi Coming');
    expect(track.sampleRate).toBe(44100);
    expect(track.bitDepth).toBe(16);
    expect(track.duration).toBe(180);
  });
});
