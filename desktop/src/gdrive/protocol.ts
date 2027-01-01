import { extname } from 'node:path';
import { serveRangeRequest } from '../downloads';
import type { LibraryDatabase } from '../library/db';
import { mimeForAudioExt } from '../library/metadata';
import { logWarn } from '../logging/logger';
import { getGoogleDriveAccessToken } from './auth';

export const GDRIVE_SRC_SCHEME = 'bitchord-gdrive-src';
const HEADER_TIMEOUT_MS = 15_000;

let activeStreamTrackId: string | null = null;
let activeStreamGeneration = 0;
const activeRequests = new Map<symbol, { trackId: string; controller: AbortController }>();

const NO_STORE_HEADERS = {
  'Content-Type': 'text/plain',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
} as const;

/**
 * Sets the currently active Google Drive track and aborts any older in-flight
 * upstream `fetch` requests for previous tracks so stale responses cannot leak across skips.
 */
export function setActiveGdriveStreamTrack(trackId: string | null): number {
  activeStreamGeneration += 1;
  activeStreamTrackId = trackId;
  for (const [key, entry] of activeRequests) {
    if (trackId === null || entry.trackId !== trackId) {
      entry.controller.abort(new DOMException('Superseded by new track', 'AbortError'));
      activeRequests.delete(key);
    }
  }
  return activeStreamGeneration;
}

export function gdriveStreamUrl(trackId: string, generation?: number): string {
  const base = `${GDRIVE_SRC_SCHEME}://track/${encodeURIComponent(trackId)}`;
  return generation !== undefined ? `${base}?g=${generation}` : base;
}

export function extractDriveFileId(trackId: string): string | null {
  if (!trackId.startsWith('gdrive_')) return null;
  const id = trackId.slice('gdrive_'.length).trim();
  return id || null;
}

/**
 * Handles `bitchord-gdrive-src://track/<trackId>` with offline-first download check,
 * transparent OAuth Bearer auth, 401 refresh retry, Range forwarding, and MIME override.
 */
