import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceTrack } from '@bitchord/shared/sources';
import { LibraryDatabase } from '../library/db';

const { mockGetAccessToken } = vi.hoisted(() => ({
  mockGetAccessToken: vi.fn(),
}));

vi.mock('./auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auth')>();
  return {
    ...actual,
    getGoogleDriveAccessToken: mockGetAccessToken,
  };
});

import { clearGdriveArtworkSessionCache, ensureGdriveTrackArtwork } from './artwork';
import { saveGdriveFolders, scanGoogleDrive } from './indexer';
import { gdriveStreamUrl, handleGdriveSourceRequest, setActiveGdriveStreamTrack } from './protocol';

function makeTrack(overrides: Partial<SourceTrack> = {}): SourceTrack {
  return {
    id: 'gdrive_file123',
    title: 'Sample Song',
    artist: 'Sample Artist',
    album: 'Sample Album',
    albumArtist: 'Sample Artist',
    trackNumber: 1,
    discNumber: 1,
    year: 2024,
    duration: 210,
    durationVerified: true,
    verifiedSize: 1024,
    verifiedModtime: '1700000000000',
    format: 'FLAC',
    bitrate: 1000,
    sampleRate: 44100,
    bitDepth: 16,
    artworkPath: null,
    streamUrl: gdriveStreamUrl('gdrive_file123'),
    source: 'gdrive',
    sourcePath: 'Music/Sample Song.flac',
    size: 1024,
    modifiedAt: 1700000000000,
    md5Checksum: 'abc123',
    ...overrides,
  };
}

