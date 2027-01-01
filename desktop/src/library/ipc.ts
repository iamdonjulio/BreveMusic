import { app, type BrowserWindow, dialog, ipcMain, nativeImage, net, protocol } from 'electron';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ENABLE_CLOUD_WRITEBACK,
  ENABLE_RCLONE_UI,
  isRcloneSourceId,
  isValidSourceId,
  type SaveAlbumTagsRequest,
  type SourceConfigRecord,
  type SourceId,
  type SourcePlaybackState,
} from '@bitchord/shared/sources';
import { DEV } from '../appPaths';
import { CloudDownloadManager } from '../downloads/manager';
import {
  disconnectGoogleDrive,
  getGdriveAuthStatus,
  saveGdriveClientCredentials,
  startGoogleDriveAuth,
} from '../gdrive/auth';
import { ensureGdriveTrackArtwork, gdriveAlbumLazyArtworkUrl } from '../gdrive/artwork';
import { listDriveSubfolders, loadGdriveFolders, saveGdriveFolders } from '../gdrive/indexer';
import {
  GDRIVE_SRC_SCHEME,
  gdriveStreamUrl,
  handleGdriveSourceRequest,
  setActiveGdriveStreamTrack,
} from '../gdrive/protocol';
import { addLocalFolder, loadLocalConfig, removeLocalFolder, saveLocalConfig } from '../local/config';
import { LOCAL_SRC_SCHEME, localStreamUrl } from '../local/indexer';
import { handleLocalSourceRequest } from '../local/protocol';
import { clearDiagnosticLog, getLastDiagnosticError, getLogFilePath, initDiagnosticLog, logError, logInfo, logWarn, openDiagnosticLog } from '../logging/logger';
import { enrichTrackMetadata } from '../metadata/enrich';
import { AudiometaRateLimitError, batchEnrichAudiometa, resolveAudiometaForTrack } from '../metadata/audiometa';
import { WritebackManager } from '../metadata/writebackQueue';
import { readTrackDetailedTags, registerWritebackNotifier, saveAlbumTags, saveTrackTags } from '../metadata/writer';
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
    dbInstance = new LibraryDatabase(join(userData, dbFile), artworkDir, { hideRclone: !ENABLE_RCLONE_UI });
  }
  return dbInstance;
}

export function getSourceRegistry(): SourceRegistry {
  if (!registryInstance) {
    registryInstance = new SourceRegistry(getLibraryDb(), undefined, { enableRclone: ENABLE_RCLONE_UI });
  }
  return registryInstance;
}

async function resolveLiveRcloneStreamUrl(
  track: { source: SourceId; sourcePath: string; streamUrl: string },
): Promise<{ url: string | null; reason?: string }> {
  if (!isRcloneSourceId(track.source)) return { url: track.streamUrl || null };
  const db = getLibraryDb();
  const rclonePool = getSourceRegistry().rclonePool;
  let status = rclonePool.getStatus(track.source);

  // If currently starting, wait up to 5s for the in-progress startup to finish instead of restarting it.
  if (status.state === 'starting') {
    const deadline = Date.now() + 5000;
    while (status.state === 'starting' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      status = rclonePool.getStatus(track.source);
    }
  }

  const startSource = async () => {
    const src = getRcloneSource(db, track.source);
    if (!src?.enabled || !src.remote.trim()) {
      return { ...status, state: 'error' as const, baseUrl: null, error: `Source ${track.source} is disabled or missing remote` };
    }
    const startPromise = rclonePool.start(src.id, resolveEffectiveRcloneConfig(db, src)).catch((err) => {
      return { ...status, state: 'error' as const, baseUrl: null, error: err instanceof Error ? err.message : String(err) };
    });
    return Promise.race([
      startPromise,
      new Promise<typeof status>((resolve) =>
        setTimeout(() => resolve({ ...status, baseUrl: null, error: 'Timed out starting rclone HTTP server (5000ms)' }), 5000),
      ),
    ]);
  };

  if (status.state !== 'running' || !status.baseUrl) {
    status = await startSource();
  }

  if (status.state === 'running' && status.baseUrl) {
    const health = await rclonePool.healthCheck(track.source).catch(() => ({ ok: false, message: 'Health check failed' }));
    if (!health.ok) {
      status = await startSource();
      const recheck =
        status.state === 'running' && status.baseUrl
          ? await rclonePool.healthCheck(track.source).catch(() => ({ ok: false, message: 'Health check failed' }))
          : { ok: false, message: status.error || 'rclone not running' };
      if (!recheck.ok) {
        return { url: null, reason: recheck.message || status.error || 'rclone HTTP server is not reachable' };
      }
    }
    const base = status.baseUrl!.replace(/\/+$/, '');
    const rel = track.sourcePath.replace(/^\/+/, '');
    return { url: `${base}/${encodeRelativePath(rel)}` };
  }

  return { url: null, reason: status.error || `rclone server not running (${status.state})` };
}

