import { stat } from 'node:fs/promises';
import { extname, normalize, sep } from 'node:path';
import { serveRangeRequest, type ResolvedLocalAudio } from '../downloads';
import type { LibraryDatabase } from '../library/db';
import { mimeForAudioExt } from '../library/metadata';
import { logWarn } from '../logging/logger';
import { loadLocalConfig, type LocalFolderEntry } from './config';

function canonicalPrefix(p: string): string {
  const n = normalize(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

export function isPathInsideFolders(targetPath: string, folders: LocalFolderEntry[]): boolean {
  const target = canonicalPrefix(targetPath);
  for (const folder of folders) {
    const root = canonicalPrefix(folder.path);
    const withSep = root.endsWith(sep) ? root : `${root}${sep}`;
    if (target === root || target.startsWith(withSep)) return true;
  }
  return false;
}

export async function resolveLocalSourceTrack(
  trackId: string,
  db: Pick<LibraryDatabase, 'getTrackById' | 'getSourceConfig'> & Partial<Pick<LibraryDatabase, 'getCompletedDownloadPath'>>,
): Promise<ResolvedLocalAudio | null> {
  if (!trackId || trackId.includes('/') || trackId.includes('\\')) return null;

  // Offline-first: serve completed downloaded local copy if present on disk.
  const downloadedPath = db.getCompletedDownloadPath?.(trackId) ?? null;
  if (downloadedPath) {
    const dlInfo = await stat(downloadedPath).catch(() => null);
    if (dlInfo?.isFile()) {
      const ext = extname(downloadedPath).toLowerCase();
      return {
        path: downloadedPath,
        mime: mimeForAudioExt(ext) ?? 'application/octet-stream',
        sizeBytes: dlInfo.size,
      };
    }
    logWarn('protocol', `Completed download missing on disk for ${trackId}: ${downloadedPath}`);
  }

  const track = db.getTrackById(trackId);
  if (!track || track.source !== 'local' || !track.sourcePath) {
    logWarn('protocol', `Local source track not resolvable for ${trackId}`);
    return null;
  }

  const config = loadLocalConfig(db as LibraryDatabase);
  if (!isPathInsideFolders(track.sourcePath, config.folders)) {
    logWarn('protocol', `Refused local track outside configured folders: ${track.sourcePath}`);
    return null;
  }

  const info = await stat(track.sourcePath).catch(() => null);
  if (!info?.isFile()) {
    logWarn('protocol', `Local file missing on disk: ${track.sourcePath}`);
    return null;
  }

  const ext = extname(track.sourcePath).toLowerCase();
  return {
    path: track.sourcePath,
    mime: mimeForAudioExt(ext) ?? 'application/octet-stream',
    sizeBytes: info.size,
  };
}

/** Handles `bitchord-local-src://track/<trackId>` with HTTP 200/206 byte ranges and CORS headers. */
export function handleLocalSourceRequest(request: Request, db: LibraryDatabase): Promise<Response> {
  return serveRangeRequest(request, (trackId) => resolveLocalSourceTrack(trackId, db));
}
