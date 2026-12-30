import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryDatabase } from '../library/db';
import { SourceRegistry } from '../library/registry';
import {
  createRcloneSource,
  listRcloneSources,
  removeRcloneSource,
  resolveEffectiveRcloneConfig,
  saveRcloneDefaults,
  updateRcloneSource,
} from './config';
import { RcloneProcessPool } from './process';

const tempDirs: string[] = [];

function makeTempDb(): LibraryDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'breve-multi-rcl-'));
  tempDirs.push(dir);
  return new LibraryDatabase(join(dir, 'library.sqlite'), join(dir, 'artwork'));
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Multi-source rclone migration, config, process pool, and registry', () => {
  it('auto-migrates legacy single rclone row and tracks/albums to rcl_default without changing track IDs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'breve-migrate-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'library.sqlite');
    const artDir = join(dir, 'artwork');

    const db1 = new LibraryDatabase(dbPath, artDir);
    db1.saveSourceConfig({
      id: 'rclone',
      name: 'rclone HTTP',
      enabled: true,
      configJson: JSON.stringify({
        rclonePath: 'C:\\tools\\rclone.exe',
        configPath: 'C:\\rclone.conf',
        remote: 'vault:Lossless',
        port: 8080,
        enabled: true,
        syncOnLaunch: true,
      }),
      lastScannedAt: 1700000000000,
    });
    db1.replaceSourceTracks('rclone', [
      {
        id: 'rcl_existing123',
        title: 'Airbag',
        artist: 'Radiohead',
        album: 'OK Computer',
        albumArtist: 'Radiohead',
        trackNumber: 1,
        discNumber: 1,
        year: 1997,
        duration: 284,
        format: 'FLAC',
        bitrate: 1000,
        sampleRate: 44100,
        bitDepth: 16,
        artworkPath: null,
        streamUrl: 'http://127.0.0.1:8080/Airbag.flac',
        source: 'rclone',
        sourcePath: 'Airbag.flac',
        size: 30_000_000,
        modifiedAt: 1700000000000,
      },
    ]);
    db1.close();

    // Re-opening DB triggers migration in migrate().
    const db2 = new LibraryDatabase(dbPath, artDir);
    const sources = listRcloneSources(db2);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      id: 'rcl_default',
      name: 'vault:Lossless',
      remote: 'vault:Lossless',
      port: 8080,
      enabled: true,
      syncOnLaunch: true,
    });

    const migratedTrack = db2.getTrackById('rcl_existing123');
    expect(migratedTrack?.source).toBe('rcl_default');
    expect(db2.getSourceConfig('rclone')).toBeNull();
    db2.close();
  });

  it('creates multiple named sources with distinct ports, shared defaults, and scoped removal', () => {
    const db = makeTempDb();
    saveRcloneDefaults(db, { rclonePath: 'C:\\bin\\rclone.exe', configPath: 'C:\\cfg\\rclone.conf' });

    const s1 = createRcloneSource(db, { name: 'Home NAS', remote: 'nas:Music' });
    const s2 = createRcloneSource(db, {
      name: 'Cloud Archive',
      remote: 'archive:FLAC',
      configPath: 'C:\\cfg\\archive.conf',
    });

    expect(s1.id).toMatch(/^rcl_/);
    expect(s2.id).toMatch(/^rcl_/);
    expect(s1.id).not.toBe(s2.id);
    expect(s1.port).toBe(8080);
    expect(s2.port).toBe(8081);

    const eff1 = resolveEffectiveRcloneConfig(db, s1);
    const eff2 = resolveEffectiveRcloneConfig(db, s2);
    expect(eff1.rclonePath).toBe('C:\\bin\\rclone.exe');
    expect(eff1.configPath).toBe('C:\\cfg\\rclone.conf');
    expect(eff2.configPath).toBe('C:\\cfg\\archive.conf');

    updateRcloneSource(db, s1.id, { name: 'Updated NAS' });
    expect(listRcloneSources(db).find((s) => s.id === s1.id)?.name).toBe('Updated NAS');

    db.replaceSourceTracks(s1.id, [
      {
        id: 't_s1',
        title: 'Track S1',
        artist: 'Artist 1',
        album: 'Album 1',
        albumArtist: 'Artist 1',
        trackNumber: 1,
        discNumber: 1,
        year: 2024,
        duration: 200,
        format: 'FLAC',
        bitrate: 1200,
        sampleRate: 44100,
        bitDepth: 16,
        artworkPath: null,
        streamUrl: 'http://127.0.0.1:8080/1.flac',
        source: s1.id,
        sourcePath: '1.flac',
        size: 1000,
        modifiedAt: 100,
      },
    ]);
    db.replaceSourceTracks(s2.id, [
      {
        id: 't_s2',
        title: 'Track S2',
        artist: 'Artist 2',
        album: 'Album 2',
        albumArtist: 'Artist 2',
        trackNumber: 1,
        discNumber: 1,
        year: 2024,
        duration: 210,
        format: 'FLAC',
        bitrate: 1200,
        sampleRate: 44100,
        bitDepth: 16,
        artworkPath: null,
        streamUrl: 'http://127.0.0.1:8081/2.flac',
        source: s2.id,
        sourcePath: '2.flac',
        size: 1000,
        modifiedAt: 100,
      },
    ]);

    const registry = new SourceRegistry(db);
    expect(registry.get(s1.id)).toBeDefined();
    expect(registry.get(s2.id)).toBeDefined();
    expect(registry.get('local')).toBeDefined();

    // Removing s1 cleans s1 tracks without touching s2.
    removeRcloneSource(db, s1.id);
    registry.syncRcloneProviders();
    expect(registry.get(s1.id)).toBeUndefined();
    expect(registry.get(s2.id)).toBeDefined();
    expect(db.getTrackById('t_s1')).toBeNull();
    expect(db.getTrackById('t_s2')).not.toBeNull();

    db.close();
  });

  it('runs multiple rclone processes concurrently on distinct ports and kills all on stopAll', async () => {
    let nextPid = 1000;
    const killedPids: number[] = [];
    const spawnMock = vi.fn(() =>
      Object.assign(new EventEmitter(), {
        pid: nextPid++,
        stderr: new EventEmitter(),
        kill: vi.fn(),
      }) as unknown as ChildProcess,
    );
    const pool = new RcloneProcessPool({
      spawn: spawnMock as unknown as typeof import('node:child_process').spawn,
      killPid: (pid) => killedPids.push(pid),
      fetch: (async () => new Response('<html></html>', { status: 200 })) as unknown as typeof fetch,
      findPort: async (preferred) => preferred,
      fileExists: () => true,
    });

    const st1 = await pool.start('rcl_a', {
      rclonePath: 'C:\\rclone.exe',
      configPath: 'C:\\rclone.conf',
      remote: 'remoteA:Music',
      port: 8080,
      enabled: true,
      syncOnLaunch: false,
    });
    const st2 = await pool.start('rcl_b', {
      rclonePath: 'C:\\rclone.exe',
      configPath: 'C:\\rclone.conf',
      remote: 'remoteB:Lossless',
      port: 8081,
      enabled: true,
      syncOnLaunch: false,
    });

    expect(st1.state).toBe('running');
    expect(st1.baseUrl).toBe('http://127.0.0.1:8080');
    expect(st2.state).toBe('running');
    expect(st2.baseUrl).toBe('http://127.0.0.1:8081');

    await pool.stopAll();
    expect(killedPids).toEqual([1000, 1001]);
    expect(pool.getStatus('rcl_a').state).toBe('stopped');
    expect(pool.getStatus('rcl_b').state).toBe('stopped');
  });
});
