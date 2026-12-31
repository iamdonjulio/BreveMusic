import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'vitest';
import type { SourceTrack } from '@bitchord/shared/sources';
import { LibraryDatabase } from '../library/db';
import { createRcloneSource } from '../rclone/config';
import { WritebackManager } from './writebackQueue';

function makeTrack(overrides: Partial<SourceTrack> = {}): SourceTrack {
  return {
    id: 'rcl_wb_1',
    title: 'Original Title',
    artist: 'Original Artist',
    album: 'Original Album',
    albumArtist: 'Original Artist',
    trackNumber: 1,
    discNumber: 1,
    year: 2024,
    duration: 210,
    format: 'flac',
    bitrate: 900,
    sampleRate: 44100,
    bitDepth: 16,
    artworkPath: null,
    streamUrl: 'http://127.0.0.1:8080/track.flac',
    source: 'rclone',
    sourcePath: 'Album/track.flac',
    size: 25_000_000,
    remoteSize: 25_000_000,
    remoteModTime: 1_700_000_000_000,
    modifiedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('WritebackManager & writeback_queue', () => {
  let root: string;
  let db: LibraryDatabase;
  let sourceId: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'breve-wb-test-'));
    db = new LibraryDatabase(join(root, 'lib.db'), join(root, 'art'));
    const created = createRcloneSource(db, {
      name: 'Main',
      remote: 'myremote:Music',
      port: 8080,
      enabled: true,
    });
    sourceId = created.id;
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it('coalesces pending edits for the same track and resumes interrupted jobs', () => {
    const t = makeTrack({ source: sourceId as SourceTrack['source'] });
    const jobs1 = db.enqueueWritebackBatch([{ track: t, remotePath: t.sourcePath, edits: { title: 'Edit 1' } }]);
    const jobs2 = db.enqueueWritebackBatch([{ track: t, remotePath: t.sourcePath, edits: { title: 'Edit 2' } }]);

    assert.equal(jobs1.length, 1);
    assert.equal(jobs2.length, 1);
    assert.equal(jobs1[0]!.id, jobs2[0]!.id);

    const claimed = db.claimNextPendingWriteback();
    assert.ok(claimed);
    assert.equal(claimed.edits.title, 'Edit 2');
    assert.equal(db.getWritebackSummary().inProgress, 1);

    const resumed = db.resetInterruptedWritebacks();
    assert.equal(resumed, 1);
    assert.equal(db.getWritebackSummary().pending, 1);
  });

  it('downloads, tags, verifies, and uploads via rclone copyto', async () => {
    const t = makeTrack({ source: sourceId as SourceTrack['source'] });
    db.enqueueWritebackBatch([{ track: t, remotePath: t.sourcePath, edits: { title: 'Updated' } }]);

    const copyCalls: Array<{ src: string; dst: string }> = [];
    let verified = false;

    const mgr = new WritebackManager(db, {
      tempRoot: join(root, 'wb-tmp'),
      statRemoteFn: async () => ({ size: 25_000_000, modTimeMs: 1_700_000_000_000 }),
      copytoFn: async (_bin, _cfg, src, dst) => {
        copyCalls.push({ src, dst });
        if (!src.startsWith(root)) {
          await writeFile(dst, Buffer.alloc(4096, 1));
        }
      },
      writeTagsFn: async () => {},
      verifyFileFn: async () => {
        verified = true;
      },
    });

    const ran = await mgr.processOneForTest();
    assert.equal(ran, true);
    assert.equal(verified, true);
    assert.equal(copyCalls.length, 2);
    assert.ok(copyCalls[0]!.src.endsWith('Album/track.flac'));
    assert.ok(copyCalls[1]!.dst.endsWith('Album/track.flac'));
    assert.equal(db.getWritebackSummary().synced, 1);
    assert.equal(db.getTrackById(t.id)?.tagSyncStatus, 'synced');
  });

  it('marks job as conflict when remote mod_time or size changed externally', async () => {
    const t = makeTrack({ source: sourceId as SourceTrack['source'], remoteSize: 1000, remoteModTime: 1_700_000_000_000 });
    db.enqueueWritebackBatch([{ track: t, remotePath: t.sourcePath, edits: { title: 'Updated' } }]);

    let uploaded = false;
    const mgr = new WritebackManager(db, {
      tempRoot: join(root, 'wb-tmp'),
      statRemoteFn: async () => ({ size: 9999, modTimeMs: 1_700_000_999_000 }),
      copytoFn: async () => {
        uploaded = true;
      },
      writeTagsFn: async () => {},
      verifyFileFn: async () => {},
    });

    await mgr.processOneForTest();
    assert.equal(uploaded, false);
    assert.equal(db.getWritebackSummary().conflict, 1);
  });

  it('fails if tagged temp file verification throws and supports retryFailed()', async () => {
    const t = makeTrack({ source: sourceId as SourceTrack['source'] });
    db.enqueueWritebackBatch([{ track: t, remotePath: t.sourcePath, edits: { title: 'Updated' } }]);

    let shouldFail = true;
    const mgr = new WritebackManager(db, {
      tempRoot: join(root, 'wb-tmp'),
      maxAttempts: 2,
      backoffMs: [10],
      statRemoteFn: async () => ({ size: 25_000_000, modTimeMs: 1_700_000_000_000 }),
      copytoFn: async (_bin, _cfg, src, dst) => {
        if (!src.startsWith(root)) {
          await writeFile(dst, Buffer.alloc(4096, 1));
        }
      },
      writeTagsFn: async () => {},
      verifyFileFn: async () => {
        if (shouldFail) throw new Error('Corrupt header');
      },
    });

    await mgr.processOneForTest();
    assert.equal(db.getWritebackSummary().failed, 1);

    shouldFail = false;
    db.retryFailedWritebacks();
    await mgr.processOneForTest();
    assert.equal(db.getWritebackSummary().synced, 1);
    mgr.stop();
  });
});
