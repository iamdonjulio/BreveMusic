import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibraryDatabase } from '../library/db';
import { addLocalFolder, loadLocalConfig, removeLocalFolder } from './config';
import { localStreamUrl, localTrackId, scanLocalFolders, walkLocalFolders } from './indexer';
import { handleLocalSourceRequest, isPathInsideFolders } from './protocol';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'breve-local-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWavFile(sampleRate = 48000, channels = 2, bitDepth = 24, durationSec = 2): Uint8Array {
  const dataSize = sampleRate * channels * (bitDepth / 8) * durationSec;
  const totalBytes = 44 + 1024;
  const buf = new Uint8Array(totalBytes);
  const view = new DataView(buf.buffer);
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
  return buf;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('Local Folders source & HTTP Range protocol', () => {
  it('walks folders recursively, filters extensions, indexes tracks incrementally, and cleans deleted files', async () => {
    const work = makeTempDir();
    const musicDir = join(work, 'Music');
    const albumDir = join(musicDir, 'Vidyasagar', 'Devadoothan (2000)');
    mkdirSync(albumDir, { recursive: true });

    const track1Path = join(albumDir, '01 - Karale.wav');
    const track2Path = join(albumDir, '02 - Poove.wav');
    const ignoredPath = join(albumDir, 'cover.jpg');
    writeFileSync(track1Path, makeWavFile(48000, 2, 24, 2));
    writeFileSync(track2Path, makeWavFile(44100, 2, 16, 3));
    writeFileSync(ignoredPath, new Uint8Array([1, 2, 3]));

    const db = new LibraryDatabase(join(work, 'library.sqlite'), join(work, 'artwork'));
    const cfg = addLocalFolder(db, musicDir);
    expect(cfg.folders).toHaveLength(1);

    const walked = await walkLocalFolders(cfg.folders);
    expect(walked.errors).toEqual([]);
    expect(walked.files).toHaveLength(2);

    // First scan indexes both tracks.
    const first = await scanLocalFolders({ folders: cfg.folders, db });
    expect(first.result.indexedCount).toBe(2);
    expect(first.result.skippedCount).toBe(0);
    expect(first.result.removedCount).toBe(0);
    db.applyIncrementalSync('local', first.delta!.upserts, first.delta!.removeIds);

    const saved = db.getSourceTracks('local');
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({
      source: 'local',
      format: 'WAV',
      artist: 'Unknown Artist',
      album: 'Devadoothan',
      year: 2000,
    });
    expect(saved[0]!.streamUrl).toBe(localStreamUrl(saved[0]!.id));

    // Second scan with no changes skips all files cleanly.
    const second = await scanLocalFolders({ folders: cfg.folders, db });
    expect(second.result.indexedCount).toBe(0);
    expect(second.result.skippedCount).toBe(2);
    expect(second.result.removedCount).toBe(0);

    // Touch track 1 mtime and delete track 2 -> re-indexes track 1 and deletes track 2.
    const future = new Date(Date.now() + 10_000);
    utimesSync(track1Path, future, future);
    rmSync(track2Path);

    const third = await scanLocalFolders({ folders: cfg.folders, db });
    expect(third.result.indexedCount).toBe(1);
    expect(third.result.skippedCount).toBe(0);
    expect(third.result.removedCount).toBe(1);
    expect(third.delta!.removeIds).toEqual([localTrackId(track2Path)]);

    db.applyIncrementalSync('local', third.delta!.upserts, third.delta!.removeIds);
    expect(db.getSourceTracks('local')).toHaveLength(1);

    // Removing the folder leaves 0 folders and removes remaining track on scan.
    const afterRemove = removeLocalFolder(db, musicDir);
    expect(loadLocalConfig(db).folders).toEqual([]);
    const fourth = await scanLocalFolders({ folders: afterRemove.folders, db });
    expect(fourth.result.removedCount).toBe(1);

    db.close();
  });

  it('serves local files with HTTP 206 Range support and blocks files outside configured folders', async () => {
    const work = makeTempDir();
    const musicDir = join(work, 'Music');
    const outsideDir = join(work, 'Secret');
    mkdirSync(musicDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const audioPath = join(musicDir, 'sample.wav');
    const secretPath = join(outsideDir, 'private.wav');
    const wavBytes = makeWavFile();
    writeFileSync(audioPath, wavBytes);
    writeFileSync(secretPath, wavBytes);

    const db = new LibraryDatabase(join(work, 'library.sqlite'), join(work, 'artwork'));
    addLocalFolder(db, musicDir);

    const scanOut = await scanLocalFolders({ folders: loadLocalConfig(db).folders, db });
    db.applyIncrementalSync('local', scanOut.delta!.upserts, scanOut.delta!.removeIds);
    const track = db.getSourceTracks('local')[0]!;

    expect(isPathInsideFolders(audioPath, loadLocalConfig(db).folders)).toBe(true);
    expect(isPathInsideFolders(secretPath, loadLocalConfig(db).folders)).toBe(false);

    const rangeReq = new Request(track.streamUrl, {
      headers: { Range: 'bytes=0-63' },
    });
    const res = await handleLocalSourceRequest(rangeReq, db);
    expect(res.status).toBe(206);
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
    expect(res.headers.get('Content-Type')).toBe('audio/wav');
    expect(res.headers.get('Content-Range')).toBe(`bytes 0-63/${wavBytes.byteLength}`);
    const slice = new Uint8Array(await res.arrayBuffer());
    expect(slice.byteLength).toBe(64);

    // Removing folder revokes access via custom protocol (returns 404).
    removeLocalFolder(db, musicDir);
    const blocked = await handleLocalSourceRequest(new Request(track.streamUrl), db);
    expect(blocked.status).toBe(404);

    db.close();
  });
});
