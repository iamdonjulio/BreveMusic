import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, rename, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import {
  isRcloneSourceId,
  type DetailedTrackTags,
  type EditableTrackTags,
  type SaveAlbumTagsRequest,
  type SaveAlbumTagsResult,
  type SaveTrackTagsResult,
  type SourceTrack,
} from '@bitchord/shared/sources';
import { ByteVector, File, Picture, PictureType, type IPicture } from 'node-taglib-sharp';
import type { LibraryDatabase } from '../library/db';
import { logError, logInfo, logWarn } from '../logging/logger';
import { detectDefaultRclonePath, getRcloneSource, resolveEffectiveRcloneConfig } from '../rclone/config';

const SUPPORTED_TAG_WRITE_EXTS = new Set(['.flac', '.mp3', '.m4a', '.mp4', '.ogg', '.opus', '.wav', '.aif', '.aiff']);

function parseDataUrl(dataUrl: string): { mime: string; bytes: Buffer } | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (!match) return null;
  const mime = match[1]!.toLowerCase();
  const bytes = Buffer.from(match[2]!, 'base64');
  if (!bytes.byteLength) return null;
  return { mime, bytes };
}

function toDataUrl(pic: IPicture | undefined): string | null {
  if (!pic?.data || pic.data.length === 0) return null;
  const mime = pic.mimeType || 'image/jpeg';
  const buf = Buffer.from(pic.data.toByteArray());
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export async function readDetailedTagsFromFile(filePath: string): Promise<DetailedTrackTags> {
  const file = File.createFromPath(filePath);
  try {
    const t = file.tag;
    const frontPic = t.pictures?.find((p) => p.type === PictureType.FrontCover) ?? t.pictures?.[0];
    return {
      title: t.title?.trim() || '',
      artist: t.performers?.filter(Boolean).join(', ') || '',
      album: t.album?.trim() || '',
      albumArtist: t.albumArtists?.filter(Boolean).join(', ') || '',
      trackNumber: t.track > 0 ? t.track : null,
      discNumber: t.disc > 0 ? t.disc : null,
      year: t.year > 0 ? t.year : null,
      genre: t.genres?.filter(Boolean).join(', ') || null,
      label: t.publisher?.trim() || null,
      copyright: t.copyright?.trim() || null,
      isrc: t.isrc?.trim() || null,
      lyrics: t.lyrics?.trim() || null,
      artworkDataUrl: toDataUrl(frontPic),
    };
  } finally {
    file.dispose();
  }
}

/**
 * Losslessly updates embedded tags on [filePath] via a temp file + atomic rename,
 * preserving all untouched tags and artwork without re-encoding audio.
 */
export async function writeTagsToFile(filePath: string, edits: EditableTrackTags): Promise<void> {
  const ext = extname(filePath).toLowerCase();
  if (!SUPPORTED_TAG_WRITE_EXTS.has(ext)) {
    throw new Error(`Tag editing is not supported for ${ext || 'unknown'} files.`);
  }

  const dir = dirname(filePath);
  const tempPath = join(dir, `.breve-tag-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext}`);
  await copyFile(filePath, tempPath);

  try {
    const file = File.createFromPath(tempPath);
    try {
      const t = file.tag;

      if (edits.title !== undefined) t.title = edits.title.trim();
      if (edits.artist !== undefined) {
        const list = edits.artist
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean);
        t.performers = list.length ? list : [];
      }
      if (edits.album !== undefined) t.album = edits.album.trim();
      if (edits.albumArtist !== undefined) {
        const list = edits.albumArtist
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean);
        t.albumArtists = list.length ? list : [];
      }
      if (edits.trackNumber !== undefined) t.track = edits.trackNumber && edits.trackNumber > 0 ? edits.trackNumber : 0;
      if (edits.discNumber !== undefined) t.disc = edits.discNumber && edits.discNumber > 0 ? edits.discNumber : 0;
      if (edits.year !== undefined) t.year = edits.year && edits.year > 0 ? edits.year : 0;
      if (edits.genre !== undefined) {
        const genres = (edits.genre ?? '')
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean);
        t.genres = genres;
      }
      if (edits.label !== undefined) t.publisher = edits.label?.trim() || '';
      if (edits.copyright !== undefined) t.copyright = edits.copyright?.trim() || '';
      if (edits.isrc !== undefined) t.isrc = edits.isrc?.trim() || '';
      if (edits.lyrics !== undefined) t.lyrics = edits.lyrics ?? '';

      if (edits.clearArtwork) {
        t.pictures = [];
      } else if (edits.artworkDataUrl) {
        const parsed = parseDataUrl(edits.artworkDataUrl);
        if (parsed) {
          const pic = Picture.fromData(ByteVector.fromByteArray(parsed.bytes));
          pic.mimeType = parsed.mime;
          pic.type = PictureType.FrontCover;
          pic.description = 'Cover';
          const others = (t.pictures ?? []).filter((p) => p.type !== PictureType.FrontCover);
          t.pictures = [pic, ...others];
        }
      }

      file.save();
    } finally {
      file.dispose();
    }

    await rename(tempPath, filePath);
  } catch (err) {
    await unlink(tempPath).catch(() => {});
    throw err;
  }
}

