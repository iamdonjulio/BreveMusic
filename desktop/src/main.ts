import { app, BrowserWindow, ipcMain, net, protocol, session } from 'electron';
import { existsSync, statSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { errorResponse, isBridgeRequest } from '@bitchord/shared/bridge';
import { releaseMemoryWhileHidden } from './memory';
import { attachTrayWindow, closeToTray, flushDesktopSettings, onSessionEnd, resolveTrayRpc, settingsNow, setUpTray, updateTrayPlayback } from './tray';
import { setUpThumbar, type ThumbarController } from './thumbar';
import { ensureAppFolders } from './appPaths';
import { detectDesktopLogHeading } from './deviceInfo';
import { deleteDownload, downloadExists, findAnimatedArt, handleLocalAudioRequest, handleLocalThumbRequest, listDownloads, readDownloadCover, readLyrics, revealDownload, saveAnimatedArt, saveDownload, saveLyrics } from './downloads';
import { configFlush, configGet, configSet } from './configStore';
import { playbackFlush, playbackGet, playbackSaveNow, playbackSet } from './playbackStore';
import { browserWindows, closeBrowserWindow, openBrowserWindow, openExternally, opensInApp } from './windows';
import {
  disposeExclusiveSync,
  getExclusiveCapabilities,
  getExclusivePlaybackState,
  isExclusiveSupported,
  listExclusiveDevices,
  onExclusiveState,
  pauseExclusivePlayback,
  resumeExclusivePlayback,
  seekExclusivePlayback,
  startExclusivePlayback,
  stopExclusivePlayback,
} from './exclusiveAudio';
import { serveUpdates } from './updates';
import { ARTWORK_SCHEME } from './library/db';
import { closeLibraryDb, serveLibrary } from './library/ipc';
import { GDRIVE_SRC_SCHEME } from './gdrive/protocol';
import { LOCAL_SRC_SCHEME } from './local/indexer';


/**
 * BitChord's desktop app: the web player (app's build) in a window, with
 * the companion extension's work done here instead of in a browser
 * extension. The page finds it as it finds the Firefox extension, through
 * window messages (preload.ts relays them over IPC), so the site's code is
 * the same.
 */

const APP_SCHEME = 'app';
const APP_ORIGIN = `${APP_SCHEME}://bitchord`;
const DEV_ORIGIN = 'http://localhost:5173';
const DEV = process.argv.includes('--dev');
const PAGE_ORIGIN = DEV ? DEV_ORIGIN : APP_ORIGIN;

const RENDERER_DIR = join(__dirname, '..', 'renderer');

const COVER_SCHEME = 'bitchord-cover';
const LOCAL_SCHEME = 'bitchord-local';
const THUMB_SCHEME = 'bitchord-thumb';

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true },
  },
  {
    scheme: COVER_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: LOCAL_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: THUMB_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: ARTWORK_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: LOCAL_SRC_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: GDRIVE_SRC_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

// A music player works while it's behind other windows or in the tray. Left
// to itself, Chromium treats a window that isn't in front as backgrounded and
// runs it at a lower priority (on Windows 11, in efficiency mode): Automix's
// analysis of a song took 172 s instead of 70 s, and its memory stayed up
// for as long.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-background-timer-throttling');

// `gc()` for the page (app/src/lib/gc.ts): Automix lets go of ~90 MB
// decodes that an otherwise quiet music player can leave uncollected for
// minutes. Measured: 273 MB → 123 MB in the page's process.
app.commandLine.appendSwitch('js-flags', '--expose-gc');

if (!app.requestSingleInstanceLock()) app.quit();

let mainWindow: BrowserWindow | null = null;
let thumbar: ThumbarController | null = null;

// ---- The site, from the app's own files ------------------------------------------

/** app://bitchord/<path> → renderer/<path>; anything that isn't a file is the SPA's index.html. */
function serveRenderer(): void {
  protocol.handle(APP_SCHEME, (request) => {
    const { pathname } = new URL(request.url);
    const relative = normalize(decodeURIComponent(pathname)).replace(/^[\\/]+/, '');
    let file = join(RENDERER_DIR, relative);
    if (!file.startsWith(RENDERER_DIR + sep) || !existsSync(file) || statSync(file).isDirectory()) {
      file = join(RENDERER_DIR, 'index.html');
    }
    return net.fetch(pathToFileURL(file).toString(), { bypassCustomProtocolHandlers: true });
  });
}

// ---- Header rules ----------------------------------------------------------------

const appHost = () => new URL(PAGE_ORIGIN).hostname;

/** `scheme://host[:port]`. Node's URL calls a custom scheme's origin "null", so it's built by hand. */
function originOf(url: string | undefined): string | null {
  try {
    const { protocol, host } = new URL(url ?? '');
    return `${protocol}//${host}`;
  } catch {
    return null;
  }
}

/** Only the app's own page, at its own origin, talks to the bridge. */
function fromPage(event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }): boolean {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false;
  return originOf(event.senderFrame?.url) === PAGE_ORIGIN;
}