export function getDownloadManager(): CloudDownloadManager {
  if (!downloadManagerInstance) {
    downloadManagerInstance = new CloudDownloadManager(getLibraryDb(), {
      resolveStreamUrl: async (track) => (await resolveLiveRcloneStreamUrl(track)).url,
    });
  }
  return downloadManagerInstance;
}

let writebackManagerInstance: WritebackManager | null = null;

export function getWritebackManager(): WritebackManager {
  if (!writebackManagerInstance) {
    writebackManagerInstance = new WritebackManager(getLibraryDb());
  }
  return writebackManagerInstance;
}

export async function closeLibraryDb(): Promise<void> {
  writebackManagerInstance?.stop();
  writebackManagerInstance = null;
  if (registryInstance) {
    await registryInstance.rclonePool.stopAll().catch(() => {});
  }
  dbInstance?.close();
  dbInstance = null;
  registryInstance = null;
  downloadManagerInstance = null;
}

async function serveCachedArtworkFile(file: string, wParam: number, root: string): Promise<Response> {
  if (!file || file.includes('/') || file.includes('\\')) return new Response('Not found', { status: 404 });
  const target = normalize(join(root, file));
  if (!target.startsWith(root + sep) || !existsSync(target)) {
    return new Response('Not found', { status: 404 });
  }
  if (Number.isFinite(wParam) && wParam >= 60 && wParam <= 1024) {
    const thumbName = `thumb_${wParam}_${file.replace(/\.[^.]+$/, '')}.jpg`;
    const thumbPath = normalize(join(root, thumbName));
    if (thumbPath.startsWith(root + sep) && existsSync(thumbPath)) {
      return net.fetch(pathToFileURL(thumbPath).href);
    }
    try {
      const img = nativeImage.createFromPath(target);
      const size = img.getSize();
      if (!img.isEmpty() && (size.width > wParam || size.height > wParam)) {
        const resized = img.resize({ width: wParam, quality: 'good' });
        const jpg = resized.toJPEG(85);
        await writeFile(thumbPath, jpg).catch(() => {});
        return new Response(new Uint8Array(jpg), {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000' },
        });
      }
    } catch {
      // Fall back to original file
    }
  }
  return net.fetch(pathToFileURL(target).href);
}

