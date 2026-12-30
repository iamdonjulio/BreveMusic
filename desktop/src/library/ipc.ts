import { app, type BrowserWindow, dialog, ipcMain, net, protocol } from 'electron';
import { existsSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SourceConfigRecord, SourceId, SourcePlaybackState } from '@bitchord/shared/sources';
import { DEV } from '../appPaths';
import { loadRcloneConfig, saveRcloneConfig, type RcloneConfig } from '../rclone/config';
import { ARTWORK_SCHEME, LibraryDatabase } from './db';
import { SourceRegistry } from './registry';

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

let dbInstance: LibraryDatabase | null = null;
let registryInstance: SourceRegistry | null = null;

export function getLibraryDb(): LibraryDatabase {
  if (!dbInstance) {
    const userData = app.getPath('userData');
    const dbFile = DEV ? 'library-dev.sqlite' : 'library.sqlite';
    const artworkDir = join(userData, DEV ? 'artwork-cache-dev' : 'artwork-cache');
    dbInstance = new LibraryDatabase(join(userData, dbFile), artworkDir);
  }
  return dbInstance;
}

export function getSourceRegistry(): SourceRegistry {
  if (!registryInstance) {
    registryInstance = new SourceRegistry(getLibraryDb());
  }
  return registryInstance;
}

export async function closeLibraryDb(): Promise<void> {
  if (registryInstance) {
    await registryInstance.rcloneManager.stop().catch(() => {});
  }
  dbInstance?.close();
  dbInstance = null;
  registryInstance = null;
}