async function runRcloneCopyto(
  binary: string,
  configPath: string,
  src: string,
  dst: string,
  spawnFn: typeof spawn,
): Promise<void> {
  const args = ['copyto', src, dst];
  if (configPath) args.push('--config', configPath);

  await new Promise<void>((resolve, reject) => {
    const child = spawnFn(binary, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer | string) => {
      stderr = `${stderr}${d.toString()}`.slice(-1000);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `rclone copyto exited with code ${code ?? 'unknown'}`));
    });
  });
}

export interface TagEditorOptions {
  spawnFn?: typeof spawn;
  /** When true, persist to SQLite immediately and run file/rclone writeback asynchronously. */
  background?: boolean;
}

async function performFileTagWriteback(
  db: LibraryDatabase,
  track: SourceTrack,
  edits: EditableTrackTags,
  spawnFn: typeof spawn,
): Promise<{ size: number | null; modifiedAt: number }> {
  let nextSize = track.size ?? null;
  let nextModifiedAt = Date.now();

  if (track.source === 'local') {
    await writeTagsToFile(track.sourcePath, edits);
    const info = await stat(track.sourcePath).catch(() => null);
    nextSize = info?.size ?? nextSize;
    nextModifiedAt = info ? Math.round(info.mtimeMs) : nextModifiedAt;
  } else if (isRcloneSourceId(track.source)) {
    const srcConfig = getRcloneSource(db, track.source);
    if (!srcConfig) throw new Error(`rclone source ${track.source} not found`);
    const effective = resolveEffectiveRcloneConfig(db, srcConfig);
    const binary =
      effective.rclonePath || detectDefaultRclonePath() || (process.platform === 'win32' ? 'rclone.exe' : 'rclone');
    const remoteFile = `${effective.remote.replace(/\/+$/, '')}/${track.sourcePath.replace(/^\/+/, '')}`;
    const ext = extname(track.sourcePath) || '.flac';
    const workDir = await mkdtemp(join(tmpdir(), 'breve-tags-'));
    const tempFile = join(workDir, `track${ext}`);

    try {
      await runRcloneCopyto(binary, effective.configPath, remoteFile, tempFile, spawnFn);
      await writeTagsToFile(tempFile, edits);
      const info = await stat(tempFile).catch(() => null);
      nextSize = info?.size ?? nextSize;
      await runRcloneCopyto(binary, effective.configPath, tempFile, remoteFile, spawnFn);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }

    const localCopy = db.getCompletedDownloadPath(track.id);
    if (localCopy) {
      await writeTagsToFile(localCopy, edits).catch(() => {});
    }
  } else {
    throw new Error(`File tag writing not supported for source ${track.source}`);
  }

  return { size: nextSize, modifiedAt: nextModifiedAt };
}

export async function readTrackDetailedTags(db: LibraryDatabase, trackId: string): Promise<DetailedTrackTags | null> {
  const track = db.getTrackById(trackId);
  if (!track) return null;

  const localCopy = track.source === 'local' ? track.sourcePath : db.getCompletedDownloadPath(trackId);
  if (localCopy) {
    try {
      return await readDetailedTagsFromFile(localCopy);
    } catch {
      // Fall back to DB metadata below.
    }
  }

  return {
    title: track.title,
    artist: track.artist,
    album: track.album,
    albumArtist: track.albumArtist,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    year: track.year,
    genre: track.genre ?? null,
    label: track.label ?? null,
    copyright: track.copyright ?? null,
    isrc: track.isrc ?? null,
    lyrics: track.lyrics ?? null,
    artworkDataUrl: null,
  };
}

