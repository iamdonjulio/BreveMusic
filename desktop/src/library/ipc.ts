import { app, type BrowserWindow, ipcMain, net, protocol } from 'electron';
import { existsSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SourceConfigRecord, SourceId, SourcePlaybackState } from '@bitchord/shared/sources';
import { DEV } from '../appPaths';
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

export function closeLibraryDb(): void {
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
  registerArtworkProtocol();

  ipcMain.handle('bitchord-library:tracks', (event, limit?: unknown, offset?: unknown) => {
    if (!fromPage(event)) return [];
    const l = typeof limit === 'number' && Number.isFinite(limit) ? limit : 500;
    const o = typeof offset === 'number' && Number.isFinite(offset) ? offset : 0;
    return db.getTracks(l, o);
  });

  ipcMain.handle('bitchord-library:track', (event, id: unknown) => {
    if (!fromPage(event) || typeof id !== 'string') return null;
    return db.getTrackById(id);
  });

  ipcMain.handle('bitchord-library:albums', (event) => {
    return fromPage(event) ? db.getAlbums() : [];
  });

  ipcMain.handle('bitchord-library:album', (event, albumId: unknown) => {
    if (!fromPage(event) || typeof albumId !== 'string') return null;
    return db.getAlbumDetail(albumId);
  });

  ipcMain.handle('bitchord-library:artists', (event) => {
    return fromPage(event) ? db.getArtists() : [];
  });

  ipcMain.handle('bitchord-library:artist', (event, idOrName: unknown) => {
    if (!fromPage(event) || typeof idOrName !== 'string') return null;
    return db.getArtistDetail(idOrName);
  });

  ipcMain.handle('bitchord-library:search', (event, query: unknown) => {
    if (!fromPage(event) || typeof query !== 'string') return { tracks: [], albums: [], artists: [] };
    return db.searchLibrary(query);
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

  ipcMain.handle('bitchord-library:scan', async (event, sourceId: unknown) => {
    if (!fromPage(event) || (sourceId !== 'rclone' && sourceId !== 'jellyfin')) return null;
    return registry.scanSource(sourceId as SourceId, (progress) => {
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('bitchord-library:scan-progress', progress);
      }
    });
  });

  ipcMain.handle('bitchord-library:health', async (event, sourceId: unknown) => {
    if (!fromPage(event) || (sourceId !== 'rclone' && sourceId !== 'jellyfin')) {
      return { ok: false, message: 'Invalid source' };
    }
    return registry.healthCheck(sourceId as SourceId);
  });
}