describe('Google Drive protocol, indexer & db coexistence', () => {
  let tempDir: string;
  let db: LibraryDatabase;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'breve-gdrive-test-'));
    db = new LibraryDatabase(join(tempDir, 'library.sqlite'), join(tempDir, 'artwork'));
    mockGetAccessToken.mockReset();
    clearGdriveArtworkSessionCache();
    setActiveGdriveStreamTrack(null);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // May already be closed in tests that reopen with different options.
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('forwards Bearer token, Range header, retries once on 401, and overrides MIME type', async () => {
    const track = makeTrack({
      id: 'gdrive_abc',
      sourcePath: 'Folder/Track.flac',
      streamUrl: gdriveStreamUrl('gdrive_abc'),
    });
    db.applyIncrementalSync('gdrive', [track], []);

    mockGetAccessToken.mockResolvedValueOnce('stale-token').mockResolvedValueOnce('fresh-token');

    const seenHeaders: Array<{ auth: string | null; range: string | null }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenHeaders.push({ auth: h.get('authorization'), range: h.get('range') });
      if (seenHeaders.length === 1) {
        return new Response('Unauthorized', { status: 401 });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: {
          'content-type': 'application/octet-stream',
          'content-range': 'bytes 0-3/1024',
          'accept-ranges': 'bytes',
        },
      });
    }) as unknown as typeof fetch;

    const req = new Request(gdriveStreamUrl('gdrive_abc'), {
      headers: { Range: 'bytes=0-3' },
    });
    const res = await handleGdriveSourceRequest(req, db, fetchMock);

    expect(res.status).toBe(206);
    expect(res.headers.get('content-type')).toBe('audio/flac');
    expect(seenHeaders).toEqual([
      { auth: 'Bearer stale-token', range: 'bytes=0-3' },
      { auth: 'Bearer fresh-token', range: 'bytes=0-3' },
    ]);
    expect(mockGetAccessToken).toHaveBeenNthCalledWith(1, db, false, fetchMock);
    expect(mockGetAccessToken).toHaveBeenNthCalledWith(2, db, true, fetchMock);
  });

  it('skips range probing on scanGoogleDrive when size, modifiedAt, md5, and durationVerified match', async () => {
    saveGdriveFolders(db, [{ id: 'folder1', name: 'My Music' }]);
    const existing = makeTrack({
      id: 'gdrive_f1',
      sourcePath: 'My Music/Song.flac',
      size: 2048,
      verifiedSize: 2048,
      modifiedAt: 1700000000000,
      md5Checksum: 'deadbeef',
      duration: 185,
      durationVerified: true,
    });
    db.applyIncrementalSync('gdrive', [existing], []);
    mockGetAccessToken.mockResolvedValue('valid-token');

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes('/drive/v3/files?')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'f1',
                name: 'Song.flac',
                mimeType: 'audio/flac',
                size: '2048',
                modifiedTime: '2023-11-14T22:13:20.000Z',
                md5Checksum: 'deadbeef',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch to ${url}`);
    }) as unknown as typeof fetch;

    const { delta, result } = await scanGoogleDrive({ db, force: false, fetchFn: fetchMock });
    expect(result.indexedCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(delta.upserts).toHaveLength(0);
    expect(delta.removeIds).toHaveLength(0);
    expect(requestedUrls.some((u) => u.includes('alt=media'))).toBe(false);
  });

  it('hides rclone tracks without deleting them when hideRclone is true', () => {
    const localTrack = makeTrack({
      id: 'loc_1',
      title: 'Local Track',
      artist: 'Local Artist',
      album: 'Local Album',
      albumArtist: 'Local Artist',
      source: 'local',
      sourcePath: 'C:/Music/Local.flac',
      streamUrl: 'bitchord-local-src://track/loc_1',
    });
    const gdriveTrack = makeTrack({
      id: 'gdrive_1',
      title: 'Drive Track',
      artist: 'Drive Artist',
      album: 'Drive Album',
      albumArtist: 'Drive Artist',
      source: 'gdrive',
    });
    const rcloneTrack = makeTrack({
      id: 'rcl_1',
      title: 'Hidden Rclone Track',
      artist: 'Rclone Artist',
      album: 'Rclone Album',
      albumArtist: 'Rclone Artist',
      source: 'rcl_default',
      sourcePath: 'Rclone/Hidden.flac',
      streamUrl: 'http://127.0.0.1:8080/Rclone/Hidden.flac',
    });

    db.applyIncrementalSync('local', [localTrack], []);
    db.applyIncrementalSync('gdrive', [gdriveTrack], []);
    db.applyIncrementalSync('rcl_default', [rcloneTrack], []);
    db.recordPlay('rcl_1');
    db.recordPlay('gdrive_1');
    db.close();

    const filteredDb = new LibraryDatabase(join(tempDir, 'library.sqlite'), join(tempDir, 'artwork'), {
      hideRclone: true,
    });
    try {
      expect(filteredDb.getTracks().map((t) => t.id).sort()).toEqual(['gdrive_1', 'loc_1']);
      expect(filteredDb.getAlbums().map((a) => a.title).sort()).toEqual(['Drive Album', 'Local Album']);
      expect(filteredDb.getArtists().map((a) => a.name).sort()).toEqual(['Drive Artist', 'Local Artist']);
      expect(filteredDb.getRecentlyPlayed().map((t) => t.id)).toEqual(['gdrive_1']);
      expect(filteredDb.searchLibrary('Rclone').tracks).toHaveLength(0);
      // Underlying rows are preserved on disk.
      expect(filteredDb.countSourceTracks('rcl_default')).toBe(1);
    } finally {
      filteredDb.close();
    }
  });

  it('lazily resolves Drive folder cover art once and caches it on disk & SQLite', async () => {
    const t1 = makeTrack({
      id: 'gdrive_t1',
      title: 'Mathapithakkale',
      artist: 'Sushin Shyam',
      album: 'Aavesham',
      albumArtist: 'Sushin Shyam',
      source: 'gdrive',
      sourcePath: 'Aavesham/01 - Mathapithakkale.flac',
      artworkPath: null,
    });
    const t2 = makeTrack({
      id: 'gdrive_t2',
      title: 'Illuminati',
      artist: 'Sushin Shyam',
      album: 'Aavesham',
      albumArtist: 'Sushin Shyam',
      source: 'gdrive',
      sourcePath: 'Aavesham/02 - Illuminati.flac',
      artworkPath: null,
    });
    db.applyIncrementalSync('gdrive', [t1, t2], []);
    mockGetAccessToken.mockResolvedValue('valid-token');

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const fetchSpy = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/files/t1?alt=media')) {
        // Audio header has no embedded cover
        return new Response(new Uint8Array(64), {
          status: 206,
          headers: { 'content-range': 'bytes 0-63/64' },
        });
      }
      if (url.includes('/files/t1?fields=parents')) {
        return new Response(JSON.stringify({ parents: ['parent_aavesham'] }), { status: 200 });
      }
      if (url.includes('/drive/v3/files?')) {
        return new Response(
          JSON.stringify({
            files: [{ id: 'cover_img_1', name: 'cover.jpg', mimeType: 'image/jpeg' }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/files/cover_img_1?alt=media')) {
        return new Response(jpegBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const fetchMock = fetchSpy as unknown as typeof fetch;

    const art1 = await ensureGdriveTrackArtwork('gdrive_t1', db, fetchMock);
    expect(art1).toMatch(/^bitchord-artwork:\/\/art\/.+\.jpg$/);
    // Sibling track in the same album gets the cached artwork in SQLite
    expect(db.getTrackById('gdrive_t2')?.artworkPath).toBe(art1);

    // Second call returns cached artwork immediately without any Drive network requests
    fetchSpy.mockClear();
    const art2 = await ensureGdriveTrackArtwork('gdrive_t1', db, fetchMock);
    expect(art2).toBe(art1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('defaults missing Range to bytes=0- and aborts stale track requests on track switch', async () => {
    const oldTrack = makeTrack({ id: 'gdrive_old', sourcePath: 'Track1.flac', streamUrl: gdriveStreamUrl('gdrive_old') });
    const newTrack = makeTrack({ id: 'gdrive_new', sourcePath: 'Track2.flac', streamUrl: gdriveStreamUrl('gdrive_new') });
    db.applyIncrementalSync('gdrive', [oldTrack, newTrack], []);
    mockGetAccessToken.mockResolvedValue('valid-token');

    setActiveGdriveStreamTrack('gdrive_old');
    const seenRanges: Array<string | null> = [];
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenRanges.push(h.get('range'));
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof fetch;

    const pendingOld = handleGdriveSourceRequest(new Request(gdriveStreamUrl('gdrive_old')), db, fetchMock);
    await new Promise((r) => setTimeout(r, 15));
    expect(seenRanges).toEqual(['bytes=0-']);

    setActiveGdriveStreamTrack('gdrive_new');
    const res = await pendingOld;
    expect(res.status).toBe(499);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('retries once on TimeoutError and sets Cache-Control: no-store on responses', async () => {
    const track = makeTrack({ id: 'gdrive_retry', sourcePath: 'Track.flac', streamUrl: gdriveStreamUrl('gdrive_retry') });
    db.applyIncrementalSync('gdrive', [track], []);
    mockGetAccessToken.mockResolvedValue('valid-token');

    let attempts = 0;
    const fetchMock = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new DOMException('Header timeout', 'TimeoutError');
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 206,
        headers: { 'content-range': 'bytes 0-2/100', 'content-length': '3' },
      });
    }) as unknown as typeof fetch;

    const res = await handleGdriveSourceRequest(new Request(gdriveStreamUrl('gdrive_retry', 7)), db, fetchMock);
    expect(attempts).toBe(2);
    expect(res.status).toBe(206);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