function serveBridge(): void {
  ipcMain.handle('bitchord-bridge:call', async (event, message: unknown) => {
    if (!isBridgeRequest(message)) return null;
    if (!fromPage(event)) return errorResponse(message.id, 'forbidden', 'Only the BitChord page may use the bridge.');
    return errorResponse(message.id, 'unsupported', 'Legacy extension bridge is disabled.');
  });
}

// ---- The window ------------------------------------------------------------------

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 560,
    title: 'Breve Music',
    show: false,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    frame: false,
    titleBarStyle: 'hidden',
    // macOS keeps its own window buttons with the title bar hidden; they sit
    // at the top of the sidebar, above the BitChord logo, which the sidebar
    // leaves room for (app/src/shell/Sidebar.tsx, MAC_TRAFFIC_LIGHTS).
    ...(process.platform === 'darwin' && { trafficLightPosition: { x: 18, y: 18 } }),
    icon: join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Playback keeps going, and its timers keep their pace, while minimised.
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  thumbar?.attach(mainWindow);
  attachTrayWindow(mainWindow);

  // Tell the page when the window enters or leaves OS full screen, so the
  // full-screen player can show or hide its own toggle accordingly.
  // The page needs both flags: a maximized window already fills the screen (so
  // the in-app full-screen button is redundant there), while OS full screen is
  // the state the button itself enters and exits.
  const broadcastWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('bitchord-desktop:window-state', {
      maximized: mainWindow.isMaximized(),
      fullscreen: mainWindow.isFullScreen(),
    });
  };
  mainWindow.on('enter-full-screen', broadcastWindowState);
  mainWindow.on('leave-full-screen', broadcastWindowState);
  mainWindow.on('maximize', broadcastWindowState);
  mainWindow.on('unmaximize', broadcastWindowState);

  // Sign-ins open in the app's own browser; every other link in the system's.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (opensInApp(url)) openBrowserWindow(url, mainWindow);
    else openExternally(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (originOf(url) === PAGE_ORIGIN) return;
    event.preventDefault();
    if (opensInApp(url)) openBrowserWindow(url, mainWindow);
    else openExternally(url);
  });

  // With the tray on, closing hides the window and the music keeps playing (tray.ts).
  mainWindow.on('close', (event) => mainWindow && closeToTray(mainWindow, event));
  // Windows: logging off or shutting down closes it for real.
  mainWindow.on('session-end', onSessionEnd);
  // Minimised or in the tray: the page goes to the background and lets go of memory.
  releaseMemoryWhileHidden(mainWindow);

  mainWindow.on('closed', () => {
    mainWindow = null;
    // Sign-in windows don't outlive the player (macOS keeps the app itself running).
    for (const { id } of browserWindows()) closeBrowserWindow(id);
  });

  void mainWindow.loadURL(`${PAGE_ORIGIN}/`);
  if (DEV) mainWindow.webContents.openDevTools({ mode: 'detach' });
}

