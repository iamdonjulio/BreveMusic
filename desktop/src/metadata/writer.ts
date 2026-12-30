import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, rename, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import {
  isRcloneSourceId,
  type DetailedTrackTags,
  type EditableTrackTags,
  type SourceTrack,
} from '@bitchord/shared/sources';
import { ByteVector, File, Picture, PictureType, type IPicture } from 'node-taglib-sharp';
import type { LibraryDatabase } from '../library/db';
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
    genre: null,
    label: null,
    copyright: null,
    isrc: null,
    lyrics: null,
    artworkDataUrl: null,
  };
}

export async function saveTrackTags(
  db: LibraryDatabase,
  trackId: string,
  edits: EditableTrackTags,
  options: TagEditorOptions = {},
): Promise<{ track: SourceTrack; tags: DetailedTrackTags }> {
  const track = db.getTrackById(trackId);
  if (!track) {
    throw new Error(`Track ${trackId} not found`);
  }

  const spawnFn = options.spawnFn ?? spawn;
  let updatedTags: DetailedTrackTags;
  let nextSize = track.size ?? null;
  let nextModifiedAt = Date.now();
  let nextArtworkPath = track.artworkPath;

  if (edits.clearArtwork) {
    nextArtworkPath = null;
  } else if (edits.artworkDataUrl) {
    const parsed = parseDataUrl(edits.artworkDataUrl);
    if (parsed) {
      nextArtworkPath = db.saveArtwork(parsed.bytes, parsed.mime);
    }
  }

  if (track.source === 'local') {
    await writeTagsToFile(track.sourcePath, edits);
    const info = await stat(track.sourcePath).catch(() => null);
    nextSize = info?.size ?? nextSize;
    nextModifiedAt = info ? Math.round(info.mtimeMs) : nextModifiedAt;
    updatedTags = await readDetailedTagsFromFile(track.sourcePath);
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
      updatedTags = await readDetailedTagsFromFile(tempFile);
      await runRcloneCopyto(binary, effective.configPath, tempFile, remoteFile, spawnFn);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }

    // Keep any completed local download copy in sync as well.
    const localCopy = db.getCompletedDownloadPath(trackId);
    if (localCopy) {
      await writeTagsToFile(localCopy, edits).catch(() => {});
    }
  } else {
    throw new Error(`Tag editing is not supported for source ${track.source}`);
  }

  const updatedTrack: SourceTrack = {
    ...track,
    title: updatedTags.title || track.title,
    artist: updatedTags.artist || track.artist,
    album: updatedTags.album || track.album,
    albumArtist: updatedTags.albumArtist || updatedTags.artist || track.albumArtist,
    trackNumber: updatedTags.trackNumber ?? track.trackNumber,
    discNumber: updatedTags.discNumber ?? track.discNumber,
    year: updatedTags.year ?? track.year,
    artworkPath: nextArtworkPath,
    size: nextSize,
    modifiedAt: nextModifiedAt,
  };

  db.upsertTracks([updatedTrack]);
  return { track: updatedTrack, tags: updatedTags };
}
