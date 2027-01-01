import { useMutation, useQuery } from '@tanstack/react-query';
import type {
  DetailedTrackTags,
  DownloadListItem,
  DownloadRecord,
  EditableTrackTags,
  EnrichTagsRequest,
  EnrichTagsResult,
  SaveAlbumTagsRequest,
  SaveAlbumTagsResult,
  SaveTrackTagsResult,
  ScanProgress,
  ScanResult,
  SourceAlbum,
  SourceArtist,
  SourceConfigRecord,
  SourceHealth,
  SourceId,
  SourcePlaybackState,
  SourcePlaylist,
  SourceTrack,
  TrackAudioFeatures,
  WritebackQueueSummary,
} from '@bitchord/shared/sources';
import type { Track } from '@/data/music/types';
import type { QueueSource } from '@/playback/queue/timeline';
import { queryClient } from '@/lib/queryClient';

/**
 * The desktop app's own API (desktop/src/preload.ts), present only when
 * the site runs there. The bridge itself goes through window messages, as
 * with the extension; this is just the app's window behaviour.
 */
export interface DesktopSettings {
  /** Closing the window keeps BitChord running in the system tray (the menu bar on macOS). */
  closeToTray: boolean;
  /** Experimental Windows WASAPI Exclusive direct pass-through for external DACs / speakers. */
  bitPerfectAudio?: boolean;
  /** Specific WASAPI endpoint id, or null for automatic external output selection. */
  bitPerfectDeviceId?: string | null;
  /** When auto-selecting, only engage exclusive mode if an external DAC / speaker / headphone is active. */
  bitPerfectAutoExternalOnly?: boolean;
}

/** Bit-Perfect is Windows-only (WASAPI Exclusive). */
export type ExclusiveBackend = 'wasapi' | 'none';

export interface ExclusiveCapabilities {
  platform: string;
  osName: string;
  backend: ExclusiveBackend;
  backendLabel: string;
  decoderLabel: string;
  supported: boolean;
  reason?: string;
}

export interface ExclusiveOutputDevice {
  id: string;
  name: string;
  kind: string;
  enumerator: string;
  isDefault: boolean;
  isExternal: boolean;
  isBluetooth?: boolean;
  defaultSampleRateHz: number;
  defaultChannels: number;
  defaultBitDepth: number;
}

/** Returns true for Bluetooth audio endpoints, which always re-encode and cannot carry bit-perfect PCM. */
export function isBluetoothOutputDevice(
  device: Pick<ExclusiveOutputDevice, 'name' | 'enumerator' | 'isBluetooth'>,
): boolean {
  if (device.isBluetooth) return true;
  const enumerator = device.enumerator ?? '';
  const name = device.name ?? '';
  return /^bth/i.test(enumerator) || /bluetooth/i.test(enumerator) || /\bbluetooth\b/i.test(name) || /hands-free ag/i.test(name);
}

/** Excludes built-in/laptop speakers and Bluetooth devices from Bit-Perfect mode. */
export function isBitPerfectEligibleDevice(
  device: Pick<ExclusiveOutputDevice, 'name' | 'enumerator' | 'isExternal' | 'isBluetooth'>,
): boolean {
  return Boolean(device.isExternal) && !isBluetoothOutputDevice(device);
}

export interface ExclusiveAudioState {
  active: boolean;
  paused: boolean;
  ended: boolean;
  deviceLost: boolean;
  clockFlowing?: boolean;
  deviceId: string;
  deviceName: string;
  currentTimeSec: number;
  durationSec: number;
  sourceSampleRateHz: number;
  sourceBitDepth: number;
  sourceChannels: number;
  outputSampleRateHz: number;
  outputBitDepth: number;
  outputContainerBits: number;
  bufferFrames: number;
  latencyMs: number;
  error: string;
}

export interface ExclusiveStartResult {
  ok: boolean;
  error: string;
  fallbackReason?: string;
  state: ExclusiveAudioState;
}

export interface SavedPlayback {
  accountId: string | null;
  track: Track;
  aliasVideoIds?: string[];
  recentVideoIds?: string[];
  positionSec: number;
  durationSec: number;
  source: QueueSource | null;
  lastYtVideoId?: string | null;
  savedAt: number;
}