/** Brings the window back: from the tray, the dock, or launching BitChord again. */
function showMainWindow(): void {
  if (!mainWindow) return createMainWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

app.on('second-instance', showMainWindow);

/** The page's Settings → Desktop section (app/src/desktop.ts, through preload.ts). */
async function serveDesktopSettings(): Promise<void> {
  const update = await setUpTray(() => mainWindow, createMainWindow);
  const deviceHeading = detectDesktopLogHeading(app.getVersion());
  ipcMain.handle('bitchord-desktop:settings', (event) => (fromPage(event) ? settingsNow() : null));
  ipcMain.handle('bitchord-desktop:set-settings', (event, change: unknown) =>
    fromPage(event) && change && typeof change === 'object' ? update(change) : null,
  );
  ipcMain.handle('bitchord-desktop:device-heading', (event) => (fromPage(event) ? deviceHeading : null));
}

/** Serves embedded cover art directly from downloaded audio files inside `BitChord/songs`. */
function serveDownloadedCovers(): void {
  protocol.handle(COVER_SCHEME, async (request) => {
    try {
      const { pathname } = new URL(request.url);
      const rawName = decodeURIComponent(pathname.replace(/^\/+/, ''));
      const cover = await readDownloadCover(rawName);
      if (!cover) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(cover.bytes), {
        status: 200,
        headers: {
          'Content-Type': cover.mime,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=86400',
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

const LOCAL_AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
};

/**
 * `audio.crossOrigin = 'anonymous'` sends CORS requests to local `rclone serve http`
 * streams, and Windows `rclone` reports `application/x-flac` instead of `audio/flac`.
 * Normalize MIME types and add CORS + Range expose headers for loopback HTTP streams.
 */
function installLocalStreamHeaderRules(): void {
  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ['http://127.0.0.1:*/*'] },
    (details, callback) => {
      const headers = { ...details.responseHeaders };
      let extMime: string | undefined;
      try {
        const pathname = new URL(details.url).pathname.toLowerCase();
        const dot = pathname.lastIndexOf('.');
        if (dot !== -1) extMime = LOCAL_AUDIO_MIME_BY_EXT[pathname.slice(dot)];
      } catch {
        // Ignore malformed URL.
      }

      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (
          lower === 'access-control-allow-origin' ||
          lower === 'access-control-allow-methods' ||
          lower === 'access-control-allow-headers' ||
          lower === 'access-control-expose-headers'
        ) {
          delete headers[key];
          continue;
        }
        if (lower === 'content-type' && extMime) {
          const val = Array.isArray(headers[key]) ? headers[key][0] : String(headers[key]);
          if (val && (val.includes('application/x-flac') || val.includes('application/octet-stream'))) {
            headers[key] = [extMime];
          }
        }
      }

      headers['Access-Control-Allow-Origin'] = ['*'];
      headers['Access-Control-Allow-Methods'] = ['GET, HEAD, OPTIONS'];
      headers['Access-Control-Allow-Headers'] = ['Range, Content-Type, Origin'];
      headers['Access-Control-Expose-Headers'] = ['Content-Range, Content-Length, Accept-Ranges, Content-Type'];
      callback({ responseHeaders: headers });
    },
  );
}

app.whenReady().then(async () => {
  try {
    ensureAppFolders();
  } catch (error) {
    console.error('BitChord: failed creating app folders', error);
  }
  serveRenderer();
  serveDownloadedCovers();
  protocol.handle(LOCAL_SCHEME, (request) => handleLocalAudioRequest(request));
  protocol.handle(THUMB_SCHEME, (request) => handleLocalThumbRequest(request));
  installLocalStreamHeaderRules();
  serveBridge();
  await serveDesktopSettings();
  // Local SQLite library & SourceProvider registry.
  serveLibrary(() => mainWindow, fromPage);
  // Software updates from TeamBitChord/BitChord-PC's releases (updates.ts).
  serveUpdates(() => mainWindow, fromPage);

  // The app's own folder in the user's Music directory, and its JSON config.
  ipcMain.handle('bitchord-app:get-root', (event) => (fromPage(event) ? ensureAppFolders() : null));
  ipcMain.handle('bitchord-downloads:save', (event, name: unknown, extension: unknown, bytes: unknown) =>
    fromPage(event) ? saveDownload(name, extension, bytes) : null,
  );
  ipcMain.handle('bitchord-downloads:save-lyrics', (event, name: unknown, extension: unknown, content: unknown) =>
    fromPage(event) ? saveLyrics(name, extension, content) : null,
  );
  ipcMain.handle('bitchord-downloads:read-lyrics', (event, path: unknown) =>
    fromPage(event) ? readLyrics(path) : null,
  );
  ipcMain.handle('bitchord-downloads:save-animated-art', (event, name: unknown, extension: unknown, bytes: unknown) =>
    fromPage(event) ? saveAnimatedArt(name, extension, bytes) : null,
  );
  ipcMain.handle('bitchord-downloads:find-animated-art', (event, query: unknown) =>
    fromPage(event) ? findAnimatedArt(query) : null,
  );
  ipcMain.handle('bitchord-downloads:exists', (event, path: unknown) => (fromPage(event) ? downloadExists(path) : false));
  ipcMain.handle('bitchord-downloads:list', (event) => (fromPage(event) ? listDownloads() : []));
  ipcMain.handle('bitchord-downloads:remove', (event, path: unknown) => (fromPage(event) ? deleteDownload(path) : false));
  ipcMain.handle('bitchord-downloads:reveal', (event, path: unknown) => (fromPage(event) ? revealDownload(path) : false));
  ipcMain.handle('bitchord-config:get', (event) => (fromPage(event) ? configGet() : null));
  ipcMain.handle('bitchord-config:set', (event, patch: unknown) => {
    if (!fromPage(event)) return null;
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) configSet(patch as Record<string, unknown>);
    return configGet();
  });

  // Dedicated config/playback.json for resuming the last played song and its timestamp.
  ipcMain.handle('bitchord-playback:get', (event) => (fromPage(event) ? playbackGet() : null));
  ipcMain.handle('bitchord-playback:set', (event, state: unknown) => (fromPage(event) ? playbackSet(state) : null));
  ipcMain.on('bitchord-playback:save-now', (event, state: unknown) => {
    if (fromPage(event)) playbackSaveNow(state);
  });

  // Windows taskbar hover controls (Previous / Play-Pause / Next).
  thumbar = setUpThumbar(() => mainWindow);
  ipcMain.on('bitchord-playback:thumbar', (event, state: unknown) => {
    if (fromPage(event)) thumbar?.update(state);
  });
  ipcMain.on('bitchord-playback:tray', (event, state: unknown) => {
    if (fromPage(event)) updateTrayPlayback(state);
  });
  ipcMain.on('bitchord-playback:tray-rpc-result', (event, result: unknown) => {
    if (fromPage(event)) resolveTrayRpc(result);
  });

  // Window full screen, backed by the OS (Windows API) rather than the page's
  // document.fullscreenElement, so it remembers and restores the windowed bounds.
  ipcMain.handle('bitchord-window:state', (event) => (!fromPage(event) ? null : {
    maximized: mainWindow?.isMaximized() ?? false,
    fullscreen: mainWindow?.isFullScreen() ?? false,
  }));
  ipcMain.handle('bitchord-window:set-fullscreen', (event, on: unknown) => {
    if (!fromPage(event) || !mainWindow) return null;
    mainWindow.setFullScreen(!!on);
    return mainWindow.isFullScreen();
  });

  // Window control IPC for the frameless custom title bar.
  ipcMain.on('window:minimize', (event) => {
    if (fromPage(event)) mainWindow?.minimize();
  });
  ipcMain.on('window:maximize', (event) => {
    if (!fromPage(event) || !mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:close', (event) => {
    if (fromPage(event)) mainWindow?.close();
  });
  // macOS draws its own window buttons (the traffic lights) over the page; the
  // full-screen player has its own chrome there, so it hides them while open.
  ipcMain.on('window:set-buttons-visible', (event, on: unknown) => {
    if (!fromPage(event) || !mainWindow || process.platform !== 'darwin') return;
    mainWindow.setWindowButtonVisibility(!!on);
  });
  ipcMain.on('bitchord-desktop:open-external', (event, url: unknown) => {
    if (fromPage(event) && typeof url === 'string') openExternally(url);
  });

  // Native Bit-Perfect audio engine: WASAPI Exclusive, Windows only.
  if (process.platform === 'win32') {
    onExclusiveState((state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('bitchord-exclusive:state', state);
      }
    });
    ipcMain.handle('bitchord-exclusive:supported', (event) => (fromPage(event) ? isExclusiveSupported() : false));
    ipcMain.handle('bitchord-exclusive:capabilities', (event) => (fromPage(event) ? getExclusiveCapabilities() : null));
    ipcMain.handle('bitchord-exclusive:devices', (event) => (fromPage(event) ? listExclusiveDevices() : []));
    ipcMain.handle('bitchord-exclusive:state', (event) => (fromPage(event) ? getExclusivePlaybackState() : null));
    ipcMain.handle('bitchord-exclusive:start', (event, options: unknown) => {
      if (!fromPage(event) || !options || typeof options !== 'object') return null;
      const opts = options as Record<string, unknown>;
      const desktopCfg = settingsNow();
      return startExclusivePlayback({
        path: typeof opts.path === 'string' ? opts.path : undefined,
        url: typeof opts.url === 'string' ? opts.url : undefined,
        bytes: ArrayBuffer.isView(opts.bytes) ? (opts.bytes as Uint8Array) : undefined,
        deviceId: 'deviceId' in opts ? (opts.deviceId as string | null) : desktopCfg.bitPerfectDeviceId,
        autoExternalOnly: true,
        startSec: typeof opts.startSec === 'number' ? opts.startSec : 0,
        paused: typeof opts.paused === 'boolean' ? opts.paused : false,
      });
    });
    ipcMain.handle('bitchord-exclusive:pause', (event) => {
      if (fromPage(event)) pauseExclusivePlayback();
    });
    ipcMain.handle('bitchord-exclusive:resume', (event) => {
      if (fromPage(event)) resumeExclusivePlayback();
    });
    ipcMain.handle('bitchord-exclusive:seek', (event, sec: unknown) => {
      if (fromPage(event) && typeof sec === 'number') seekExclusivePlayback(sec);
    });
    ipcMain.handle('bitchord-exclusive:stop', (event) => (fromPage(event) ? stopExclusivePlayback() : undefined));
  }

  createMainWindow();
  app.on('activate', showMainWindow);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  disposeExclusiveSync();
  thumbar?.dispose();
  playbackFlush();
  flushDesktopSettings();
  configFlush();
  void closeLibraryDb();
});

app.on('will-quit', () => {
  void closeLibraryDb();
});