export async function handleGdriveSourceRequest(
  request: Request,
  db: LibraryDatabase,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  let trackId = '';
  try {
    const parsed = new URL(request.url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    trackId = decodeURIComponent(parts[0] ?? '');
  } catch {
    return new Response('Invalid URL', { status: 400 });
  }
  if (!trackId || trackId.includes('/') || trackId.includes('\\')) {
    return new Response('Invalid track ID', { status: 400, headers: NO_STORE_HEADERS });
  }

  // Offline-first: serve completed downloaded local copy if present on disk.
  const downloadedPath = db.getCompletedDownloadPath(trackId);
  if (downloadedPath) {
    return serveRangeRequest(request, async () => {
      const { stat } = await import('node:fs/promises');
      const info = await stat(downloadedPath).catch(() => null);
      if (!info?.isFile()) return null;
      return {
        path: downloadedPath,
        mime: mimeForAudioExt(extname(downloadedPath)) ?? 'application/octet-stream',
        sizeBytes: info.size,
      };
    });
  }

  const track = db.getTrackById(trackId);
  const fileId = extractDriveFileId(trackId);
  if (!track || track.source !== 'gdrive' || !fileId) {
    logWarn('gdrive-protocol', `Google Drive track not found: ${trackId}`);
    return new Response('Not found', { status: 404, headers: NO_STORE_HEADERS });
  }

  const mediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const rawRange = request.headers.get('range');
  const rangeHeader = rawRange || (request.method !== 'HEAD' ? 'bytes=0-' : null);
  const reqGeneration = activeStreamGeneration;

  if (activeStreamTrackId !== null && activeStreamTrackId !== trackId) {
    return new Response('Aborted', { status: 499, headers: NO_STORE_HEADERS });
  }

  console.log(
    `[${new Date().toISOString()}] [gdrive-protocol] ${request.method} ${trackId} range=${rangeHeader ?? 'none'}`,
  );

  const reqKey = Symbol('gdrive-req');

  const attemptFetch = async (forceRefresh: boolean): Promise<Response> => {
    const controller = new AbortController();
    activeRequests.set(reqKey, { trackId, controller });
    const combinedSignal = request.signal
      ? AbortSignal.any([request.signal, controller.signal])
      : controller.signal;

    const token = await getGoogleDriveAccessToken(db, forceRefresh, fetchFn);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (rangeHeader) headers.Range = rangeHeader;
    const headerTimer = setTimeout(() => {
      controller.abort(new DOMException(`Header timeout after ${HEADER_TIMEOUT_MS}ms`, 'TimeoutError'));
    }, HEADER_TIMEOUT_MS);
    try {
      const res = await fetchFn(mediaUrl, {
        method: request.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        signal: combinedSignal,
      });
      if (res.status === 401 && !forceRefresh) {
        return await attemptFetch(true);
      }
      return res;
    } catch (err) {
      const isTimeout =
        (controller.signal.reason instanceof Error && controller.signal.reason.name === 'TimeoutError') ||
        (err instanceof Error && err.name === 'TimeoutError');
      if (isTimeout) {
        throw new DOMException(`Header timeout after ${HEADER_TIMEOUT_MS}ms`, 'TimeoutError');
      }
      throw err;
    } finally {
      clearTimeout(headerTimer);
    }
  };

  let upstream: Response;
  try {
    try {
      upstream = await attemptFetch(false);
    } catch (firstErr) {
      const isTimeout = firstErr instanceof Error && firstErr.name === 'TimeoutError';
      const stillCurrent =
        !request.signal?.aborted && (activeStreamTrackId === null || activeStreamTrackId === trackId);
      if (isTimeout && stillCurrent) {
        logWarn('gdrive-protocol', `Header timeout for ${trackId}, retrying once`);
        upstream = await attemptFetch(false);
      } else {
        throw firstErr;
      }
    }
  } catch (err) {
    activeRequests.delete(reqKey);
    const isTimeout = err instanceof Error && err.name === 'TimeoutError';
    const isAbort = !isTimeout && (request.signal?.aborted || (err instanceof Error && err.name === 'AbortError'));
    const detail = err instanceof Error ? err.message : String(err);
    if (isAbort) {
      logWarn('gdrive-protocol', `Aborted ${trackId}: ${detail}`);
      return new Response('Aborted', { status: 499, headers: NO_STORE_HEADERS });
    }
    logWarn('gdrive-protocol', `Stream failed for ${trackId}: ${detail}`);
    console.warn(`[${new Date().toISOString()}] [gdrive-protocol] fetch error for ${trackId}:`, err);
    return new Response('Google Drive stream unavailable', { status: 502, headers: NO_STORE_HEADERS });
  }

  activeRequests.delete(reqKey);

  // Discard stale upstream responses if the user skipped to another track while headers were in flight.
  if (
    reqGeneration !== activeStreamGeneration &&
    activeStreamTrackId !== null &&
    activeStreamTrackId !== trackId
  ) {
    try {
      await upstream.body?.cancel();
    } catch {
      // Ignore cancel errors on stale streams.
    }
    return new Response('Aborted', { status: 499, headers: NO_STORE_HEADERS });
  }

  console.log(
    `[${new Date().toISOString()}] [gdrive-protocol] upstream status=${upstream.status} cl=${upstream.headers.get('content-length') ?? 'none'} cr=${upstream.headers.get('content-range') ?? 'none'}`,
  );

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => '');
    const msg = `Upstream HTTP ${upstream.status} for ${trackId} (${track.sourcePath}): ${errText.slice(0, 300)}`;
    logWarn('gdrive-protocol', msg);
    console.warn(`[${new Date().toISOString()}] [gdrive-protocol] ${msg}`);
    return new Response(errText || upstream.statusText, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: NO_STORE_HEADERS,
    });
  }

  const outHeaders = new Headers();
  const mime = mimeForAudioExt(extname(track.sourcePath)) ?? upstream.headers.get('content-type') ?? 'audio/flac';
  outHeaders.set('Content-Type', mime);
  outHeaders.set('Accept-Ranges', 'bytes');
  outHeaders.set('Cache-Control', 'no-store');
  outHeaders.set('Access-Control-Allow-Origin', '*');
  const cl = upstream.headers.get('content-length');
  if (cl) outHeaders.set('Content-Length', cl);
  const cr = upstream.headers.get('content-range');
  if (cr) outHeaders.set('Content-Range', cr);

  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders,
  });
}
