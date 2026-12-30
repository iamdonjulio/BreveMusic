import { app, type BrowserWindow, dialog, ipcMain, net, protocol } from 'electron';
import { existsSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  isRcloneSourceId,
  isValidSourceId,
  type SaveAlbumTagsRequest,
  type SourceConfigRecord,
  type SourceId,
  type SourcePlaybackState,
} from '@bitchord/shared/sources';
import { DEV } from '../appPaths';
import { CloudDownloadManager } from '../downloads/manager';
import { addLocalFolder, loadLocalConfig, removeLocalFolder, saveLocalConfig } from '../local/config';
import { LOCAL_SRC_SCHEME, localStreamUrl } from '../local/indexer';
import { handleLocalSourceRequest } from '../local/protocol';
import { clearDiagnosticLog, getLastDiagnosticError, getLogFilePath, initDiagnosticLog, logError, logInfo, logWarn, openDiagnosticLog } from '../logging/logger';
import { enrichTrackMetadata } from '../metadata/enrich';
import { readTrackDetailedTags, saveAlbumTags, saveTrackTags } from '../metadata/writer';
import { encodeRelativePath } from '../rclone/indexer';
import {
  createRcloneSource,
  getRcloneSource,
  listRcloneSources,
  loadRcloneDefaults,
  removeRcloneSource,
  resolveEffectiveRcloneConfig,
  saveRcloneDefaults,
  updateRcloneSource,
  type RcloneConfig,
  type RcloneDefaults,
  type RcloneSourceConfig,
} from '../rclone/config';
import { ARTWORK_SCHEME, LibraryDatabase } from './db';
import { SourceRegistry } from './registry';

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

let dbInstance: LibraryDatabase | null = null;
let registryInstance: SourceRegistry | null = null;
let downloadManagerInstance: CloudDownloadManager | null = null;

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

async function resolveLiveRcloneStreamUrl(track: { source: SourceId; sourcePath: string; streamUrl: string }): Promise<string> {
  if (!isRcloneSourceId(track.source)) return track.streamUrl;
  const db = getLibraryDb();
  const rclonePool = getSourceRegistry().rclonePool;
  let status = rclonePool.getStatus(track.source);
  if (!status.baseUrl) {
    const src = getRcloneSource(db, track.source);
    if (src?.enabled && src.remote.trim()) {
      status = await rclonePool.start(src.id, resolveEffectiveRcloneConfig(db, src)).catch(() => status);
    }
  }
  if (status.baseUrl) {
    const base = status.baseUrl.replace(/\/+$/, '');
    const rel = track.sourcePath.replace(/^\/+/, '');
    return `${base}/${encodeRelativePath(rel)}`;
  }
  return track.streamUrl;
}

export function getDownloadManager(): CloudDownloadManager {
  if (!downloadManagerInstance) {
    downloadManagerInstance = new CloudDownloadManager(getLibraryDb(), {
      resolveStreamUrl: resolveLiveRcloneStreamUrl,
    });
  }
  return downloadManagerInstance;
}

