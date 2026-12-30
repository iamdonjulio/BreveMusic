import { EventEmitter } from 'node:events';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SourceTrack } from '@bitchord/shared/sources';
import { LibraryDatabase } from '../library/db';
import { createRcloneSource } from '../rclone/config';
import { isGenericArtistPlaceholder, sanitizeEnrichQueryTerm } from './enrich';
import { readDetailedTagsFromFile, saveTrackTags, writeTagsToFile } from './writer';

let workDir: string;
let db: LibraryDatabase;

/**
 * Builds a minimal valid ID3v2.3 + MP3 frame buffer so node-taglib-sharp can
 * read and losslessly update tags without needing a full audio encoder.
 */
function buildMinimalMp3(): Buffer {
  // Minimal MPEG1 Layer3 128kbps 44.1kHz frame (417 bytes)
  const frame = Buffer.alloc(417, 0);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  return frame;
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'breve-tag-test-'));
  db = new LibraryDatabase(join(workDir, 'lib.sqlite'), join(workDir, 'art'));
});

afterEach(async () => {
  db.close();
  await rm(workDir, { recursive: true, force: true });
});

describe('Lossless metadata tag writer', () => {
  it('writes edited tags atomically while preserving untouched tags', async () => {
    const filePath = join(workDir, 'sample.mp3');
    await writeFile(filePath, buildMinimalMp3());

    await writeTagsToFile(filePath, {
      title: 'Original Title',
      artist: 'Original Artist',
      album: 'Original Album',
      genre: 'Soundtrack',
      isrc: 'INABC2000001',
    });

    // Update only title and lyrics; untouched tags (artist, genre, isrc) must remain intact.
    await writeTagsToFile(filePath, {
      title: 'Updated Title',
      lyrics: '[00:05.00] Hello Breve',
    });

    const tags = await readDetailedTagsFromFile(filePath);
    expect(tags.title).toBe('Updated Title');
    expect(tags.artist).toBe('Original Artist');
    expect(tags.album).toBe('Original Album');
    expect(tags.genre).toBe('Soundtrack');
    expect(tags.isrc).toBe('INABC2000001');
    expect(tags.lyrics).toBe('[00:05.00] Hello Breve');
  });

  it('performs rclone copyto round-trip and updates SQLite track row immediately', async () => {
    const remoteBackingFile = join(workDir, 'remote-store.mp3');
    await writeFile(remoteBackingFile, buildMinimalMp3());
    await writeTagsToFile(remoteBackingFile, {
      title: 'Old Cloud Title',
      artist: 'Vidyasagar',
      album: 'Old Album',
    });

    const created = createRcloneSource(db, {
      name: 'Test Remote',
      rclonePath: 'rclone',
      configPath: '',
      remote: 'myremote:Music',
      port: 8080,
      enabled: true,
      syncOnLaunch: false,
    });

    const track: SourceTrack = {
      id: 'rcl_cloud_1',
      title: 'Old Cloud Title',
      artist: 'Vidyasagar',
      album: 'Old Album',
      albumArtist: 'Vidyasagar',
      trackNumber: 1,
      discNumber: null,
      year: null,
      duration: 180,
      format: 'MP3',
      bitrate: 128,
      sampleRate: 44100,
      bitDepth: null,
      artworkPath: null,
      streamUrl: 'http://127.0.0.1:8080/track.mp3',
      source: created.id,
      sourcePath: 'track.mp3',
      size: 417,
      modifiedAt: 1000,
    };
    db.upsertTracks([track]);

    const spawnMock = ((_cmd: string, args: string[]) => {
      const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
      child.stderr = new EventEmitter();
      const [, src, dst] = args;
      queueMicrotask(async () => {
        try {
          if (src!.startsWith('myremote:')) {
            await copyFile(remoteBackingFile, dst!);
          } else {
            await copyFile(dst!.startsWith('myremote:') ? src! : src!, remoteBackingFile);
          }
          child.emit('close', 0);
        } catch (err) {
          child.emit('error', err);
        }
      });
      return child;
    }) as never;

    const result = await saveTrackTags(
      db,
      'rcl_cloud_1',
      { title: 'New Cloud Title', album: 'Devadoothan', year: 2000 },
      { spawnFn: spawnMock },
    );

    expect(result.track.title).toBe('New Cloud Title');
    expect(result.track.album).toBe('Devadoothan');
    expect(result.track.year).toBe(2000);
    expect(db.getTrackById('rcl_cloud_1')?.album).toBe('Devadoothan');

    const remoteTagsAfter = await readDetailedTagsFromFile(remoteBackingFile);
    expect(remoteTagsAfter.title).toBe('New Cloud Title');
    expect(remoteTagsAfter.artist).toBe('Vidyasagar');
    expect(remoteTagsAfter.album).toBe('Devadoothan');

    // Verify metadataLocked=1 prevents subsequent scanner upserts from overwriting user edits
    db.upsertTracks([
      {
        ...track,
        title: 'Scanner Overwrite Attempt',
        artist: 'Scanner Artist',
        album: 'Scanner Album',
        metadataLocked: false,
      },
    ]);
    const lockedRow = db.getTrackById('rcl_cloud_1');
    expect(lockedRow?.title).toBe('New Cloud Title');
    expect(lockedRow?.album).toBe('Devadoothan');
    expect(lockedRow?.metadataLocked).toBe(true);
  });

  it('sanitizes rip tags and generic artist placeholders for enrichment queries', () => {
    expect(sanitizeEnrichQueryTerm('01 - Kaalam [2016-ACDRip-WAV] (Think Music)')).toBe('Kaalam');
    expect(isGenericArtistPlaceholder('Unknown Artist')).toBe(true);
    expect(isGenericArtistPlaceholder('ACDs')).toBe(true);
    expect(isGenericArtistPlaceholder('A. R. Rahman')).toBe(false);
  });
});
