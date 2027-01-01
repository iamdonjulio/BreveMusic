import { contextBridge, ipcRenderer } from 'electron';
import {
  BRIDGE_CHANNEL,
  errorResponse,
  isBridgeRequest,
  type BridgeEvent,
  type BridgeEventMessage,
} from '@bitchord/shared/bridge';

/**
 * The desktop app's half of the bridge's relay transport, the one the
 * Firefox extension's content script (extension/entrypoints/relay.content.ts)
 * provides: the page's window messages go to the main process over IPC, and
 * the answers and pushes come back as window messages. The page's own code
 * (detectExtension, relayBridge) is unchanged.
 *
 * It runs in an isolated world, so the page can't reach ipcRenderer.
 */

/**
 * Tells the site it's the desktop app (app/src/config.ts), so it doesn't
 * ask for the extension, and gives its Settings page the app's own settings
 * (app/src/desktop.ts).
 */
contextBridge.exposeInMainWorld('bitchordDesktop', {
  platform: process.platform,
  deviceHeading: () => ipcRenderer.invoke('bitchord-desktop:device-heading'),
  settings: {
    get: () => ipcRenderer.invoke('bitchord-desktop:settings'),
    set: (change: unknown) => ipcRenderer.invoke('bitchord-desktop:set-settings', change),
  },
  paths: {
    root: () => ipcRenderer.invoke('bitchord-app:get-root'),
  },
  downloads: {
    save: (name: string, extension: string, bytes: Uint8Array) =>
      ipcRenderer.invoke('bitchord-downloads:save', name, extension, bytes),
    saveLyrics: (name: string, extension: string, content: string) =>
      ipcRenderer.invoke('bitchord-downloads:save-lyrics', name, extension, content),
    readLyrics: (path: string) => ipcRenderer.invoke('bitchord-downloads:read-lyrics', path),
    saveAnimatedArt: (name: string, extension: string, bytes: Uint8Array) =>
      ipcRenderer.invoke('bitchord-downloads:save-animated-art', name, extension, bytes),
    findAnimatedArt: (query: { songPath?: string | null; title?: string | null; artist?: string | null; album?: string | null }) =>
      ipcRenderer.invoke('bitchord-downloads:find-animated-art', query),
    exists: (path: string) => ipcRenderer.invoke('bitchord-downloads:exists', path),
    list: () => ipcRenderer.invoke('bitchord-downloads:list'),
    remove: (path: string) => ipcRenderer.invoke('bitchord-downloads:remove', path),
    reveal: (path: string | null) => ipcRenderer.invoke('bitchord-downloads:reveal', path),
  },
  config: {
    get: () => ipcRenderer.invoke('bitchord-config:get'),
    set: (patch: unknown) => ipcRenderer.invoke('bitchord-config:set', patch),
  },
  playback: {
    get: () => ipcRenderer.invoke('bitchord-playback:get'),
    set: (state: unknown) => ipcRenderer.invoke('bitchord-playback:set', state),
    saveNow: (state: unknown) => ipcRenderer.send('bitchord-playback:save-now', state),
    updateThumbar: (state: {
      hasTrack: boolean;
      playing: boolean;
      hasNext: boolean;
      shuffle: boolean;
      repeat: 'off' | 'all' | 'one';
    }) => ipcRenderer.send('bitchord-playback:thumbar', state),
    onThumbarAction: (callback: (action: 'toggleShuffle' | 'previous' | 'togglePlay' | 'next' | 'cycleRepeat') => void) => {
      const handler = (_event: unknown, action: 'toggleShuffle' | 'previous' | 'togglePlay' | 'next' | 'cycleRepeat') =>
        callback(action);
      ipcRenderer.on('bitchord-playback:thumbar-action', handler);
      return () => ipcRenderer.removeListener('bitchord-playback:thumbar-action', handler);
    },
    updateTray: (state: {
      hasTrack: boolean;
      playing: boolean;
      hasNext: boolean;
      shuffle: boolean;
      repeat: 'off' | 'all' | 'one';
      muted: boolean;
      canRate: boolean;
      canRadio?: boolean;
      radioActive?: boolean;
      liked: boolean;
      title: string | null;
      artist: string | null;
      artworkUrl: string | null;
    }) => ipcRenderer.send('bitchord-playback:tray', state),
    onTrayAction: (
      callback: (
        action:
          | 'togglePlay'
          | 'previous'
          | 'next'
          | 'toggleShuffle'
          | 'cycleRepeat'
          | 'repeatOff'
          | 'repeatAll'
          | 'repeatOne'
          | 'toggleMute'
          | 'toggleLike'
          | 'startRadio'
          | 'openArtist'
          | 'openSong',
      ) => void,
    ) => {
      const handler = (
        _event: unknown,
        action:
          | 'togglePlay'
          | 'previous'
          | 'next'
          | 'toggleShuffle'
          | 'cycleRepeat'
          | 'repeatOff'
          | 'repeatAll'
          | 'repeatOne'
          | 'toggleMute'
          | 'toggleLike'
          | 'startRadio'
          | 'openArtist'
          | 'openSong',
      ) => callback(action);
      ipcRenderer.on('bitchord-playback:tray-action', handler);
      return () => ipcRenderer.removeListener('bitchord-playback:tray-action', handler);
    },
    onTrayRpc: (
      callback: (request: { id: number; type: 'getPlaylists' } | { id: number; type: 'addToPlaylist'; playlistId: string }) => void,
    ) => {
      const handler = (
        _event: unknown,
        request: { id: number; type: 'getPlaylists' } | { id: number; type: 'addToPlaylist'; playlistId: string },
      ) => callback(request);
      ipcRenderer.on('bitchord-playback:tray-rpc', handler);
      return () => ipcRenderer.removeListener('bitchord-playback:tray-rpc', handler);
    },
    sendTrayRpcResult: (result: {
      id: number;
      ok: boolean;
      playlists?: { playlistId: string; title: string }[];
      error?: string;
    }) => ipcRenderer.send('bitchord-playback:tray-rpc-result', result),
  },
  library: {
    tracks: (limit?: number, offset?: number) => ipcRenderer.invoke('bitchord-library:tracks', limit, offset),
    track: (id: string) => ipcRenderer.invoke('bitchord-library:track', id),
    albums: () => ipcRenderer.invoke('bitchord-library:albums'),
    album: (albumId: string) => ipcRenderer.invoke('bitchord-library:album', albumId),
    artists: () => ipcRenderer.invoke('bitchord-library:artists'),
    artist: (idOrName: string) => ipcRenderer.invoke('bitchord-library:artist', idOrName),
    search: (query: string) => ipcRenderer.invoke('bitchord-library:search', query),
    playbackGet: () => ipcRenderer.invoke('bitchord-library:playback-get'),
    playbackSet: (state: unknown) => ipcRenderer.invoke('bitchord-library:playback-set', state),
    sources: () => ipcRenderer.invoke('bitchord-library:sources'),
    sourceConfigGet: (id: string) => ipcRenderer.invoke('bitchord-library:source-config-get', id),
    sourceConfigSet: (record: unknown) => ipcRenderer.invoke('bitchord-library:source-config-set', record),
    scan: (sourceId: string, options?: { force?: boolean }) =>
      ipcRenderer.invoke('bitchord-library:scan', sourceId, options),
    health: (sourceId: string) => ipcRenderer.invoke('bitchord-library:health', sourceId),
    resolveStream: (trackId: string) => ipcRenderer.invoke('bitchord-library:resolve-stream', trackId),
    recordPlay: (trackId: string) => ipcRenderer.invoke('bitchord-library:record-play', trackId),
    recentlyPlayed: (limit?: number) => ipcRenderer.invoke('bitchord-library:recently-played', limit),
    isLiked: (trackId: string) => ipcRenderer.invoke('bitchord-library:is-liked', trackId),
    setLiked: (trackId: string, liked: boolean) => ipcRenderer.invoke('bitchord-library:set-liked', trackId, liked),
    likedIds: () => ipcRenderer.invoke('bitchord-library:liked-ids'),
    autoplayRecommendations: (seedTrackId: string, excludeIds?: string[], limit?: number) =>
      ipcRenderer.invoke('bitchord-library:autoplay-recommendations', seedTrackId, excludeIds, limit),
    saveAudioFeatures: (trackId: string, bpm: number | null, bpmConfidence?: number | null) =>
      ipcRenderer.invoke('bitchord-library:save-audio-features', trackId, bpm, bpmConfidence),
    getAudioFeatures: (trackId: string) => ipcRenderer.invoke('bitchord-library:get-audio-features', trackId),
    saveDuration: (trackId: string, durationSec: number) =>
      ipcRenderer.invoke('bitchord-library:save-duration', trackId, durationSec),
    remeasureDuration: (trackId: string) => ipcRenderer.invoke('bitchord-library:remeasure-duration', trackId),
    rebuildCache: () => ipcRenderer.invoke('bitchord-library:rebuild-cache'),
    cancelScan: () => ipcRenderer.invoke('bitchord-library:cancel-scan'),
    clearSource: (sourceId: string) => ipcRenderer.invoke('bitchord-library:clear-source', sourceId),
    onScanProgress: (callback: (progress: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => callback(value);
      ipcRenderer.on('bitchord-library:scan-progress', handler);
      return () => ipcRenderer.removeListener('bitchord-library:scan-progress', handler);
    },
    onSourceCleared: (callback: (payload: { source: string; removedTracks: number; removedIds: string[] }) => void) => {
      const handler = (_event: unknown, value: { source: string; removedTracks: number; removedIds: string[] }) =>
        callback(value);
      ipcRenderer.on('bitchord-library:source-cleared', handler);
      return () => ipcRenderer.removeListener('bitchord-library:source-cleared', handler);
    },
    onDurationUpdated: (callback: (payload: { id: string; duration: number | null }) => void) => {
      const handler = (_event: unknown, value: { id: string; duration: number | null }) => callback(value);
      ipcRenderer.on('track:duration-updated', handler);
      return () => ipcRenderer.removeListener('track:duration-updated', handler);
    },
  },
  audiometa: {
    getConfig: () => ipcRenderer.invoke('bitchord-audiometa:get-config'),
    setKey: (apiKey: string) => ipcRenderer.invoke('bitchord-audiometa:set-key', apiKey),
    clearCache: () => ipcRenderer.invoke('bitchord-audiometa:clear-cache'),
    resolveTrack: (trackId: string) => ipcRenderer.invoke('bitchord-audiometa:resolve-track', trackId),
    batchEnrich: (trackIds: string[]) => ipcRenderer.invoke('bitchord-audiometa:batch-enrich', trackIds),
    onProgress: (callback: (progress: { done: number; total: number }) => void) => {
      const handler = (_event: unknown, value: { done: number; total: number }) => callback(value);
      ipcRenderer.on('bitchord-audiometa:progress', handler);
      return () => ipcRenderer.removeListener('bitchord-audiometa:progress', handler);
    },
  },
  local: {
    getConfig: () => ipcRenderer.invoke('bitchord-local:get-config'),
    addFolder: (folderPath?: string) => ipcRenderer.invoke('bitchord-local:add-folder', folderPath),
    removeFolder: (folderPath: string) => ipcRenderer.invoke('bitchord-local:remove-folder', folderPath),
    setConfig: (patch: unknown) => ipcRenderer.invoke('bitchord-local:set-config', patch),
  },
  gdrive: {
    getStatus: () => ipcRenderer.invoke('bitchord-gdrive:get-status'),
    saveCredentials: (clientId: string, clientSecret?: string) =>
      ipcRenderer.invoke('bitchord-gdrive:save-credentials', clientId, clientSecret),
    connect: (clientId?: string, clientSecret?: string) =>
      ipcRenderer.invoke('bitchord-gdrive:connect', clientId, clientSecret),
    disconnect: () => ipcRenderer.invoke('bitchord-gdrive:disconnect'),
    listFolders: (parentId?: string) => ipcRenderer.invoke('bitchord-gdrive:list-folders', parentId),
    getFolders: () => ipcRenderer.invoke('bitchord-gdrive:get-folders'),
    setFolders: (folders: Array<{ id: string; name: string }>) =>
      ipcRenderer.invoke('bitchord-gdrive:set-folders', folders),
  },
  rclone: {
    listSources: () => ipcRenderer.invoke('bitchord-rclone:list-sources'),
    getDefaults: () => ipcRenderer.invoke('bitchord-rclone:get-defaults'),
    setDefaults: (patch: unknown) => ipcRenderer.invoke('bitchord-rclone:set-defaults', patch),
    createSource: (input: unknown) => ipcRenderer.invoke('bitchord-rclone:create-source', input),
    updateSource: (id: string, patch: unknown) => ipcRenderer.invoke('bitchord-rclone:update-source', id, patch),
    removeSource: (id: string) => ipcRenderer.invoke('bitchord-rclone:remove-source', id),
    startSource: (id: string) => ipcRenderer.invoke('bitchord-rclone:start-source', id),
    stopSource: (id: string) => ipcRenderer.invoke('bitchord-rclone:stop-source', id),
    pickFile: (kind: 'exe' | 'conf') => ipcRenderer.invoke('bitchord-rclone:pick-file', kind),
    onStatusesChange: (callback: (statuses: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => callback(value);
      ipcRenderer.on('bitchord-rclone:statuses-change', handler);
      return () => ipcRenderer.removeListener('bitchord-rclone:statuses-change', handler);
    },
  },
  cloudDownloads: {
    list: () => ipcRenderer.invoke('bitchord-cloud-downloads:list'),
    get: (trackId: string) => ipcRenderer.invoke('bitchord-cloud-downloads:get', trackId),
    queueTrack: (trackId: string) => ipcRenderer.invoke('bitchord-cloud-downloads:queue-track', trackId),
    queueAlbum: (albumId: string) => ipcRenderer.invoke('bitchord-cloud-downloads:queue-album', albumId),
    cancel: (trackId: string) => ipcRenderer.invoke('bitchord-cloud-downloads:cancel', trackId),
    retry: (trackId: string) => ipcRenderer.invoke('bitchord-cloud-downloads:retry', trackId),
    delete: (trackId: string) => ipcRenderer.invoke('bitchord-cloud-downloads:delete', trackId),
    getDir: () => ipcRenderer.invoke('bitchord-cloud-downloads:get-dir'),
    setDir: (dir: string) => ipcRenderer.invoke('bitchord-cloud-downloads:set-dir', dir),
    pickDir: () => ipcRenderer.invoke('bitchord-cloud-downloads:pick-dir'),
    openDir: () => ipcRenderer.invoke('bitchord-cloud-downloads:open-dir'),
    onChange: (callback: (items: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => callback(value);
      ipcRenderer.on('bitchord-cloud-downloads:change', handler);
      return () => ipcRenderer.removeListener('bitchord-cloud-downloads:change', handler);
    },
  },
  metadata: {
    read: (trackId: string) => ipcRenderer.invoke('bitchord-metadata:read', trackId),
    save: (trackId: string, edits: unknown) => ipcRenderer.invoke('bitchord-metadata:save', trackId, edits),
    saveAlbum: (req: unknown) => ipcRenderer.invoke('bitchord-metadata:save-album', req),
    enrich: (req: unknown) => ipcRenderer.invoke('bitchord-metadata:enrich', req),
    writebackStatus: () => ipcRenderer.invoke('bitchord-metadata:writeback-status'),
    retryWritebacks: () => ipcRenderer.invoke('bitchord-metadata:writeback-retry'),
    resolveWritebackConflict: (jobId: string, resolution: 'keep-mine' | 'use-remote') =>
      ipcRenderer.invoke('bitchord-metadata:writeback-resolve-conflict', jobId, resolution),
    onWritebackChange: (callback: (summary: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, summary: unknown) => callback(summary);
      ipcRenderer.on('bitchord-metadata:writeback-change', handler);
      return () => ipcRenderer.removeListener('bitchord-metadata:writeback-change', handler);
    },
  },
  logs: {
    open: () => ipcRenderer.invoke('bitchord-logs:open'),
    clear: () => ipcRenderer.invoke('bitchord-logs:clear'),
    info: () => ipcRenderer.invoke('bitchord-logs:info'),
    write: (level: 'INFO' | 'WARN' | 'ERROR', scope: string, message: string) =>
      ipcRenderer.invoke('bitchord-logs:write', level, scope, message),
  },
  playlists: {
    list: () => ipcRenderer.invoke('bitchord-playlists:list'),
    get: (id: string) => ipcRenderer.invoke('bitchord-playlists:get', id),
    create: (title: string, trackIds?: string[], description?: string) =>
      ipcRenderer.invoke('bitchord-playlists:create', title, trackIds, description),
    addTracks: (playlistId: string, trackIds: string[]) =>
      ipcRenderer.invoke('bitchord-playlists:add-tracks', playlistId, trackIds),
    removeTrack: (playlistId: string, trackId: string) =>
      ipcRenderer.invoke('bitchord-playlists:remove-track', playlistId, trackId),
    delete: (playlistId: string) => ipcRenderer.invoke('bitchord-playlists:delete', playlistId),
  },
  updates: {
    snapshot: () => ipcRenderer.invoke('bitchord-update:snapshot'),
    check: () => ipcRenderer.invoke('bitchord-update:check'),
    download: () => ipcRenderer.invoke('bitchord-update:download'),
    cancel: () => ipcRenderer.invoke('bitchord-update:cancel'),
    install: () => ipcRenderer.invoke('bitchord-update:install'),
    openRelease: () => ipcRenderer.invoke('bitchord-update:open-release'),
    notes: () => ipcRenderer.invoke('bitchord-update:notes'),
    onChange: (callback: (snapshot: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => callback(value);
      ipcRenderer.on('bitchord-update:event', handler);
      return () => ipcRenderer.removeListener('bitchord-update:event', handler);
    },
  },
  windowControls: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close'),
    // macOS only: its native traffic lights, hidden while the full-screen player covers the window.
    setVisible: (on: boolean) => ipcRenderer.send('window:set-buttons-visible', on),
  },
  window: {
    state: () => ipcRenderer.invoke('bitchord-window:state'),
    setFullScreen: (on: boolean) => ipcRenderer.invoke('bitchord-window:set-fullscreen', on),
    onStateChange: (callback: (state: { maximized: boolean; fullscreen: boolean }) => void) => {
      const handler = (_event: unknown, value: { maximized: boolean; fullscreen: boolean }) => callback(value);
      ipcRenderer.on('bitchord-desktop:window-state', handler);
      return () => ipcRenderer.removeListener('bitchord-desktop:window-state', handler);
    },
  },
  openExternal: (url: string) => ipcRenderer.send('bitchord-desktop:open-external', url),
  // Bit-Perfect (WASAPI Exclusive) is Windows-only: elsewhere the page sees no bridge and keeps shared output.
  exclusiveAudio: process.platform !== 'win32' ? undefined : {
    supported: () => ipcRenderer.invoke('bitchord-exclusive:supported'),
    capabilities: () => ipcRenderer.invoke('bitchord-exclusive:capabilities'),
    listDevices: () => ipcRenderer.invoke('bitchord-exclusive:devices'),
    state: () => ipcRenderer.invoke('bitchord-exclusive:state'),
    start: (options: unknown) => ipcRenderer.invoke('bitchord-exclusive:start', options),
    pause: () => ipcRenderer.invoke('bitchord-exclusive:pause'),
    resume: () => ipcRenderer.invoke('bitchord-exclusive:resume'),
    seek: (sec: number) => ipcRenderer.invoke('bitchord-exclusive:seek', sec),
    stop: () => ipcRenderer.invoke('bitchord-exclusive:stop'),
    onStateChange: (callback: (state: unknown) => void) => {
      const handler = (_event: unknown, state: unknown) => callback(state);
      ipcRenderer.on('bitchord-exclusive:state', handler);
      return () => ipcRenderer.removeListener('bitchord-exclusive:state', handler);
    },
  },
});

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || event.origin !== location.origin) return;
  if (!isBridgeRequest(event.data)) return;
  const request = event.data;
  ipcRenderer
    .invoke('bitchord-bridge:call', request)
    .then((response: unknown) => {
      if (response) window.postMessage(response, location.origin);
    })
    .catch((error: unknown) => window.postMessage(errorResponse(request.id, 'internal', String(error)), location.origin));
});

ipcRenderer.on('bitchord-bridge:event', (_event, payload: BridgeEvent) => {
  const message: BridgeEventMessage = { channel: BRIDGE_CHANNEL, direction: 'event', payload };
  window.postMessage(message, location.origin);
});
