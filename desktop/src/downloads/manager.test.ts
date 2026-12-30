import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SourceTrack } from '@bitchord/shared/sources';
import { LibraryDatabase } from '../library/db';
import { resolveLocalSourceTrack } from '../local/protocol';
import { buildDownloadTargetPath, CloudDownloadManager, sanitizePathSegment } from './manager';

let workDir: string;
let db: LibraryDatabase;

function makeCloudTrack(overrides: Partial<SourceTrack> = {}): SourceTrack {
  return {
    id: 'rcl_track_1',
    title: 'Karale Nin Kai',
    artist: 'K. J. Yesudas',
    album: 'Devadoothan',
    albumArtist: 'Vidyasagar',
    trackNumber: 1,
    discNumber: 1,
    year: 2000,
    duration: 300,
    format: 'FLAC',
    bitrate: 1600,
    sampleRate: 48000,
    bitDepth: 24,
    artworkPath: null,
    streamUrl: 'http://127.0.0.1:8080/01%20-%20Karale.flac',
    source: 'rcl_default',
    sourcePath: 'Devadoothan/01 - Karale.flac',
    size: 16,
    modifiedAt: 1700000000000,
    ...overrides,
  };
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'breve-dl-test-'));
  db = new LibraryDatabase(join(workDir, 'lib.sqlite'), join(workDir, 'art'));
});

afterEach(async () => {
  db.close();
  await rm(workDir, { recursive: true, force: true });
});

describe('CloudDownloadManager & offline-first resolution', () => {
  it('sanitizes Windows-invalid path segments and builds <dir>/<Album Artist>/<Album>/<Filename>', () => {
    expect(sanitizePathSegment('AC/DC: Live? *Best*')).toBe('AC-DC- Live- -Best-');
    expect(sanitizePathSegment('CON')).toBe('Unknown');

    const track = makeCloudTrack({
      albumArtist: 'A.R. Rahman / Hariharan',
      album: 'Roja: (OST)?',
      sourcePath: 'Folder/01 - Pudhu: Vellai*.flac',
    });
    const out = buildDownloadTargetPath('D:\\Music\\Breve', track);
    expect(out).toBe(join('D:\\Music\\Breve', 'A.R. Rahman - Hariharan', 'Roja- (OST)-', '01 - Pudhu- Vellai-.flac'));
  });

  it('queues downloads with max concurrency 2, resolves offline-first, and deletes local copy cleanly', async () => {
    const t1 = makeCloudTrack({ id: 'rcl_1', sourcePath: 'Album/01.flac', streamUrl: 'http://127.0.0.1:9/01.flac' });
    const t2 = makeCloudTrack({ id: 'rcl_2', sourcePath: 'Album/02.flac', streamUrl: 'http://127.0.0.1:9/02.flac' });
    const t3 = makeCloudTrack({ id: 'rcl_3', sourcePath: 'Album/03.flac', streamUrl: 'http://127.0.0.1:9/03.flac' });
    db.upsertTracks([t1, t2, t3]);

    let peakConcurrent = 0;
    let currentConcurrent = 0;
    const payload = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 1, 2, 3, 4]);

    const mockFetch: typeof fetch = async () => {
      currentConcurrent += 1;
      peakConcurrent = Math.max(peakConcurrent, currentConcurrent);
      await new Promise((r) => setTimeout(r, 25));
      currentConcurrent -= 1;
      return new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) },
      });
    };

    const downloadsDir = join(workDir, 'downloads');
    const manager = new CloudDownloadManager(db, { fetchFn: mockFetch, defaultDir: downloadsDir });

    manager.queueTrack('rcl_1');
    manager.queueTrack('rcl_2');
    manager.queueTrack('rcl_3');

    // Wait for all 3 to complete.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const done = manager.listDownloads().filter((d) => d.status === 'completed');
      if (done.length === 3) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(peakConcurrent).toBeLessThanOrEqual(2);
    const rec1 = manager.getDownload('rcl_1');
    expect(rec1?.status).toBe('completed');
    expect(rec1?.localPath && existsSync(rec1.localPath)).toBe(true);

    // Offline-first playback resolves completed download path for cloud track.
    const resolved = await resolveLocalSourceTrack('rcl_1', db);
    expect(resolved?.path).toBe(rec1?.localPath);
    expect(resolved?.sizeBytes).toBe(payload.byteLength);

    // Delete local copy removes file and downloads record, keeping cloud track in SQLite.
    await manager.deleteLocalCopy('rcl_1');
    expect(existsSync(rec1!.localPath)).toBe(false);
    expect(manager.getDownload('rcl_1')).toBeNull();
    expect(db.getTrackById('rcl_1')).not.toBeNull();
    expect(await resolveLocalSourceTrack('rcl_1', db)).toBeNull();
  });
});