interface WindowControls {
  minimize(): void;
  maximize(): void;
  close(): void;
  /** macOS only: shows or hides the native traffic lights (an older shell may lack it). */
  setVisible?(on: boolean): void;
}

interface DesktopWindow {
  state(): Promise<{ maximized: boolean; fullscreen: boolean }>;
  setFullScreen(on: boolean): Promise<boolean>;
  onStateChange?(callback: (state: { maximized: boolean; fullscreen: boolean }) => void): () => void;
}

export type ThumbarAction = 'toggleShuffle' | 'previous' | 'togglePlay' | 'next' | 'cycleRepeat';
export type TrayAction =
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
  | 'openSong';

export interface ThumbarState {
  hasTrack: boolean;
  playing: boolean;
  hasNext: boolean;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
}

export interface TrayState extends ThumbarState {
  muted: boolean;
  canRate: boolean;
  canRadio?: boolean;
  radioActive?: boolean;
  liked: boolean;
  title: string | null;
  artist: string | null;
  artworkUrl: string | null;
}

export interface TrayPlaylistOption {
  playlistId: string;
  title: string;
}

export type TrayRpcRequest =
  | { id: number; type: 'getPlaylists' }
  | { id: number; type: 'addToPlaylist'; playlistId: string };

export type TrayRpcResult = {
  id: number;
  ok: boolean;
  playlists?: TrayPlaylistOption[];
  error?: string;
};

export interface ListedDownloadFile {
  path: string;
  fileName: string;
  stem: string;
  ext: string;
  sizeBytes: number;
  mtimeMs: number;
  lyricsExt: 'ttml' | 'lrc' | null;
  animatedArtExt: string | null;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  durationSec?: number;
  hasCover?: boolean;
  coverUrl?: string | null;
}

