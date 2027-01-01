import { extname } from 'node:path';
import { serveRangeRequest } from '../downloads';
import type { LibraryDatabase } from '../library/db';
import { mimeForAudioExt } from '../library/metadata';
import { logWarn } from '../logging/logger';
import { getGoogleDriveAccessToken } from './auth';

export const GDRIVE_SRC_SCHEME = 'bitchord-gdrive-src';

export function gdriveStreamUrl(trackId: string): string {
  return `${GDRIVE_SRC_SCHEME}://track/${encodeURIComponent(trackId)}`;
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
    return new Response('Invalid track ID', { status: 400 });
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
    return new Response('Not found', { status: 404 });
  }

  const mediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const rangeHeader = request.headers.get('range');
  console.log(
    `[${new Date().toISOString()}] [gdrive-protocol] ${request.method} ${trackId} range=${rangeHeader ?? 'none'}`,
  );

  const doFetch = async (forceRefresh: boolean) => {
    const token = await getGoogleDriveAccessToken(db, forceRefresh, fetchFn);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (rangeHeader) headers.Range = rangeHeader;
    return fetchFn(mediaUrl, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      signal: request.signal,
    });
  };

  let upstream: Response;
  try {
    upstream = await doFetch(false);
    if (upstream.status === 401) {
      upstream = await doFetch(true);
    }
  } catch (err) {
    if (request.signal.aborted) {
      return new Response('Aborted', { status: 499 });
    }
    logWarn('gdrive-protocol', `Stream failed for ${trackId}: ${err instanceof Error ? err.message : String(err)}`);
    console.warn(`[${new Date().toISOString()}] [gdrive-protocol] fetch error for ${trackId}:`, err);
    return new Response('Google Drive stream unavailable', { status: 502 });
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
      headers: { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' },
    });
  }

  const outHeaders = new Headers();
  const mime = mimeForAudioExt(extname(track.sourcePath)) ?? upstream.headers.get('content-type') ?? 'audio/flac';
  outHeaders.set('Content-Type', mime);
  outHeaders.set('Accept-Ranges', 'bytes');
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