export function registerArtworkProtocol(): void {
  const db = getLibraryDb();
  const root = normalize(db.artworkDir);
  protocol.handle(ARTWORK_SCHEME, async (request) => {
    try {
      const parsed = new URL(request.url);
      const wParam = Number.parseInt(parsed.searchParams.get('w') ?? '', 10);

      if (parsed.hostname === 'gdrive') {
        const trackId = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
        const artUrl = await ensureGdriveTrackArtwork(trackId, db);
        if (!artUrl || !artUrl.startsWith(`${ARTWORK_SCHEME}://art/`)) {
          return new Response('Not found', { status: 404 });
        }
        const file = decodeURIComponent(artUrl.slice(`${ARTWORK_SCHEME}://art/`.length));
        return serveCachedArtworkFile(file, wParam, root);
      }

      if (parsed.hostname === 'gdrive-album') {
        const albumId = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
        const detail = db.getAlbumDetail(albumId);
        const firstTrack = detail?.tracks.find((t) => t.source === 'gdrive');
        if (!firstTrack) {
          return new Response('Not found', { status: 404 });
        }
        const artUrl = await ensureGdriveTrackArtwork(firstTrack.id, db);
        if (!artUrl || !artUrl.startsWith(`${ARTWORK_SCHEME}://art/`)) {
          return new Response('Not found', { status: 404 });
        }
        const file = decodeURIComponent(artUrl.slice(`${ARTWORK_SCHEME}://art/`.length));
        return serveCachedArtworkFile(file, wParam, root);
      }

      const file = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      return serveCachedArtworkFile(file, wParam, root);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
  });
}

export function registerLocalSourceProtocol(): void {
  const db = getLibraryDb();
  protocol.handle(LOCAL_SRC_SCHEME, (request) => handleLocalSourceRequest(request, db));
}

export function registerGdriveSourceProtocol(): void {
  const db = getLibraryDb();
  const electronFetch: typeof fetch = (input, init) =>
    net.fetch(
      typeof input === 'string' || input instanceof Request ? input : input.href,
      init as Parameters<typeof net.fetch>[1],
    );
  protocol.handle(GDRIVE_SRC_SCHEME, (request) => handleGdriveSourceRequest(request, db, electronFetch));
}

function buildRcloneEntry(db: LibraryDatabase, registry: SourceRegistry, src: RcloneSourceConfig) {
  return {
    ...src,
    trackCount: db.countSourceTracks(src.id),
    status: registry.rclonePool.getStatus(src.id),
  };
}

export function serveLibrary(getMainWindow: () => BrowserWindow | null, fromPage: FromPage): void {
  initDiagnosticLog();
  const db = getLibraryDb();
  const registry = getSourceRegistry();
  const rclonePool = registry.rclonePool;
  const downloadManager = getDownloadManager();
  const writebackManager = getWritebackManager();
  registerWritebackNotifier(() => writebackManager.kick());
  registerArtworkProtocol();
  registerLocalSourceProtocol();
  registerGdriveSourceProtocol();

  writebackManager.onChange((summary) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('bitchord-metadata:writeback-change', summary);
    }
  });
  if (ENABLE_CLOUD_WRITEBACK) {
    writebackManager.start();
  }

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

  const broadcastDurationUpdated = (id: string, duration: number | null) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('track:duration-updated', { id, duration });
    }
  };

  rclonePool.onStatusChange(({ statuses }) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('bitchord-rclone:statuses-change', statuses);
    }
  });

  // Silently start every enabled rclone source on launch, and run Sync on launch where configured.
  if (ENABLE_RCLONE_UI) {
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
    if (!fromPage(event)) return [];
    return db.getAlbums().map((album) =>
      album.source === 'gdrive' && !album.artworkPath
        ? { ...album, artworkPath: gdriveAlbumLazyArtworkUrl(album.id) }
        : album,
    );
  });

  ipcMain.handle('bitchord-library:album', (event, albumId: unknown) => {
    if (!fromPage(event) || typeof albumId !== 'string') return null;
    const detail = db.getAlbumDetail(albumId);
    if (!detail) return null;
    const album =
      detail.album.source === 'gdrive' && !detail.album.artworkPath
        ? { ...detail.album, artworkPath: gdriveAlbumLazyArtworkUrl(detail.album.id) }
        : detail.album;
    return { album, tracks: detail.tracks.map((t) => registry.resolveTrack(t)) };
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

  let activeScanAbort: AbortController | null = null;

  ipcMain.handle('bitchord-library:scan', async (event, sourceId: unknown, options?: unknown) => {
    if (!fromPage(event) || typeof sourceId !== 'string' || !isValidSourceId(sourceId)) return null;
    const force = Boolean(options && typeof options === 'object' && (options as { force?: unknown }).force === true);
    activeScanAbort = new AbortController();
    try {
      return await registry.scanSource(sourceId, sendScanProgress, { force, signal: activeScanAbort.signal });
    } finally {
      activeScanAbort = null;
    }
  });

  ipcMain.handle('bitchord-library:cancel-scan', (event) => {
    if (!fromPage(event)) return false;
    if (activeScanAbort) {
      activeScanAbort.abort();
      return true;
    }
    return false;
  });

  ipcMain.handle('bitchord-library:clear-source', (event, sourceId: unknown) => {
    if (!fromPage(event) || typeof sourceId !== 'string' || !isValidSourceId(sourceId)) return null;
    if (activeScanAbort) {
      activeScanAbort.abort();
      activeScanAbort = null;
    }
    const res = db.clearSourceTracks(sourceId);
    const payload = { source: sourceId, removedTracks: res.removedTracks, removedIds: res.removedIds };
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('bitchord-library:source-cleared', payload);
    }
    return payload;
  });

  ipcMain.handle('bitchord-library:health', async (event, sourceId: unknown) => {
    if (!fromPage(event) || typeof sourceId !== 'string' || !isValidSourceId(sourceId)) {
      return { ok: false, message: 'Invalid source' };
    }
    return registry.healthCheck(sourceId);
  });

  // ---- Local Folders IPC --------------------------------------------------------

  ipcMain.handle('bitchord-local:get-config', (event) => {
    if (!fromPage(event)) return null;
    return {
      ...loadLocalConfig(db),
      trackCount: db.countSourceTracks('local'),
    };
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
    const t0 = Date.now();
    const track = db.getTrackById(trackId);
    if (!track) return null;
    const downloadedPath = db.getCompletedDownloadPath(trackId);
    if (downloadedPath) {
      console.log(`[${new Date().toISOString()}] [stream] start track=${trackId} mode=offline-copy ms=${Date.now() - t0}`);
      return { url: localStreamUrl(trackId), isLocal: true, localPath: downloadedPath };
    }
    if (track.source === 'local') {
      setActiveGdriveStreamTrack(null);
      console.log(`[${new Date().toISOString()}] [stream] start track=${trackId} mode=local ms=${Date.now() - t0}`);
      return { url: localStreamUrl(trackId), isLocal: true, localPath: track.sourcePath };
    }
    if (track.source === 'gdrive') {
      const streamGen = setActiveGdriveStreamTrack(trackId);
      if (!track.artworkPath) {
        void ensureGdriveTrackArtwork(trackId, db).catch(() => {});
      }
      console.log(
        `[${new Date().toISOString()}] [stream] start track=${trackId} mode=gdrive format=${track.format ?? 'unknown'} path=${track.sourcePath} ms=${Date.now() - t0}`,
      );
      return { url: gdriveStreamUrl(trackId, streamGen), isLocal: false, localPath: null };
    }
    setActiveGdriveStreamTrack(null);
    const live = await resolveLiveRcloneStreamUrl(track);
    if (!live.url) {
      console.warn(
        `[${new Date().toISOString()}] [stream] failed track=${trackId} source=${track.source} reason=${live.reason ?? 'unknown'}`,
      );
      return null;
    }
    console.log(
      `[${new Date().toISOString()}] [stream] start track=${trackId} source=${track.source} ms=${Date.now() - t0} url=${live.url}`,
    );
    return { url: live.url, isLocal: false, localPath: null };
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

  ipcMain.handle('bitchord-metadata:writeback-status', (event) => {
    return fromPage(event) ? writebackManager.getSummary() : { pending: 0, inProgress: 0, synced: 0, failed: 0, conflict: 0, jobs: [] };
  });

  ipcMain.handle('bitchord-metadata:writeback-retry', (event) => {
    return fromPage(event) ? writebackManager.retryFailed() : 0;
  });

  ipcMain.handle(
    'bitchord-metadata:writeback-resolve-conflict',
    async (event, jobId: unknown, resolution: unknown) => {
      if (
        !fromPage(event) ||
        typeof jobId !== 'string' ||
        (resolution !== 'keep-mine' && resolution !== 'use-remote')
      ) {
        return false;
      }
      const res = db.resolveWritebackConflict(jobId, resolution);
      if (!res) return false;
      if (resolution === 'keep-mine') {
        writebackManager.kick();
      } else {
        void registry.scanSource(res.source, sendScanProgress, { force: false }).catch(() => {});
      }
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('bitchord-metadata:writeback-change', writebackManager.getSummary());
      }
      return true;
    },
  );

  ipcMain.handle('bitchord-metadata:enrich', (event, req: unknown) => {
    if (!fromPage(event) || !req || typeof req !== 'object') {
      throw new Error('Invalid enrich request');
    }
    const r = req as {
      title?: string;
      artist?: string | null;
      album?: string | null;
      isrc?: string | null;
      releaseId?: string | null;
      artworkUrl?: string | null;
      provider?: 'auto' | 'musicbrainz' | 'itunes' | 'deezer' | 'audiometa';
      includeTracks?: boolean;
      needArtwork?: boolean;
      needLyrics?: boolean;
    };
    return enrichTrackMetadata(
      {
        title: String(r.title ?? ''),
        artist: r.artist ?? null,
        album: r.album ?? null,
        isrc: r.isrc ?? null,
        releaseId: r.releaseId ?? null,
        artworkUrl: r.artworkUrl ?? null,
        provider: r.provider,
        includeTracks: r.includeTracks,
        needArtwork: r.needArtwork,
        needLyrics: r.needLyrics,
      },
      { audiometaApiKey: db.getAudiometaApiKey() },
    );
  });

  // ---- Audiometa.io (BYOK Developer / Experimental) ---------------------------

  ipcMain.handle('bitchord-audiometa:get-config', (event) => {
    if (!fromPage(event)) return { configured: false };
    return { configured: db.getAudiometaApiKey().length > 0 };
  });

  ipcMain.handle('bitchord-audiometa:set-key', (event, apiKey: unknown) => {
    if (!fromPage(event) || typeof apiKey !== 'string') return { configured: false };
    db.setAudiometaApiKey(apiKey);
    return { configured: db.getAudiometaApiKey().length > 0 };
  });

  ipcMain.handle('bitchord-audiometa:clear-cache', (event) => {
    if (!fromPage(event)) return { clearedMisses: 0, clearedFeatures: 0 };
    return db.clearAudiometaCache();
  });

  ipcMain.handle('bitchord-audiometa:resolve-track', async (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string' || !trackId) return null;
    const key = db.getAudiometaApiKey();
    if (!key) return null;
    const track = db.getTrackById(trackId);
    if (!track) return null;
    try {
      return await resolveAudiometaForTrack(db, track, key);
    } catch (err) {
      if (err instanceof AudiometaRateLimitError) return null;
      return null;
    }
  });

  ipcMain.handle('bitchord-audiometa:batch-enrich', async (event, trackIds: unknown) => {
    if (!fromPage(event) || !Array.isArray(trackIds)) {
      return { total: 0, enriched: 0, skipped: 0, missed: 0, rateLimited: false };
    }
    const key = db.getAudiometaApiKey();
    if (!key) {
      return { total: 0, enriched: 0, skipped: trackIds.length, missed: 0, rateLimited: false };
    }
    const tracks = trackIds
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      .slice(0, 50)
      .map((id) => db.getTrackById(id))
      .filter((t): t is NonNullable<typeof t> => t !== null);
    return batchEnrichAudiometa(db, tracks, {
      apiKey: key,
      onProgress: (done, total) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('bitchord-audiometa:progress', { done, total });
        }
      },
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
    if (s === 'playback') {
      console.log(`[${new Date().toISOString()}] [${s}] ${message}`);
    }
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

  ipcMain.handle(
    'bitchord-library:autoplay-recommendations',
    (event, seedTrackId: unknown, excludeIds: unknown, limit: unknown) => {
      if (!fromPage(event) || typeof seedTrackId !== 'string') return [];
      const excludes = Array.isArray(excludeIds) ? excludeIds.filter((x): x is string => typeof x === 'string') : [];
      const n = typeof limit === 'number' && Number.isFinite(limit) ? limit : 12;
      return db.getAutoplayRecommendations(seedTrackId, excludes, n).map((t) => registry.resolveTrack(t));
    },
  );

  ipcMain.handle(
    'bitchord-library:save-audio-features',
    (event, trackId: unknown, bpm: unknown, bpmConfidence?: unknown) => {
      if (!fromPage(event) || typeof trackId !== 'string' || !trackId) return false;
      const b = typeof bpm === 'number' && Number.isFinite(bpm) ? bpm : null;
      const c = typeof bpmConfidence === 'number' && Number.isFinite(bpmConfidence) ? bpmConfidence : null;
      db.saveTrackAudioFeatures(trackId, b, c);
      return true;
    },
  );

  ipcMain.handle('bitchord-library:get-audio-features', (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string' || !trackId) return null;
    return db.getTrackAudioFeatures(trackId);
  });

  ipcMain.handle('bitchord-library:save-duration', (event, trackId: unknown, durationSec: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string' || !trackId) return false;
    if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 1 || durationSec >= 7200) {
      return false;
    }
    const existing = db.getTrackById(trackId);
    if (!existing) return false;
    if (existing.duration && existing.duration > 0 && Math.abs(existing.duration - durationSec) <= 2) return false;
    const ok = db.updateTrackDurationOnly(trackId, durationSec);
    if (ok) broadcastDurationUpdated(trackId, durationSec);
    return ok;
  });

  ipcMain.handle('bitchord-library:remeasure-duration', async (event, trackId: unknown) => {
    if (!fromPage(event) || typeof trackId !== 'string' || !trackId) return null;
    const track = db.getTrackById(trackId);
    if (!track) return null;
    const localFile = track.source === 'local' ? track.sourcePath : db.getCompletedDownloadPath(trackId);
    if (localFile && existsSync(localFile)) {
      const { parseFile } = await import('music-metadata');
      const { statSync } = await import('node:fs');
      const { extname } = await import('node:path');
      const { formatNameForExt, resolveTrackDurationSeconds } = await import('./metadata');
      const st = statSync(localFile);
      const meta = await parseFile(localFile, { duration: true, skipCovers: true });
      const fmt = formatNameForExt(extname(localFile), meta.format.container, meta.format.codec);
      const dur = resolveTrackDurationSeconds(meta.format, fmt, st.size, st.size);
      if (dur && dur > 0) {
        const br = Math.round((st.size * 8) / dur / 1000);
        if (db.updateTrackDurationOnly(trackId, dur, br)) {
          broadcastDurationUpdated(trackId, dur);
        }
      }
      return db.getTrackById(trackId);
    }
    if (isRcloneSourceId(track.source)) {
      const live = await resolveLiveRcloneStreamUrl(track);
      if (!live.url) return null;
      const { parseAudioTrackWithRange } = await import('../rclone/indexer');
      const parsed = await parseAudioTrackWithRange(
        {
          relativePath: track.sourcePath,
          encodedPath: encodeRelativePath(track.sourcePath),
          streamUrl: live.url,
          size: track.size ?? undefined,
        },
        db,
        fetch,
        undefined,
        undefined,
        undefined,
        track.source,
        track.id,
      );
      if (parsed.duration && parsed.duration > 0) {
        if (db.updateTrackDurationOnly(trackId, parsed.duration, parsed.bitrate)) {
          broadcastDurationUpdated(trackId, parsed.duration);
        }
      }
      return db.getTrackById(trackId);
    }
    return null;
  });

  ipcMain.handle('bitchord-library:rebuild-cache', async (event) => {
    if (!fromPage(event)) return null;
    const stats = db.rebuildLibraryCache();
    const sourcesToScan: SourceId[] = [];
    if (loadLocalConfig(db).folders.length > 0) sourcesToScan.push('local');
    if (loadGdriveFolders(db).length > 0) sourcesToScan.push('gdrive');
    if (ENABLE_RCLONE_UI) {
      for (const s of listRcloneSources(db)) {
        if (s.enabled) sourcesToScan.push(s.id);
      }
    }
    const ac = new AbortController();
    activeScanAbort = ac;
    const results = [];
    try {
      for (const sourceId of sourcesToScan) {
        if (ac.signal.aborted) break;
        const res = await registry.scanSource(
          sourceId,
          (progress) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send('bitchord-library:scan-progress', progress);
            }
          },
          { force: false, signal: ac.signal },
        );
        results.push(res);
      }
    } finally {
      if (activeScanAbort === ac) activeScanAbort = null;
    }
    return { ...stats, results, cancelled: ac.signal.aborted };
  });

  // ---- Direct Google Drive (BYOK) IPC ----------------------------------------

  ipcMain.handle('bitchord-gdrive:get-status', async (event) => {
    if (!fromPage(event)) return null;
    const status = await getGdriveAuthStatus(db);
    return {
      ...status,
      folders: loadGdriveFolders(db),
      trackCount: db.countSourceTracks('gdrive'),
    };
  });

  ipcMain.handle('bitchord-gdrive:save-credentials', async (event, clientId: unknown, clientSecret: unknown) => {
    if (!fromPage(event) || typeof clientId !== 'string') return { ok: false, error: 'Invalid Client ID' };
    await saveGdriveClientCredentials(db, clientId, typeof clientSecret === 'string' ? clientSecret : '');
    return { ok: true };
  });

  ipcMain.handle('bitchord-gdrive:connect', async (event, clientId?: unknown, clientSecret?: unknown) => {
    if (!fromPage(event)) return { ok: false, connected: false, error: 'Unauthorized caller' };
    try {
      const existing = await getGdriveAuthStatus(db);
      const idToUse = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : existing.clientId;
      const secretToUse = typeof clientSecret === 'string' ? clientSecret : undefined;
      const status = await startGoogleDriveAuth(db, idToUse, secretToUse);
      return {
        ok: status.connected,
        connected: status.connected,
        email: status.email ?? null,
        error: status.connected ? undefined : 'Google sign-in completed but credentials were not saved.',
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logWarn('gdrive-ipc', `bitchord-gdrive:connect failed: ${message}`);
      return { ok: false, connected: false, error: message };
    }
  });

  ipcMain.handle('bitchord-gdrive:disconnect', async (event) => {
    if (!fromPage(event)) return { ok: false };
    await disconnectGoogleDrive(db);
    return { ok: true };
  });

  ipcMain.handle('bitchord-gdrive:list-folders', async (event, parentId?: unknown) => {
    if (!fromPage(event)) return { folders: [], error: 'Unauthorized caller' };
    try {
      const folders = await listDriveSubfolders(db, typeof parentId === 'string' ? parentId : 'root');
      return { folders };
    } catch (err) {
      return { folders: [], error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('bitchord-gdrive:get-folders', (event) => {
    return fromPage(event) ? loadGdriveFolders(db) : [];
  });

  ipcMain.handle('bitchord-gdrive:set-folders', (event, folders: unknown) => {
    if (!fromPage(event) || !Array.isArray(folders)) return [];
    const cleaned = folders
      .filter((f): f is { id: string; name: string } => Boolean(f && typeof f === 'object' && typeof (f as { id?: unknown }).id === 'string' && typeof (f as { name?: unknown }).name === 'string'))
      .map((f) => ({ id: f.id, name: f.name }));
    saveGdriveFolders(db, cleaned);
    return loadGdriveFolders(db);
  });
}