export function registerArtworkProtocol(): void {
  const db = getLibraryDb();
  const root = normalize(db.artworkDir);
  protocol.handle(ARTWORK_SCHEME, (request) => {
    try {
      const parsed = new URL(request.url);
      const file = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      if (!file || file.includes('/') || file.includes('\\')) return new Response('Not found', { status: 404 });
      const target = normalize(join(root, file));
      if (!target.startsWith(root + sep) || !existsSync(target)) {
        return new Response('Not found', { status: 404 });
      }
      return net.fetch(pathToFileURL(target).href);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
  });
}

export function serveLibrary(getMainWindow: () => BrowserWindow | null, fromPage: FromPage): void {
  const db = getLibraryDb();
  const registry = getSourceRegistry();
  const rclone = registry.rcloneManager;
  registerArtworkProtocol();

  rclone.onStatusChange((status) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('bitchord-rclone:status-change', status);
    }
  });

  const sendScanProgress = (progress: unknown) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('bitchord-library:scan-progress', progress);
    }
  };

  // Silently start rclone serve http on launch if configured and enabled, then optionally run incremental sync.
  const initialRclone = loadRcloneConfig(db);
  if (initialRclone.enabled && initialRclone.remote.trim()) {
    void rclone
      .start(initialRclone)
      .then(async (status) => {
        if (status.state !== 'running') return;
        const latest = loadRcloneConfig(db);
        if (!latest.syncOnLaunch) return;
        const health = await rclone.healthCheck();
        if (!health.ok) return;
        await registry.scanSource('rclone', sendScanProgress, { force: false });
      })
      .catch((err) => {
        console.warn('BitChord: background rclone startup/sync failed:', err);
      });
  }

  ipcMain.handle('bitchord-library:tracks', (event, limit?: unknown, offset?: unknown) => {
    if (!fromPage(event)) return [];
    const l = typeof limit === 'number' && Number.isFinite(limit) ? limit : 500;
    const o = typeof offset === 'number' && Number.isFinite(offset) ? offset : 0;
    return db.getTracks(l, o).map((t) => registry.resolveTrack(t));
  });

  ipcMain.handle('bitchord-library:track', (event, id: unknown) => {
    if (!fromPage(event) || typeof id !== 'string') return null;
    const track = db.getTrackById(id);
    return track ? registry.resolveTrack(track) : null;
  });

  ipcMain.handle('bitchord-library:albums', (event) => {
    return fromPage(event) ? db.getAlbums() : [];
  });

  ipcMain.handle('bitchord-library:album', (event, albumId: unknown) => {
    if (!fromPage(event) || typeof albumId !== 'string') return null;
    const detail = db.getAlbumDetail(albumId);
    if (!detail) return null;
    return { album: detail.album, tracks: detail.tracks.map((t) => registry.resolveTrack(t)) };
  });

  ipcMain.handle('bitchord-library:artists', (event) => {
    return fromPage(event) ? db.getArtists() : [];
  });

  ipcMain.handle('bitchord-library:artist', (event, idOrName: unknown) => {
    if (!fromPage(event) || typeof idOrName !== 'string') return null;
    const detail = db.getArtistDetail(idOrName);
    if (!detail) return null;
    return {
      artist: detail.artist,
      albums: detail.albums,
      tracks: detail.tracks.map((t) => registry.resolveTrack(t)),
    };
  });

  ipcMain.handle('bitchord-library:search', (event, query: unknown) => {
    if (!fromPage(event) || typeof query !== 'string') return { tracks: [], albums: [], artists: [] };
    const res = db.searchLibrary(query);
    return { ...res, tracks: res.tracks.map((t) => registry.resolveTrack(t)) };
  });

  ipcMain.handle('bitchord-library:playback-get', (event) => {
    return fromPage(event) ? db.getPlaybackState() : null;
  });

  ipcMain.handle('bitchord-library:playback-set', (event, state: unknown) => {
    if (!fromPage(event) || !state || typeof state !== 'object') return false;
    db.savePlaybackState(state as SourcePlaybackState);
    return true;
  });

  ipcMain.handle('bitchord-library:sources', (event) => {
    return fromPage(event) ? db.listSources() : [];
  });

  ipcMain.handle('bitchord-library:source-config-get', (event, id: unknown) => {
    if (!fromPage(event) || (id !== 'rclone' && id !== 'jellyfin')) return null;
    return db.getSourceConfig(id);
  });

  ipcMain.handle('bitchord-library:source-config-set', (event, record: unknown) => {
    if (!fromPage(event) || !record || typeof record !== 'object') return false;
    db.saveSourceConfig(record as SourceConfigRecord);
    return true;
  });

  ipcMain.handle('bitchord-library:scan', async (event, sourceId: unknown, options?: unknown) => {
    if (!fromPage(event) || (sourceId !== 'rclone' && sourceId !== 'jellyfin')) return null;
    const force = Boolean(options && typeof options === 'object' && (options as { force?: unknown }).force === true);
    return registry.scanSource(sourceId as SourceId, sendScanProgress, { force });
  });

  ipcMain.handle('bitchord-library:health', async (event, sourceId: unknown) => {
    if (!fromPage(event) || (sourceId !== 'rclone' && sourceId !== 'jellyfin')) {
      return { ok: false, message: 'Invalid source' };
    }
    return registry.healthCheck(sourceId as SourceId);
  });

  // ---- rclone process & settings IPC --------------------------------------------

  ipcMain.handle('bitchord-rclone:get-config', (event) => {
    return fromPage(event) ? loadRcloneConfig(db) : null;
  });

  ipcMain.handle('bitchord-rclone:set-config', async (event, patch: unknown) => {
    if (!fromPage(event) || !patch || typeof patch !== 'object') return null;
    const prev = loadRcloneConfig(db);
    const next = saveRcloneConfig(db, patch as Partial<RcloneConfig>);
    const serverConfigChanged =
      prev.rclonePath !== next.rclonePath ||
      prev.configPath !== next.configPath ||
      prev.remote !== next.remote ||
      prev.port !== next.port;
    if (!next.enabled) {
      await rclone.stop();
    } else if (serverConfigChanged || rclone.getStatus().state !== 'running') {
      await rclone.start(next);
    }
    return next;
  });

  ipcMain.handle('bitchord-rclone:status', (event) => {
    return fromPage(event) ? rclone.getStatus() : null;
  });

  ipcMain.handle('bitchord-rclone:start', async (event) => {
    if (!fromPage(event)) return null;
    const next = saveRcloneConfig(db, { enabled: true });
    return rclone.start(next);
  });

  ipcMain.handle('bitchord-rclone:stop', async (event) => {
    if (!fromPage(event)) return null;
    saveRcloneConfig(db, { enabled: false });
    await rclone.stop();
    return rclone.getStatus();
  });

  ipcMain.handle('bitchord-rclone:pick-file', async (event, kind: unknown) => {
    if (!fromPage(event) || (kind !== 'exe' && kind !== 'conf')) return null;
    const win = getMainWindow();
    const filters =
      kind === 'exe'
        ? [{ name: 'rclone executable', extensions: ['exe'] }, { name: 'All Files', extensions: ['*'] }]
        : [{ name: 'rclone config', extensions: ['conf'] }, { name: 'All Files', extensions: ['*'] }];
    const result = await dialog.showOpenDialog(win ?? undefined!, {
      title: kind === 'exe' ? 'Select rclone.exe' : 'Select rclone.conf',
      properties: ['openFile'],
      filters,
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });
}