export async function saveTrackTags(
  db: LibraryDatabase,
  trackId: string,
  edits: EditableTrackTags,
  options: TagEditorOptions = {},
): Promise<SaveTrackTagsResult> {
  const track = db.getTrackById(trackId);
  if (!track) {
    throw new Error(`Track ${trackId} not found`);
  }

  const spawnFn = options.spawnFn ?? spawn;
  let updatedTags: DetailedTrackTags = {
    title: edits.title?.trim() ?? track.title,
    artist: edits.artist?.trim() ?? track.artist,
    album: edits.album?.trim() ?? track.album,
    albumArtist: edits.albumArtist?.trim() ?? track.albumArtist,
    trackNumber: edits.trackNumber !== undefined ? edits.trackNumber : track.trackNumber,
    discNumber: edits.discNumber !== undefined ? edits.discNumber : track.discNumber,
    year: edits.year !== undefined ? edits.year : track.year,
    genre: edits.genre !== undefined ? edits.genre : (track.genre ?? null),
    label: edits.label !== undefined ? edits.label : (track.label ?? null),
    copyright: edits.copyright !== undefined ? edits.copyright : (track.copyright ?? null),
    isrc: edits.isrc !== undefined ? edits.isrc : (track.isrc ?? null),
    lyrics: edits.lyrics !== undefined ? edits.lyrics : (track.lyrics ?? null),
    artworkDataUrl: edits.clearArtwork ? null : (edits.artworkDataUrl ?? null),
  };

  let nextSize = track.size ?? null;
  let nextModifiedAt = Date.now();
  let nextArtworkPath = track.artworkPath;
  let nextCustomCoverPath = track.customCoverPath ?? null;

  if (edits.clearArtwork) {
    nextArtworkPath = null;
    nextCustomCoverPath = null;
  } else if (edits.artworkDataUrl) {
    const parsed = parseDataUrl(edits.artworkDataUrl);
    if (parsed) {
      const saved = db.saveArtwork(parsed.bytes, parsed.mime);
      nextArtworkPath = saved;
      nextCustomCoverPath = saved;
    }
  }

  const immediateTrack: SourceTrack = {
    ...track,
    title: updatedTags.title || track.title,
    artist: updatedTags.artist || track.artist,
    album: updatedTags.album || track.album,
    albumArtist: updatedTags.albumArtist || updatedTags.artist || track.albumArtist,
    trackNumber: updatedTags.trackNumber ?? track.trackNumber,
    discNumber: updatedTags.discNumber ?? track.discNumber,
    year: updatedTags.year ?? track.year,
    genre: updatedTags.genre ?? track.genre ?? null,
    label: updatedTags.label ?? track.label ?? null,
    copyright: updatedTags.copyright ?? track.copyright ?? null,
    isrc: updatedTags.isrc ?? track.isrc ?? null,
    lyrics: updatedTags.lyrics ?? track.lyrics ?? null,
    artworkPath: nextArtworkPath,
    customCoverPath: nextCustomCoverPath,
    metadataLocked: true,
    tagSyncStatus: options.background ? 'pending' : null,
    size: nextSize,
    modifiedAt: nextModifiedAt,
  };

  if (options.background) {
    db.upsertTracks([immediateTrack]);
    void performFileTagWriteback(db, track, edits, spawnFn)
      .then(({ size, modifiedAt }) => {
        db.setTagSyncStatus(trackId, 'synced', size, modifiedAt);
        logInfo('TagWriter', `Background tag sync succeeded for ${track.sourcePath}`);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        db.setTagSyncStatus(trackId, 'failed');
        logWarn('TagWriter', `Background tag sync failed for ${track.sourcePath}: ${msg}`);
        logError('TagWriter', `Background tag sync failed for ${track.sourcePath}: ${msg}`);
      });
    return { track: immediateTrack, tags: updatedTags, storage: 'pending-sync', warning: null };
  }

  let storage: SaveTrackTagsResult['storage'] = 'file-and-library';
  let warning: string | null = null;

  try {
    const res = await performFileTagWriteback(db, track, edits, spawnFn);
    nextSize = res.size;
    nextModifiedAt = res.modifiedAt;
    logInfo('TagWriter', `Saved embedded tags to file and library for ${track.sourcePath}`);
  } catch (err) {
    storage = 'library-only';
    warning = err instanceof Error ? err.message : String(err);
    logWarn('TagWriter', `File tag write failed for ${track.sourcePath}, saved to library-only: ${warning}`);
    logError('TagWriter', `File tag write failed for ${track.sourcePath}: ${warning}`);
  }

  const updatedTrack: SourceTrack = {
    ...immediateTrack,
    tagSyncStatus: storage === 'file-and-library' ? 'synced' : 'failed',
    size: nextSize,
    modifiedAt: nextModifiedAt,
  };

  db.upsertTracks([updatedTrack]);
  return { track: updatedTrack, tags: updatedTags, storage, warning };
}