export async function closeLibraryDb(): Promise<void> {
  if (registryInstance) {
    await registryInstance.rclonePool.stopAll().catch(() => {});
  }
  dbInstance?.close();
  dbInstance = null;
  registryInstance = null;
  downloadManagerInstance = null;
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

export function registerLocalSourceProtocol(): void {
  const db = getLibraryDb();
  protocol.handle(LOCAL_SRC_SCHEME, (request) => handleLocalSourceRequest(request, db));
}

function buildRcloneEntry(db: LibraryDatabase, registry: SourceRegistry, src: RcloneSourceConfig) {
  return {
    ...src,
    status: registry.rclonePool.getStatus(src.id),
  };
}

export function serveLibrary(getMainWindow: () => BrowserWindow | null, fromPage: FromPage): void {
  initDiagnosticLog();
  const db = getLibraryDb();
  const registry = getSourceRegistry();
  const rclonePool = registry.rclonePool;
  const downloadManager = getDownloadManager();
  registerArtworkProtocol();
  registerLocalSourceProtocol();

  downloadManager.onChange((items) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('bitchord-cloud-downloads:change', items);
    }
  });

  const sendScanProgress = (progress: unknown) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('bitchord-library:scan-progress', progress);
    }
  };

  rclonePool.onStatusChange(({ statuses }) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('bitchord-rclone:statuses-change', statuses);
    }
  });

  // Silently start every enabled rclone source on launch, and run Sync on launch where configured.
  for (const src of listRcloneSources(db)) {
    if (!src.enabled || !src.remote.trim()) continue;
    const effective = resolveEffectiveRcloneConfig(db, src);
    void rclonePool
      .start(src.id, effective)
      .then(async (status) => {
        if (status.state !== 'running') return;
        const latest = getRcloneSource(db, src.id);
        if (!latest?.syncOnLaunch) return;
        const health = await rclonePool.healthCheck(src.id);
        if (!health.ok) return;
        await registry.scanSource(src.id, sendScanProgress, { force: false });
      })
      .catch((err) => {
        console.warn(`Breve: background rclone startup/sync failed for ${src.id}:`, err);
      });
  }

  // Quietly sync local folders on launch if enabled.
  const initialLocal = loadLocalConfig(db);
  if (initialLocal.folders.length > 0 && initialLocal.syncOnLaunch) {
    void registry.scanSource('local', sendScanProgress, { force: false }).catch((err) => {
      console.warn('Breve: background local folder sync failed:', err);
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
    if (!fromPage(event) || typeof id !== 'string' || !isValidSourceId(id)) return null;
    return db.getSourceConfig(id);
  });

  ipcMain.handle('bitchord-library:source-config-set', (event, record: unknown) => {
    if (!fromPage(event) || !record || typeof record !== 'object') return false;
    db.saveSourceConfig(record as SourceConfigRecord);
    return true;
  });

  ipcMain.handle('bitchord-library:scan', async (event, sourceId: unknown, options?: unknown) => {
    if (!fromPage(event) || typeof sourceId !== 'string' || !isValidSourceId(sourceId)) return null;
    const force = Boolean(options && typeof options === 'object' && (options as { force?: unknown }).force === true);
    return registry.scanSource(sourceId, sendScanProgress, { force });
  });

  ipcMain.handle('bitchord-library:health', async (event, sourceId: unknown) => {
    if (!fromPage(event) || typeof sourceId !== 'string' || !isValidSourceId(sourceId)) {
      return { ok: false, message: 'Invalid source' };
    }
    return registry.healthCheck(sourceId);
  });

  // ---- Local Folders IPC --------------------------------------------------------

  ipcMain.handle('bitchord-local:get-config', (event) => {
    return fromPage(event) ? loadLocalConfig(db) : null;
  });

  ipcMain.handle('bitchord-local:add-folder', async (event, folderPath?: unknown) => {
    if (!fromPage(event)) return null;
    let targetPath = typeof folderPath === 'string' && folderPath.trim() ? folderPath.trim() : '';
    if (!targetPath) {
      const win = getMainWindow();
      const result = await dialog.showOpenDialog(win ?? undefined!, {
        title: 'Select Music Folder',
        properties: ['openDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      targetPath = result.filePaths[0];
    }
    return addLocalFolder(db, targetPath);
  });

  ipcMain.handle('bitchord-local:remove-folder', (event, folderPath: unknown) => {
    if (!fromPage(event) || typeof folderPath !== 'string') return null;
    return removeLocalFolder(db, folderPath);
  });

  ipcMain.handle('bitchord-local:set-config', (event, patch: unknown) => {
    if (!fromPage(event) || !patch || typeof patch !== 'object') return null;
    const p = patch as { syncOnLaunch?: unknown };
    return saveLocalConfig(db, {
      ...(typeof p.syncOnLaunch === 'boolean' ? { syncOnLaunch: p.syncOnLaunch } : {}),
    });
  });

  // ---- Multi-source rclone IPC --------------------------------------------------

  ipcMain.handle('bitchord-rclone:list-sources', (event) => {
    if (!fromPage(event)) return [];
    return listRcloneSources(db).map((src) => buildRcloneEntry(db, registry, src));
  });

  ipcMain.handle('bitchord-rclone:get-defaults', (event) => {
    return fromPage(event) ? loadRcloneDefaults(db) : null;
  });

  ipcMain.handle('bitchord-rclone:set-defaults', async (event, patch: unknown) => {
    if (!fromPage(event) || !patch || typeof patch !== 'object') return null;
    const prev = loadRcloneDefaults(db);
    const next = saveRcloneDefaults(db, patch as Partial<RcloneDefaults>);
    const changed = prev.rclonePath !== next.rclonePath || prev.configPath !== next.configPath;
    if (changed) {
      for (const src of listRcloneSources(db)) {
        if (!src.enabled) continue;
        const usesDefault = !src.rclonePath.trim() || !src.configPath.trim();
        if (usesDefault) {
          void rclonePool.start(src.id, resolveEffectiveRcloneConfig(db, src));
        }
      }
    }
    return next;
  });

  ipcMain.handle('bitchord-rclone:create-source', async (event, input: unknown) => {
    if (!fromPage(event) || !input || typeof input !== 'object') return null;
    const raw = input as Partial<Omit<RcloneSourceConfig, 'id' | 'lastScannedAt'>> & { remote?: string };
    const created = createRcloneSource(db, {
      ...raw,
      remote: typeof raw.remote === 'string' ? raw.remote : 'myremote:Music',
    });
    registry.syncRcloneProviders();
    if (created.enabled && created.remote.trim()) {
      await rclonePool.start(created.id, resolveEffectiveRcloneConfig(db, created));
    }
    return buildRcloneEntry(db, registry, created);
  });

  ipcMain.handle('bitchord-rclone:update-source', async (event, id: unknown, patch: unknown) => {
    if (!fromPage(event) || typeof id !== 'string' || !isRcloneSourceId(id) || !patch || typeof patch !== 'object') {
      return null;
    }
    const prev = getRcloneSource(db, id);
    const next = updateRcloneSource(db, id, patch as Partial<RcloneConfig & { name?: string }>);
    if (!next) return null;
    registry.syncRcloneProviders();

    const serverConfigChanged =
      !prev ||
      prev.rclonePath !== next.rclonePath ||
      prev.configPath !== next.configPath ||
      prev.remote !== next.remote ||
      prev.port !== next.port;

    if (!next.enabled) {
      await rclonePool.stop(next.id);
    } else if (serverConfigChanged || rclonePool.getStatus(next.id).state !== 'running') {
      await rclonePool.start(next.id, resolveEffectiveRcloneConfig(db, next));
    }
    return buildRcloneEntry(db, registry, next);
  });

  ipcMain.handle('bitchord-rclone:remove-source', async (event, id: unknown) => {
    if (!fromPage(event) || typeof id !== 'string' || !isRcloneSourceId(id)) return false;
    await rclonePool.remove(id);
    removeRcloneSource(db, id);
    registry.syncRcloneProviders();
    return true;
  });

  ipcMain.handle('bitchord-rclone:start-source', async (event, id: unknown) => {
    if (!fromPage(event) || typeof id !== 'string' || !isRcloneSourceId(id)) return null;
    const next = updateRcloneSource(db, id, { enabled: true });
    if (!next) return null;
    return rclonePool.start(next.id, resolveEffectiveRcloneConfig(db, next));
  });

  ipcMain.handle('bitchord-rclone:stop-source', async (event, id: unknown) => {
    if (!fromPage(event) || typeof id !== 'string' || !isRcloneSourceId(id)) return null;
    updateRcloneSource(db, id, { enabled: false });
    await rclonePool.stop(id);
    return rclonePool.getStatus(id);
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

  // ---- Offline-first stream resolution & Cloud Downloads IPC -------------------

  ipcMain.handle('bitchord-library:resolve-stream', async (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string' || !trackId) return null;
    const track = db.getTrackById(trackId);
    if (!track) return null;
    const downloadedPath = db.getCompletedDownloadPath(trackId);
    if (downloadedPath) {
      return { url: localStreamUrl(trackId), isLocal: true, localPath: downloadedPath };
    }
    if (track.source === 'local') {
      return { url: localStreamUrl(trackId), isLocal: true, localPath: track.sourcePath };
    }
    const liveUrl = await resolveLiveRcloneStreamUrl(track);
    return { url: liveUrl, isLocal: false, localPath: null };
  });

  ipcMain.handle('bitchord-cloud-downloads:list', (event) => {
    return fromPage(event) ? downloadManager.listDownloads() : [];
  });

  ipcMain.handle('bitchord-cloud-downloads:get', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return null;
    return downloadManager.getDownload(trackId);
  });

  ipcMain.handle('bitchord-cloud-downloads:queue-track', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return null;
    return downloadManager.queueTrack(trackId);
  });

  ipcMain.handle('bitchord-cloud-downloads:queue-album', (event, albumId: unknown) => {
    if (!fromPage(event) || typeof albumId !== 'string') return [];
    return downloadManager.queueAlbum(albumId);
  });

  ipcMain.handle('bitchord-cloud-downloads:cancel', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return false;
    return downloadManager.cancelDownload(trackId);
  });

  ipcMain.handle('bitchord-cloud-downloads:retry', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return null;
    return downloadManager.retryDownload(trackId);
  });

  ipcMain.handle('bitchord-cloud-downloads:delete', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return false;
    return downloadManager.deleteLocalCopy(trackId);
  });

  ipcMain.handle('bitchord-cloud-downloads:get-dir', (event) => {
    return fromPage(event) ? downloadManager.getDownloadsDir() : '';
  });

  ipcMain.handle('bitchord-cloud-downloads:set-dir', (event, dir: unknown) => {
    if (!fromPage(event) || typeof dir !== 'string') return null;
    return downloadManager.setDownloadsDir(dir);
  });

  ipcMain.handle('bitchord-cloud-downloads:pick-dir', async (event) => {
    if (!fromPage(event)) return null;
    const win = getMainWindow();
    const result = await dialog.showOpenDialog(win ?? undefined!, {
      title: 'Select Downloads Folder',
      defaultPath: downloadManager.getDownloadsDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return downloadManager.setDownloadsDir(result.filePaths[0]);
  });

  ipcMain.handle('bitchord-cloud-downloads:open-dir', (event) => {
    return fromPage(event) ? downloadManager.openDownloadsFolder() : false;
  });

  // ---- Embedded Metadata / Tag Editing IPC -------------------------------------

  ipcMain.handle('bitchord-metadata:read', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return null;
    return readTrackDetailedTags(db, trackId);
  });

  ipcMain.handle('bitchord-metadata:save', (event, trackId: unknown, edits: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string' || !edits || typeof edits !== 'object') {
      throw new Error('Invalid tag save request');
    }
    return saveTrackTags(db, trackId, edits as Record<string, unknown>, { background: true });
  });

  ipcMain.handle('bitchord-metadata:save-album', (event, req: unknown) => {
    if (!fromPage(event) || !req || typeof req !== 'object') {
      throw new Error('Invalid album tag save request');
    }
    const r = req as Partial<SaveAlbumTagsRequest>;
    if (!r.albumId || !r.album) {
      throw new Error('albumId and album are required');
    }
    return saveAlbumTags(db, r as SaveAlbumTagsRequest, { background: true });
  });

  ipcMain.handle('bitchord-metadata:enrich', (event, req: unknown) => {
    if (!fromPage(event) || !req || typeof req !== 'object') {
      throw new Error('Invalid enrich request');
    }
    const r = req as {
      title?: string;
      artist?: string | null;
      album?: string | null;
      releaseId?: string | null;
      artworkUrl?: string | null;
      needArtwork?: boolean;
      needLyrics?: boolean;
    };
    return enrichTrackMetadata({
      title: String(r.title ?? ''),
      artist: r.artist ?? null,
      album: r.album ?? null,
      releaseId: r.releaseId ?? null,
      artworkUrl: r.artworkUrl ?? null,
      needArtwork: r.needArtwork,
      needLyrics: r.needLyrics,
    });
  });

  // ---- Diagnostic Logs IPC -----------------------------------------------------

  ipcMain.handle('bitchord-logs:open', (event) => {
    return fromPage(event) ? openDiagnosticLog() : false;
  });

  ipcMain.handle('bitchord-logs:clear', (event) => {
    return fromPage(event) ? clearDiagnosticLog() : false;
  });

  ipcMain.handle('bitchord-logs:info', (event) => {
    return fromPage(event) ? { path: getLogFilePath(), lastError: getLastDiagnosticError() } : null;
  });

  ipcMain.handle('bitchord-logs:write', (event, level: unknown, scope: unknown, message: unknown) => {
    if (!fromPage(event) || typeof message !== 'string') return false;
    const s = typeof scope === 'string' && scope ? scope : 'app';
    if (level === 'ERROR') logError(s, message);
    else if (level === 'WARN') logWarn(s, message);
    else logInfo(s, message);
    return true;
  });

  // ---- Local SQLite Playlists IPC ----------------------------------------------

  ipcMain.handle('bitchord-playlists:list', (event) => {
    return fromPage(event) ? db.listPlaylists() : [];
  });

  ipcMain.handle('bitchord-playlists:get', (event, id: unknown) => {
    if (!fromPage(event) || typeof id !== 'string') return null;
    return db.getPlaylistDetail(id);
  });

  ipcMain.handle('bitchord-playlists:create', (event, title: unknown, trackIds: unknown, description: unknown) => {
    if (!fromPage(event) || typeof title !== 'string') return null;
    const ids = Array.isArray(trackIds) ? trackIds.filter((x): x is string => typeof x === 'string') : [];
    const desc = typeof description === 'string' ? description : '';
    return db.createPlaylist(title, ids, desc);
  });

  ipcMain.handle('bitchord-playlists:add-tracks', (event, playlistId: unknown, trackIds: unknown) => {
    if (!fromPage(event) || typeof playlistId !== 'string' || !Array.isArray(trackIds)) return false;
    db.addToPlaylist(playlistId, trackIds.filter((x): x is string => typeof x === 'string'));
    return true;
  });

  ipcMain.handle('bitchord-playlists:remove-track', (event, playlistId: unknown, trackId: unknown) => {
    if (!fromPage(event) || typeof playlistId !== 'string' || typeof trackId !== 'string') return false;
    return db.removeFromPlaylist(playlistId, trackId);
  });

  ipcMain.handle('bitchord-playlists:delete', (event, playlistId: unknown) => {
    if (!fromPage(event) || typeof playlistId !== 'string') return false;
    return db.deletePlaylist(playlistId);
  });

  ipcMain.handle('bitchord-library:record-play', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return false;
    db.recordPlay(trackId);
    return true;
  });

  ipcMain.handle('bitchord-library:recently-played', (event, limit: unknown) => {
    if (!fromPage(event)) return [];
    const n = typeof limit === 'number' && Number.isFinite(limit) ? limit : 30;
    return db.getRecentlyPlayed(n);
  });

  ipcMain.handle('bitchord-library:is-liked', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return false;
    return db.isTrackLiked(trackId);
  });

  ipcMain.handle('bitchord-library:set-liked', (event, trackId: unknown, liked: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string') return false;
    return db.setTrackLiked(trackId, Boolean(liked));
  });

  ipcMain.handle('bitchord-library:liked-ids', (event) => {
    return fromPage(event) ? db.getLikedTrackIds() : [];
  });
}