interface DesktopApi {
  platform: string;
  deviceHeading?: () => Promise<string | null>;
  settings: {
    get(): Promise<DesktopSettings>;
    set(change: Partial<DesktopSettings>): Promise<DesktopSettings>;
  };
  paths?: {
    root(): Promise<string>;
  };
  downloads?: {
    /** Saves into Music/BitChord/songs; the full path, or null when refused. */
    save(name: string, extension: string, bytes: Uint8Array): Promise<string | null>;
    /** Saves lyrics (`.ttml` or `.lrc`) into Music/BitChord/lyrics; the full path, or null when refused. */
    saveLyrics?(name: string, extension: 'ttml' | 'lrc', content: string): Promise<string | null>;
    /** Reads sidecar lyrics (`.ttml` or `.lrc`) saved in Music/BitChord/lyrics for a downloaded track path. */
    readLyrics?(path: string): Promise<{ ext: 'ttml' | 'lrc'; content: string } | null>;
    /** Saves animated cover art (`.mp4` / `.ts`) into Music/BitChord/thumbnails; the full path, or null when refused. */
    saveAnimatedArt?(name: string, extension: string, bytes: Uint8Array): Promise<string | null>;
    /** Looks up saved animated art in Music/BitChord/thumbnails by song path, album, or title/artist. */
    findAnimatedArt?(query: {
      songPath?: string | null;
      title?: string | null;
      artist?: string | null;
      album?: string | null;
    }): Promise<{ fileName: string; ext: string; url: string } | null>;
    /** Whether a saved song file still exists on disk. */
    exists?(path: string): Promise<boolean>;
    /** Lists saved songs on disk inside Music/BitChord/songs. */
    list?(): Promise<ListedDownloadFile[]>;
    /** Removes a saved song file (and matching sidecar lyrics) from disk. */
    remove?(path: string): Promise<boolean>;
    /** Shows a saved file in the file manager (the songs folder, given null). */
    reveal(path: string | null): Promise<boolean>;
  };
  config?: {
    get(): Promise<Record<string, unknown>>;
    set(patch: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  playback?: {
    get(): Promise<SavedPlayback | null>;
    set(state: SavedPlayback): Promise<SavedPlayback | null>;
    saveNow(state: SavedPlayback): void;
    updateThumbar?(state: ThumbarState): void;
    onThumbarAction?(callback: (action: ThumbarAction) => void): () => void;
    updateTray?(state: TrayState): void;
    onTrayAction?(callback: (action: TrayAction) => void): () => void;
    onTrayRpc?(callback: (request: TrayRpcRequest) => void): () => void;
    sendTrayRpcResult?(result: TrayRpcResult): void;
  };
  windowControls?: WindowControls;
  window?: DesktopWindow;
  openExternal?(url: string): void;
  exclusiveAudio?: {
    supported(): Promise<boolean>;
    capabilities?(): Promise<ExclusiveCapabilities | null>;
    listDevices(): Promise<ExclusiveOutputDevice[]>;
    state(): Promise<ExclusiveAudioState | null>;
    start(options: {
      path?: string;
      url?: string;
      bytes?: Uint8Array;
      deviceId?: string | null;
      autoExternalOnly?: boolean;
      startSec?: number;
      paused?: boolean;
    }): Promise<ExclusiveStartResult | null>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    seek(sec: number): Promise<void>;
    stop(): Promise<void>;
    onStateChange(callback: (state: ExclusiveAudioState) => void): () => void;
  };
  /** Software updates from the app's GitHub releases (desktop/src/updates.ts). */
  updates?: {
    snapshot(): Promise<UpdateSnapshot | null>;
    check(): Promise<UpdateSnapshot | null>;
    download(): Promise<void>;
    cancel(): Promise<void>;
    install(): Promise<boolean>;
    openRelease(): Promise<void>;
    /** The running version's own release notes (GitHub), for the version number's "What's new". */
    notes?(): Promise<{ version: string; notes: string | null; releaseUrl: string | null } | null>;
    onChange(callback: (snapshot: UpdateSnapshot) => void): () => void;
  };
  /** Local SQLite library cache & SourceProvider IPC (desktop/src/library/ipc.ts). */
  library?: {
    tracks(limit?: number, offset?: number): Promise<SourceTrack[]>;
    track(id: string): Promise<SourceTrack | null>;
    albums(): Promise<SourceAlbum[]>;
    album(albumId: string): Promise<{ album: SourceAlbum; tracks: SourceTrack[] } | null>;
    artists(): Promise<SourceArtist[]>;
    artist(idOrName: string): Promise<{ artist: SourceArtist; albums: SourceAlbum[]; tracks: SourceTrack[] } | null>;
    search(query: string): Promise<{ tracks: SourceTrack[]; albums: SourceAlbum[]; artists: SourceArtist[] }>;
    playbackGet(): Promise<SourcePlaybackState | null>;
    playbackSet(state: SourcePlaybackState): Promise<boolean>;
    sources(): Promise<SourceConfigRecord[]>;
    sourceConfigGet(id: SourceId): Promise<SourceConfigRecord | null>;
    sourceConfigSet(record: SourceConfigRecord): Promise<boolean>;
    scan(sourceId: SourceId, options?: { force?: boolean }): Promise<ScanResult | null>;
    health(sourceId: SourceId): Promise<SourceHealth>;
    resolveStream?(trackId: string): Promise<{ url: string; isLocal: boolean; localPath: string | null } | null>;
    recordPlay?(trackId: string): Promise<boolean>;
    recentlyPlayed?(limit?: number): Promise<SourceTrack[]>;
    isLiked?(trackId: string): Promise<boolean>;
    setLiked?(trackId: string, liked: boolean): Promise<boolean>;
    likedIds?(): Promise<string[]>;
    autoplayRecommendations?(seedTrackId: string, excludeIds?: string[], limit?: number): Promise<SourceTrack[]>;
    saveAudioFeatures?(trackId: string, bpm: number | null, bpmConfidence?: number | null): Promise<boolean>;
    getAudioFeatures?(trackId: string): Promise<TrackAudioFeatures | null>;
    saveDuration?(trackId: string, durationSec: number): Promise<boolean>;
    remeasureDuration?(trackId: string): Promise<SourceTrack | null>;
    rebuildCache?(): Promise<{ preservedLocked: number; clearedUnlocked: number; results: ScanResult[]; cancelled?: boolean } | null>;
    cancelScan?(): Promise<boolean>;
    clearSource?(sourceId: SourceId): Promise<{ source: SourceId; removedTracks: number; removedIds: string[] } | null>;
    onScanProgress(callback: (progress: ScanProgress) => void): () => void;
    onSourceCleared?(
      callback: (payload: { source: SourceId; removedTracks: number; removedIds: string[] }) => void,
    ): () => void;
    onDurationUpdated?(callback: (payload: { id: string; duration: number | null }) => void): () => void;
  };
  audiometa?: {
    getConfig(): Promise<{ configured: boolean }>;
    setKey(apiKey: string): Promise<{ configured: boolean }>;
    clearCache(): Promise<{ clearedMisses: number; clearedFeatures: number }>;
    resolveTrack(trackId: string): Promise<TrackAudioFeatures | null>;
    batchEnrich(trackIds: string[]): Promise<{
      total: number;
      enriched: number;
      skipped: number;
      missed: number;
      rateLimited: boolean;
    }>;
    onProgress(callback: (progress: { done: number; total: number }) => void): () => void;
  };
  /** SQLite-backed cloud-to-local download queue & offline files (desktop/src/downloads/manager.ts). */
  cloudDownloads?: {
    list(): Promise<DownloadListItem[]>;
    get(trackId: string): Promise<DownloadRecord | null>;
    queueTrack(trackId: string): Promise<DownloadRecord | null>;
    queueAlbum(albumId: string): Promise<DownloadRecord[]>;
    cancel(trackId: string): Promise<boolean>;
    retry(trackId: string): Promise<DownloadRecord | null>;
    delete(trackId: string): Promise<boolean>;
    getDir(): Promise<string>;
    setDir(dir: string): Promise<string | null>;
    pickDir(): Promise<string | null>;
    openDir(): Promise<boolean>;
    onChange(callback: (items: DownloadListItem[]) => void): () => void;
  };
  /** Lossless embedded tag reader/writer (desktop/src/metadata/writer.ts). */
  metadata?: {
    read(trackId: string): Promise<DetailedTrackTags | null>;
    save(trackId: string, edits: EditableTrackTags): Promise<SaveTrackTagsResult>;
    saveAlbum?(req: SaveAlbumTagsRequest): Promise<SaveAlbumTagsResult>;
    enrich?(req: EnrichTagsRequest): Promise<EnrichTagsResult>;
    writebackStatus?(): Promise<WritebackQueueSummary>;
    retryWritebacks?(): Promise<number>;
    resolveWritebackConflict?(jobId: string, resolution: 'keep-mine' | 'use-remote'): Promise<boolean>;
    onWritebackChange?(callback: (summary: WritebackQueueSummary) => void): () => void;
  };
  /** Rotating diagnostic log (desktop/src/logging/logger.ts). */
  logs?: {
    open(): Promise<boolean>;
    clear(): Promise<boolean>;
    info(): Promise<{ path: string; lastError: string | null } | null>;
    write?(level: 'INFO' | 'WARN' | 'ERROR', scope: string, message: string): Promise<boolean>;
  };
  /** Local SQLite playlists (desktop/src/library/db.ts). */
  playlists?: {
    list(): Promise<SourcePlaylist[]>;
    get(id: string): Promise<{ playlist: SourcePlaylist; tracks: SourceTrack[] } | null>;
    create(title: string, trackIds?: string[], description?: string): Promise<SourcePlaylist | null>;
    addTracks(playlistId: string, trackIds: string[]): Promise<boolean>;
    removeTrack(playlistId: string, trackId: string): Promise<boolean>;
    delete(playlistId: string): Promise<boolean>;
  };
  /** Direct read-only Google Drive source (desktop/src/gdrive/). */
  gdrive?: {
    getStatus(): Promise<{
      hasCredentials: boolean;
      clientId: string;
      hasClientSecret: boolean;
      connected: boolean;
      email: string | null;
      encryptionAvailable: boolean;
      folders: Array<{ id: string; name: string }>;
      trackCount: number;
    } | null>;
    saveCredentials(clientId: string, clientSecret?: string): Promise<{ ok: boolean; error?: string }>;
    connect(
      clientId?: string,
      clientSecret?: string,
    ): Promise<{ ok: boolean; connected?: boolean; email?: string | null; error?: string }>;
    disconnect(): Promise<{ ok: boolean }>;
    listFolders(parentId?: string): Promise<{ folders: Array<{ id: string; name: string }>; error?: string }>;
    getFolders(): Promise<Array<{ id: string; name: string }>>;
    setFolders(folders: Array<{ id: string; name: string }>): Promise<Array<{ id: string; name: string }>>;
  };
  /** Local folder library source (desktop/src/local/). */
  local?: {
    getConfig(): Promise<{
      folders: Array<{ path: string; name: string }>;
      syncOnLaunch: boolean;
      trackCount?: number;
    } | null>;
    addFolder(folderPath?: string): Promise<{
      folders: Array<{ path: string; name: string }>;
      syncOnLaunch: boolean;
    } | null>;
    removeFolder(folderPath: string): Promise<{
      folders: Array<{ path: string; name: string }>;
      syncOnLaunch: boolean;
    } | null>;
    setConfig(patch: { syncOnLaunch?: boolean }): Promise<{
      folders: Array<{ path: string; name: string }>;
      syncOnLaunch: boolean;
    } | null>;
  };
  /** Multi-source rclone zero-mount process pool & settings (desktop/src/rclone/). */
  rclone?: {
    listSources(): Promise<
      Array<{
        id: string;
        name: string;
        rclonePath: string;
        configPath: string;
        remote: string;
        port: number;
        enabled: boolean;
        syncOnLaunch: boolean;
        lastScannedAt: number | null;
        trackCount?: number;
        status: {
          state: 'stopped' | 'starting' | 'running' | 'error';
          pid: number | null;
          port: number | null;
          baseUrl: string | null;
          error: string | null;
        };
      }>
    >;
    getDefaults(): Promise<{ rclonePath: string; configPath: string } | null>;
    setDefaults(patch: { rclonePath?: string; configPath?: string }): Promise<{
      rclonePath: string;
      configPath: string;
    } | null>;
    createSource(input: {
      name?: string;
      remote: string;
      port?: number;
      enabled?: boolean;
      syncOnLaunch?: boolean;
      rclonePath?: string;
      configPath?: string;
    }): Promise<{
      id: string;
      name: string;
      rclonePath: string;
      configPath: string;
      remote: string;
      port: number;
      enabled: boolean;
      syncOnLaunch: boolean;
      lastScannedAt: number | null;
      status: {
        state: 'stopped' | 'starting' | 'running' | 'error';
        pid: number | null;
        port: number | null;
        baseUrl: string | null;
        error: string | null;
      };
    } | null>;
    updateSource(
      id: string,
      patch: {
        name?: string;
        rclonePath?: string;
        configPath?: string;
        remote?: string;
        port?: number;
        enabled?: boolean;
        syncOnLaunch?: boolean;
      },
    ): Promise<{
      id: string;
      name: string;
      rclonePath: string;
      configPath: string;
      remote: string;
      port: number;
      enabled: boolean;
      syncOnLaunch: boolean;
      lastScannedAt: number | null;
      status: {
        state: 'stopped' | 'starting' | 'running' | 'error';
        pid: number | null;
        port: number | null;
        baseUrl: string | null;
        error: string | null;
      };
    } | null>;
    removeSource(id: string): Promise<boolean>;
    startSource(id: string): Promise<{
      state: 'stopped' | 'starting' | 'running' | 'error';
      pid: number | null;
      port: number | null;
      baseUrl: string | null;
      error: string | null;
    } | null>;
    stopSource(id: string): Promise<{
      state: 'stopped' | 'starting' | 'running' | 'error';
      pid: number | null;
      port: number | null;
      baseUrl: string | null;
      error: string | null;
    } | null>;
    pickFile(kind: 'exe' | 'conf'): Promise<string | null>;
    onStatusesChange(
      callback: (
        statuses: Record<
          string,
          {
            state: 'stopped' | 'starting' | 'running' | 'error';
            pid: number | null;
            port: number | null;
            baseUrl: string | null;
            error: string | null;
          }
        >,
      ) => void,
    ): () => void;
  };
}

/** A release of TeamBitChord/BitChord-PC newer than this app (desktop/src/updateRelease.ts). */
export interface AvailableUpdate {
  version: string;
  releaseUrl: string;
  notes: string | null;
  asset: { name: string; url: string; size: number | null; sha256: string | null } | null;
}

export type UpdateDownload =
  | { state: 'idle' }
  | { state: 'downloading'; fraction: number | null }
  | { state: 'ready' }
  | { state: 'failed'; message: string };

/** Where software updates stand (desktop/src/updates.ts). */
export interface UpdateSnapshot {
  currentVersion: string;
  available: AvailableUpdate | null;
  download: UpdateDownload;
  /** How Install works here: nsis (Windows), dmg (macOS), appimage or deb (Linux). */
  installKind: 'nsis' | 'dmg' | 'appimage' | 'deb';
}

export const desktop: DesktopApi | null =
  typeof window !== 'undefined' ? ((window as { bitchordDesktop?: DesktopApi }).bitchordDesktop ?? null) : null;

let cachedDeviceHeading: { api: DesktopApi; heading: string } | null = null;

/** Fetches and caches the desktop OS/version log heading from the Electron main process. */
export async function warmDesktopLogHeading(api: DesktopApi | null = desktop): Promise<string | null> {
  if (!api?.deviceHeading) return null;
  const heading = await api.deviceHeading().catch(() => null);
  if (heading) cachedDeviceHeading = { api, heading };
  return heading;
}

if (desktop?.deviceHeading) {
  void warmDesktopLogHeading(desktop);
}

/** Returns `[BITCHORD DESKTOP ...]` for copied logs on desktop, or null in plain web browsers. */
export function getDesktopLogHeading(api: DesktopApi | null = desktop): string | null {
  if (!api) return null;
  if (cachedDeviceHeading?.api === api) return cachedDeviceHeading.heading;
  const os =
    api.platform === 'win32'
      ? 'Windows'
      : api.platform === 'darwin'
        ? 'macOS'
        : api.platform === 'linux'
          ? 'Linux'
          : api.platform;
  return `[BITCHORD DESKTOP ${os}]`;
}

/** Resets cached heading; intended for unit tests. */
export function resetDesktopLogHeadingForTests(): void {
  cachedDeviceHeading = null;
}

export const desktopSettingsKey = ['desktop', 'settings'] as const;
const settingsKey = desktopSettingsKey;
const exclusiveSupportedKey = ['desktop', 'exclusiveSupported'] as const;
const exclusiveCapabilitiesKey = ['desktop', 'exclusiveCapabilities'] as const;
export const exclusiveDevicesKey = ['desktop', 'exclusiveDevices'] as const;

/**
 * Bit-Perfect is hidden for now: Settings → Playback leaves out its section,
 * and the app reads the setting as off everywhere, so nobody is left with it
 * switched on and no way to switch it off. The saved choice is kept in the
 * desktop settings file; set this back to false to bring it all back.
 */
export const BIT_PERFECT_HIDDEN = true;

function withHiddenFeatures(settings: DesktopSettings | null): DesktopSettings | null {
  return settings && BIT_PERFECT_HIDDEN ? { ...settings, bitPerfectAudio: false } : settings;
}

const fetchDesktopSettings = async () => withHiddenFeatures(await desktop!.settings.get());

export function useDesktopSettings() {
  return useQuery({ queryKey: settingsKey, queryFn: fetchDesktopSettings, enabled: !!desktop, staleTime: Infinity });
}

export function getCachedDesktopSettings(): DesktopSettings | null {
  return queryClient.getQueryData<DesktopSettings>(settingsKey) ?? null;
}

export async function loadDesktopSettings(): Promise<DesktopSettings | null> {
  if (!desktop?.settings) return null;
  if (desktop.exclusiveAudio?.capabilities) {
    void queryClient
      .ensureQueryData({
        queryKey: exclusiveCapabilitiesKey,
        queryFn: async () => (await desktop!.exclusiveAudio!.capabilities!()) ?? fallbackExclusiveCapabilities(),
        staleTime: Infinity,
      })
      .catch(() => {});
  }
  const cached = getCachedDesktopSettings();
  if (cached) return cached;
  return queryClient.ensureQueryData({ queryKey: settingsKey, queryFn: fetchDesktopSettings, staleTime: Infinity }).catch(() => null);
}

export function useExclusiveSupported() {
  return useQuery({
    queryKey: exclusiveSupportedKey,
    queryFn: () => desktop!.exclusiveAudio!.supported(),
    enabled: Boolean(desktop?.exclusiveAudio),
    staleTime: Infinity,
  });
}

export function fallbackExclusiveCapabilities(platform = desktop?.platform ?? null): ExclusiveCapabilities {
  switch (platform) {
    case 'win32':
      return {
        platform: 'win32',
        osName: 'Windows',
        backend: 'wasapi',
        backendLabel: 'WASAPI Exclusive',
        decoderLabel: 'Windows Media Foundation (Native)',
        supported: false,
      };
    default:
      return {
        platform: platform ?? 'unknown',
        osName: platform ?? 'Desktop',
        backend: 'none',
        backendLabel: 'Native Exclusive Audio',
        decoderLabel: 'Chromium Media Engine',
        supported: false,
      };
  }
}

export function useExclusiveCapabilities() {
  return useQuery({
    queryKey: exclusiveCapabilitiesKey,
    queryFn: async () => (await desktop!.exclusiveAudio!.capabilities?.()) ?? fallbackExclusiveCapabilities(),
    enabled: Boolean(desktop?.exclusiveAudio),
    staleTime: Infinity,
  });
}

export function getCachedExclusiveCapabilities(): ExclusiveCapabilities {
  return queryClient.getQueryData<ExclusiveCapabilities>(exclusiveCapabilitiesKey) ?? fallbackExclusiveCapabilities();
}

export function useExclusiveDevices(enabled = true) {
  return useQuery({
    queryKey: exclusiveDevicesKey,
    queryFn: () => desktop!.exclusiveAudio!.listDevices(),
    enabled: Boolean(desktop?.exclusiveAudio) && enabled,
    refetchInterval: 4000,
  });
}

/** True when Bit-Perfect is enabled and at least one eligible external DAC/output is active or selected, bypassing OS mixing/Crossfade/Automix. */
export function isBitPerfectBypassActive({
  bitPerfectAudio,
  supported,
  exclusiveActive,
  deviceId,
  devices,
}: {
  bitPerfectAudio: boolean;
  supported: boolean;
  exclusiveActive: boolean;
  deviceId: string | null | undefined;
  devices: readonly ExclusiveOutputDevice[];
}): boolean {
  if (!bitPerfectAudio || !supported) return false;
  if (exclusiveActive) return true;
  const eligible = devices.filter(isBitPerfectEligibleDevice);
  return deviceId ? eligible.some((d) => d.id === deviceId) : eligible.length > 0;
}

export function useBitPerfectBypass(exclusiveActive: boolean): boolean {
  const settings = useDesktopSettings();
  const capabilities = useExclusiveCapabilities();
  const exclusiveSupported = useExclusiveSupported();
  const supported = Boolean(
    desktop?.exclusiveAudio &&
      (capabilities.data?.backend ?? 'none') !== 'none' &&
      exclusiveSupported.data,
  );
  const devices = useExclusiveDevices(supported && Boolean(settings.data?.bitPerfectAudio));
  return isBitPerfectBypassActive({
    bitPerfectAudio: Boolean(settings.data?.bitPerfectAudio),
    supported,
    exclusiveActive,
    deviceId: settings.data?.bitPerfectDeviceId ?? null,
    devices: devices.data ?? [],
  });
}

export function useSetDesktopSettings() {
  return useMutation({
    mutationFn: (change: Partial<DesktopSettings>) => desktop!.settings.set(change),
    onMutate: (change) => {
      const before = queryClient.getQueryData<DesktopSettings>(settingsKey);
      if (before) queryClient.setQueryData(settingsKey, { ...before, ...change });
      return before;
    },
    onSuccess: (settings) => queryClient.setQueryData(settingsKey, withHiddenFeatures(settings)),
    onError: (_error, _change, before) => before && queryClient.setQueryData(settingsKey, before),
  });
}