export async function saveAlbumTags(
  db: LibraryDatabase,
  req: SaveAlbumTagsRequest,
  options: TagEditorOptions = {},
): Promise<SaveAlbumTagsResult> {
  const detail = db.getAlbumDetail(req.albumId);
  let allTracks = detail?.tracks ?? [];
  if (allTracks.length === 0 && req.trackIds?.length) {
    allTracks = req.trackIds
      .map((id) => db.getTrackById(id))
      .filter((t): t is SourceTrack => Boolean(t));
  }
  if (allTracks.length === 0) {
    throw new Error(`No tracks found for album ${req.albumId}`);
  }

  const spawnFn = options.spawnFn ?? spawn;
  let savedArtworkUri: string | null = null;
  if (req.artworkDataUrl) {
    const parsed = parseDataUrl(req.artworkDataUrl);
    if (parsed) {
      savedArtworkUri = db.saveArtwork(parsed.bytes, parsed.mime);
    }
  }

  let skippedLockedCount = 0;
  const targetPairs: Array<{ track: SourceTrack; edits: EditableTrackTags; updated: SourceTrack }> = [];

  for (const t of allTracks) {
    if (t.metadataLocked && !req.overwriteLocked) {
      skippedLockedCount += 1;
      continue;
    }
    const nextAlbum = req.album.trim() || t.album;
    const nextAlbumArtist = req.albumArtist?.trim() || req.artist?.trim() || t.albumArtist;
    const keepTrackArtist =
      t.artist?.trim() && !/^(unknown artist|unknown|acds?)$/i.test(t.artist.trim())
        ? t.artist
        : req.artist?.trim() || nextAlbumArtist;
    const nextYear = req.year !== undefined ? req.year : t.year;
    const nextLabel = req.label !== undefined ? req.label : (t.label ?? null);

    const edits: EditableTrackTags = {
      album: nextAlbum,
      albumArtist: nextAlbumArtist,
      artist: keepTrackArtist,
      year: nextYear,
      label: nextLabel,
      ...(req.artworkDataUrl ? { artworkDataUrl: req.artworkDataUrl } : {}),
    };

    const updated: SourceTrack = {
      ...t,
      album: nextAlbum,
      albumArtist: nextAlbumArtist,
      artist: keepTrackArtist,
      year: nextYear,
      label: nextLabel,
      artworkPath: savedArtworkUri ?? t.artworkPath,
      customCoverPath: savedArtworkUri ?? t.customCoverPath ?? null,
      metadataLocked: true,
      tagSyncStatus: options.background === false ? null : 'pending',
      modifiedAt: Date.now(),
    };
    targetPairs.push({ track: t, edits, updated });
  }

  if (targetPairs.length > 0) {
    db.upsertTracks(targetPairs.map((p) => p.updated));
  }

  const runWritebacks = async () => {
    for (const { track, edits, updated } of targetPairs) {
      try {
        const res = await performFileTagWriteback(db, track, edits, spawnFn);
        db.setTagSyncStatus(track.id, 'synced', res.size, res.modifiedAt);
        updated.tagSyncStatus = 'synced';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        db.setTagSyncStatus(track.id, 'failed');
        updated.tagSyncStatus = 'failed';
        logWarn('TagWriter', `Album background tag sync failed for ${track.sourcePath}: ${msg}`);
      }
    }
  };

  if (options.background === false) {
    await runWritebacks();
  } else if (targetPairs.length > 0) {
    void runWritebacks();
  }

  return {
    updatedCount: targetPairs.length,
    skippedLockedCount,
    albumId: req.albumId,
    tracks: targetPairs.map((p) => p.updated),
  };
}
