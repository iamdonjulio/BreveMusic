import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, rename, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import {
  isRcloneSourceId,
  type DetailedTrackTags,
  type EditableTrackTags,
  type EnrichTrackEntry,
  type SaveAlbumTagsRequest,
  type SaveAlbumTagsResult,
  type SaveTrackTagsResult,
  type SourceTrack,
} from '@bitchord/shared/sources';
import { ByteVector, File, Picture, PictureType, TagTypes, type IPicture } from 'node-taglib-sharp';
import type { LibraryDatabase } from '../library/db';
import { logError, logInfo, logWarn } from '../logging/logger';
import { detectDefaultRclonePath, getRcloneSource, resolveEffectiveRcloneConfig } from '../rclone/config';

const SUPPORTED_TAG_WRITE_EXTS = new Set(['.flac', '.mp3', '.m4a', '.mp4', '.ogg', '.opus', '.wav', '.aif', '.aiff']);

type WritableField =
  | 'title'
  | 'artist'
  | 'album'
  | 'albumArtist'
  | 'trackNumber'
  | 'trackTotal'
  | 'discNumber'
  | 'discTotal'
  | 'year'
  | 'genre'
  | 'label'
  | 'copyright'
  | 'isrc'
  | 'lyrics'
  | 'composer'
  | 'comment'
  | 'upc'
  | 'releaseType'
  | 'explicit'
  | 'artwork';

const VORBIS_FIELDS = new Set<WritableField>([
  'title',
  'artist',
  'album',
  'albumArtist',
  'trackNumber',
  'trackTotal',
  'discNumber',
  'discTotal',
  'year',
  'genre',
  'label',
  'copyright',
  'isrc',
  'lyrics',
  'composer',
  'comment',
  'upc',
  'releaseType',
  'explicit',
  'artwork',
]);

const ID3_FIELDS = new Set<WritableField>([
  'title',
  'artist',
  'album',
  'albumArtist',
  'trackNumber',
  'trackTotal',
  'discNumber',
  'discTotal',
  'year',
  'genre',
  'label',
  'copyright',
  'isrc',
  'lyrics',
  'composer',
  'comment',
  'artwork',
]);

const MP4_FIELDS = new Set<WritableField>([
  'title',
  'artist',
  'album',
  'albumArtist',
  'trackNumber',
  'trackTotal',
  'discNumber',
  'discTotal',
  'year',
  'genre',
  'copyright',
  'lyrics',
  'composer',
  'comment',
  'artwork',
]);

const RIFF_FIELDS = new Set<WritableField>([
  'title',
  'artist',
  'album',
  'albumArtist',
  'trackNumber',
  'discNumber',
  'year',
  'genre',
  'copyright',
  'comment',
  'artwork',
]);

const CONTAINER_ALLOWLIST: Record<string, Set<WritableField>> = {
  '.flac': VORBIS_FIELDS,
  '.ogg': VORBIS_FIELDS,
  '.opus': VORBIS_FIELDS,
  '.mp3': ID3_FIELDS,
  '.m4a': MP4_FIELDS,
  '.mp4': MP4_FIELDS,
  '.wav': RIFF_FIELDS,
  '.aif': RIFF_FIELDS,
  '.aiff': RIFF_FIELDS,
};

function supportsField(ext: string, field: WritableField): boolean {
  const allowlist = CONTAINER_ALLOWLIST[ext];
  return allowlist ? allowlist.has(field) : false;
}

let writebackNotifier: (() => void) | null = null;
export function registerWritebackNotifier(fn: (() => void) | null): void {
  writebackNotifier = fn;
}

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
    let upc: string | null = null;
    let releaseType: string | null = null;
    let explicit: boolean | null = null;
    try {
      const xiph = file.getTag(TagTypes.Xiph, false) as
        | { getField?: (k: string) => string[] }
        | undefined;
      if (xiph?.getField) {
        upc = xiph.getField('UPC')?.[0]?.trim() || xiph.getField('BARCODE')?.[0]?.trim() || null;
        releaseType = xiph.getField('RELEASETYPE')?.[0]?.trim() || null;
        const exp = xiph.getField('EXPLICIT')?.[0]?.trim();
        if (exp === '1' || exp?.toLowerCase() === 'true') explicit = true;
        else if (exp === '0' || exp?.toLowerCase() === 'false') explicit = false;
      }
    } catch {
      // Ignore if not Xiph
    }
    return {
      title: t.title?.trim() || '',
      artist: t.performers?.filter(Boolean).join(', ') || '',
      album: t.album?.trim() || '',
      albumArtist: t.albumArtists?.filter(Boolean).join(', ') || '',
      trackNumber: t.track > 0 ? t.track : null,
      trackTotal: t.trackCount > 0 ? t.trackCount : null,
      discNumber: t.disc > 0 ? t.disc : null,
      discTotal: t.discCount > 0 ? t.discCount : null,
      year: t.year > 0 ? t.year : null,
      genre: t.genres?.filter(Boolean).join(', ') || null,
      label: t.publisher?.trim() || null,
      copyright: t.copyright?.trim() || null,
      isrc: t.isrc?.trim() || null,
      lyrics: t.lyrics?.trim() || null,
      composer: t.composers?.filter(Boolean).join(', ') || null,
      comment: t.comment?.trim() || null,
      upc,
      releaseType,
      explicit,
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

      if (edits.title !== undefined && supportsField(ext, 'title')) t.title = edits.title.trim();
      if (edits.artist !== undefined && supportsField(ext, 'artist')) {
        const list = edits.artist
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean);
        t.performers = list.length ? list : [];
      }
      if (edits.album !== undefined && supportsField(ext, 'album')) t.album = edits.album.trim();
      if (edits.albumArtist !== undefined && supportsField(ext, 'albumArtist')) {
        const list = edits.albumArtist
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean);
        t.albumArtists = list.length ? list : [];
      }
      if (edits.trackNumber !== undefined && supportsField(ext, 'trackNumber')) {
        t.track = edits.trackNumber && edits.trackNumber > 0 ? edits.trackNumber : 0;
      }
      if (edits.trackTotal !== undefined && supportsField(ext, 'trackTotal')) {
        t.trackCount = edits.trackTotal && edits.trackTotal > 0 ? edits.trackTotal : 0;
      }
      if (edits.discNumber !== undefined && supportsField(ext, 'discNumber')) {
        t.disc = edits.discNumber && edits.discNumber > 0 ? edits.discNumber : 0;
      }
      if (edits.discTotal !== undefined && supportsField(ext, 'discTotal')) {
        t.discCount = edits.discTotal && edits.discTotal > 0 ? edits.discTotal : 0;
      }
      if (edits.year !== undefined && supportsField(ext, 'year')) {
        t.year = edits.year && edits.year > 0 ? edits.year : 0;
      }
      if (edits.genre !== undefined && supportsField(ext, 'genre')) {
        const genres = (edits.genre ?? '')
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean);
        t.genres = genres;
      }
      if (edits.label !== undefined && supportsField(ext, 'label')) t.publisher = edits.label?.trim() || '';
      if (edits.copyright !== undefined && supportsField(ext, 'copyright')) t.copyright = edits.copyright?.trim() || '';
      if (edits.isrc !== undefined && supportsField(ext, 'isrc')) t.isrc = edits.isrc?.trim() || '';
      if (edits.lyrics !== undefined && supportsField(ext, 'lyrics')) t.lyrics = edits.lyrics ?? '';
      if (edits.composer !== undefined && supportsField(ext, 'composer')) {
        const list = (edits.composer ?? '')
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean);
        t.composers = list.length ? list : [];
      }
      if (edits.comment !== undefined && supportsField(ext, 'comment')) {
        t.comment = edits.comment?.trim() || '';
      }

      if (ext === '.flac' || ext === '.ogg' || ext === '.opus') {
        try {
          const xiph = file.getTag(TagTypes.Xiph, false) as
            | { setFieldAsStrings?: (k: string, ...vals: string[]) => void; removeField?: (k: string) => void }
            | undefined;
          if (xiph?.setFieldAsStrings) {
            if (edits.upc !== undefined && supportsField(ext, 'upc')) {
              const val = edits.upc?.trim();
              if (val) xiph.setFieldAsStrings('UPC', val);
              else xiph.removeField?.('UPC');
            }
            if (edits.releaseType !== undefined && supportsField(ext, 'releaseType')) {
              const val = edits.releaseType?.trim();
              if (val) xiph.setFieldAsStrings('RELEASETYPE', val);
              else xiph.removeField?.('RELEASETYPE');
            }
            if (edits.explicit !== undefined && supportsField(ext, 'explicit')) {
              if (edits.explicit === null) xiph.removeField?.('EXPLICIT');
              else xiph.setFieldAsStrings('EXPLICIT', edits.explicit ? '1' : '0');
            }
          }
        } catch {
          // Skip custom Xiph fields if container rejects them
        }
      }

      if (supportsField(ext, 'artwork')) {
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

export async function runRcloneCopyto(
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
    trackTotal: track.trackTotal ?? null,
    discNumber: track.discNumber,
    discTotal: track.discTotal ?? null,
    year: track.year,
    genre: track.genre ?? null,
    label: track.label ?? null,
    copyright: track.copyright ?? null,
    isrc: track.isrc ?? null,
    lyrics: track.lyrics ?? null,
    composer: track.composer ?? null,
    comment: track.comment ?? null,
    upc: track.upc ?? null,
    releaseType: track.releaseType ?? null,
    explicit: track.explicit ?? null,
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
  const updatedTags: DetailedTrackTags = {
    title: edits.title?.trim() ?? track.title,
    artist: edits.artist?.trim() ?? track.artist,
    album: edits.album?.trim() ?? track.album,
    albumArtist: edits.albumArtist?.trim() ?? track.albumArtist,
    trackNumber: edits.trackNumber !== undefined ? edits.trackNumber : track.trackNumber,
    trackTotal: edits.trackTotal !== undefined ? edits.trackTotal : (track.trackTotal ?? null),
    discNumber: edits.discNumber !== undefined ? edits.discNumber : track.discNumber,
    discTotal: edits.discTotal !== undefined ? edits.discTotal : (track.discTotal ?? null),
    year: edits.year !== undefined ? edits.year : track.year,
    genre: edits.genre !== undefined ? edits.genre : (track.genre ?? null),
    label: edits.label !== undefined ? edits.label : (track.label ?? null),
    copyright: edits.copyright !== undefined ? edits.copyright : (track.copyright ?? null),
    isrc: edits.isrc !== undefined ? edits.isrc : (track.isrc ?? null),
    lyrics: edits.lyrics !== undefined ? edits.lyrics : (track.lyrics ?? null),
    composer: edits.composer !== undefined ? edits.composer : (track.composer ?? null),
    comment: edits.comment !== undefined ? edits.comment : (track.comment ?? null),
    upc: edits.upc !== undefined ? edits.upc : (track.upc ?? null),
    releaseType: edits.releaseType !== undefined ? edits.releaseType : (track.releaseType ?? null),
    explicit: edits.explicit !== undefined ? edits.explicit : (track.explicit ?? null),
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
    trackTotal: updatedTags.trackTotal ?? track.trackTotal ?? null,
    discNumber: updatedTags.discNumber ?? track.discNumber,
    discTotal: updatedTags.discTotal ?? track.discTotal ?? null,
    year: updatedTags.year ?? track.year,
    genre: updatedTags.genre ?? track.genre ?? null,
    label: updatedTags.label ?? track.label ?? null,
    copyright: updatedTags.copyright ?? track.copyright ?? null,
    isrc: updatedTags.isrc ?? track.isrc ?? null,
    lyrics: updatedTags.lyrics ?? track.lyrics ?? null,
    composer: updatedTags.composer ?? track.composer ?? null,
    comment: updatedTags.comment ?? track.comment ?? null,
    upc: updatedTags.upc ?? track.upc ?? null,
    releaseType: updatedTags.releaseType ?? track.releaseType ?? null,
    explicit: updatedTags.explicit ?? track.explicit ?? null,
    artworkPath: nextArtworkPath,
    customCoverPath: nextCustomCoverPath,
    metadataLocked: true,
    tagSyncStatus: options.background ? 'pending' : null,
    size: nextSize,
    modifiedAt: nextModifiedAt,
  };

  if (options.background) {
    if (isRcloneSourceId(track.source)) {
      db.enqueueWritebackBatch([{ track: immediateTrack, remotePath: track.sourcePath, edits }]);
      writebackNotifier?.();
    } else {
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
    }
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

function normTrackTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function matchTrackEntry(
  t: SourceTrack,
  index: number,
  entries: EnrichTrackEntry[],
): EnrichTrackEntry | undefined {
  if (!entries.length) return undefined;
  if (t.trackNumber != null) {
    const discMatch = entries.find(
      (e) =>
        e.trackNumber === t.trackNumber &&
        (t.discNumber == null || e.discNumber == null || e.discNumber === t.discNumber),
    );
    if (discMatch) return discMatch;
  }
  const tNorm = normTrackTitle(t.title);
  if (tNorm) {
    const titleMatch = entries.find((e) => {
      const eNorm = normTrackTitle(e.title);
      return eNorm && (eNorm === tNorm || eNorm.includes(tNorm) || tNorm.includes(eNorm));
    });
    if (titleMatch) return titleMatch;
  }
  return entries[index];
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

  const albumInfoFallback = req.fields?.albumInfo ?? true;
  const fields = {
    coverArt: req.fields?.coverArt ?? true,
    album: req.fields?.album ?? albumInfoFallback,
    albumArtist: req.fields?.albumArtist ?? albumInfoFallback,
    year: req.fields?.year ?? albumInfoFallback,
    genre: req.fields?.genre ?? albumInfoFallback,
    label: req.fields?.label ?? albumInfoFallback,
    copyright: req.fields?.copyright ?? albumInfoFallback,
    upc: req.fields?.upc ?? albumInfoFallback,
    releaseType: req.fields?.releaseType ?? albumInfoFallback,
    trackTotal: req.fields?.trackTotal ?? albumInfoFallback,
    discTotal: req.fields?.discTotal ?? albumInfoFallback,
    trackTitles: req.fields?.trackTitles ?? true,
    trackArtists: req.fields?.trackArtists ?? true,
    trackNumbers: req.fields?.trackNumbers ?? true,
    discNumber: req.fields?.discNumber ?? (req.fields?.trackNumbers ?? true),
    isrc: req.fields?.isrc ?? true,
    lyrics: req.fields?.lyrics ?? false,
    composer: req.fields?.composer ?? false,
    comment: req.fields?.comment ?? false,
    explicit: req.fields?.explicit ?? false,
  };

  const spawnFn = options.spawnFn ?? spawn;
  let savedArtworkUri: string | null = null;
  if (fields.coverArt && req.artworkDataUrl) {
    const parsed = parseDataUrl(req.artworkDataUrl);
    if (parsed) {
      savedArtworkUri = db.saveArtwork(parsed.bytes, parsed.mime);
    }
  }

  const entries = req.tracks ?? [];
  let skippedLockedCount = 0;
  const targetPairs: Array<{ track: SourceTrack; edits: EditableTrackTags; updated: SourceTrack }> = [];

  for (let i = 0; i < allTracks.length; i++) {
    const t = allTracks[i]!;
    if (t.metadataLocked && !req.overwriteLocked) {
      skippedLockedCount += 1;
      continue;
    }

    const matched = matchTrackEntry(t, i, entries);

    // Release-level fields (broadcast across album)
    const nextAlbum = fields.album ? req.album.trim() || t.album : t.album;
    const nextAlbumArtist = fields.albumArtist
      ? req.albumArtist?.trim() || req.artist?.trim() || t.albumArtist
      : t.albumArtist;
    const nextYear = fields.year && req.year !== undefined ? req.year : t.year;
    const nextGenre = fields.genre && req.genre !== undefined ? req.genre : (t.genre ?? null);
    const nextLabel = fields.label && req.label !== undefined ? req.label : (t.label ?? null);
    const nextCopyright = fields.copyright && req.copyright !== undefined ? req.copyright : (t.copyright ?? null);
    const nextUpc = fields.upc && req.upc !== undefined ? req.upc : (t.upc ?? null);
    const nextReleaseType = fields.releaseType && req.releaseType !== undefined ? req.releaseType : (t.releaseType ?? null);
    const nextTrackTotal = fields.trackTotal && req.trackTotal !== undefined ? req.trackTotal : (t.trackTotal ?? null);
    const nextDiscTotal = fields.discTotal && req.discTotal !== undefined ? req.discTotal : (t.discTotal ?? null);

    // Recording-level fields (unique per track, never broadcast from album)
    const nextTitle = fields.trackTitles && matched?.title?.trim() ? matched.title.trim() : t.title;
    const nextArtist = fields.trackArtists && matched?.artist?.trim() ? matched.artist.trim() : t.artist;
    const nextTrackNumber =
      fields.trackNumbers && matched?.trackNumber != null ? matched.trackNumber : t.trackNumber;
    const nextDiscNumber =
      fields.discNumber && matched?.discNumber != null ? matched.discNumber : t.discNumber;
    const nextIsrc = fields.isrc && matched?.isrc?.trim() ? matched.isrc.trim() : (t.isrc ?? null);
    const nextComposer = fields.composer && matched?.composer?.trim() ? matched.composer.trim() : (t.composer ?? null);
    const nextExplicit = fields.explicit && matched?.explicit !== undefined ? matched.explicit : (t.explicit ?? null);
    const nextLyrics = fields.lyrics && matched?.lyrics !== undefined ? matched.lyrics : (t.lyrics ?? null);
    const nextComment = fields.comment && matched?.comment !== undefined ? matched.comment : (t.comment ?? null);

    const edits: EditableTrackTags = {};
    if (fields.album) edits.album = nextAlbum;
    if (fields.albumArtist) edits.albumArtist = nextAlbumArtist;
    if (fields.year && req.year !== undefined) edits.year = nextYear;
    if (fields.genre && req.genre !== undefined) edits.genre = nextGenre;
    if (fields.label && req.label !== undefined) edits.label = nextLabel;
    if (fields.copyright && req.copyright !== undefined) edits.copyright = nextCopyright;
    if (fields.upc && req.upc !== undefined) edits.upc = nextUpc;
    if (fields.releaseType && req.releaseType !== undefined) edits.releaseType = nextReleaseType;
    if (fields.trackTotal && req.trackTotal !== undefined) edits.trackTotal = nextTrackTotal;
    if (fields.discTotal && req.discTotal !== undefined) edits.discTotal = nextDiscTotal;

    if (fields.trackTitles && matched?.title?.trim()) edits.title = nextTitle;
    if (fields.trackArtists && matched?.artist?.trim()) edits.artist = nextArtist;
    if (fields.trackNumbers && matched?.trackNumber != null) edits.trackNumber = nextTrackNumber;
    if (fields.discNumber && matched?.discNumber != null) edits.discNumber = nextDiscNumber;
    if (fields.isrc && matched?.isrc?.trim()) edits.isrc = nextIsrc;
    if (fields.composer && matched?.composer?.trim()) edits.composer = nextComposer;
    if (fields.explicit && matched?.explicit !== undefined) edits.explicit = nextExplicit;
    if (fields.lyrics && matched?.lyrics !== undefined) edits.lyrics = nextLyrics;
    if (fields.comment && matched?.comment !== undefined) edits.comment = nextComment;
    if (fields.coverArt && req.artworkDataUrl) edits.artworkDataUrl = req.artworkDataUrl;

    const updated: SourceTrack = {
      ...t,
      title: nextTitle,
      artist: nextArtist,
      album: nextAlbum,
      albumArtist: nextAlbumArtist,
      trackNumber: nextTrackNumber,
      trackTotal: nextTrackTotal,
      discNumber: nextDiscNumber,
      discTotal: nextDiscTotal,
      year: nextYear,
      genre: nextGenre,
      label: nextLabel,
      copyright: nextCopyright,
      isrc: nextIsrc,
      upc: nextUpc,
      releaseType: nextReleaseType,
      composer: nextComposer,
      explicit: nextExplicit,
      lyrics: nextLyrics,
      comment: nextComment,
      artworkPath: savedArtworkUri ?? t.artworkPath,
      customCoverPath: savedArtworkUri ?? t.customCoverPath ?? null,
      metadataLocked: true,
      tagSyncStatus: options.background === false ? null : 'pending',
      modifiedAt: Date.now(),
    };
    targetPairs.push({ track: t, edits, updated });
  }

  const rclonePairs = targetPairs.filter((p) => isRcloneSourceId(p.track.source));
  const localPairs = targetPairs.filter((p) => !isRcloneSourceId(p.track.source));

  if (options.background !== false) {
    if (rclonePairs.length > 0) {
      db.enqueueWritebackBatch(
        rclonePairs.map((p) => ({ track: p.updated, remotePath: p.track.sourcePath, edits: p.edits })),
      );
      writebackNotifier?.();
    }
    if (localPairs.length > 0) {
      db.upsertTracks(localPairs.map((p) => p.updated));
      void (async () => {
        for (const { track, edits, updated } of localPairs) {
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
      })();
    }
  } else {
    if (targetPairs.length > 0) {
      db.upsertTracks(targetPairs.map((p) => p.updated));
    }
    for (const { track, edits, updated } of targetPairs) {
      try {
        const res = await performFileTagWriteback(db, track, edits, spawnFn);
        db.setTagSyncStatus(track.id, 'synced', res.size, res.modifiedAt);
        updated.tagSyncStatus = 'synced';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        db.setTagSyncStatus(track.id, 'failed');
        updated.tagSyncStatus = 'failed';
        logWarn('TagWriter', `Album tag sync failed for ${track.sourcePath}: ${msg}`);
      }
    }
  }

  return {
    updatedCount: targetPairs.length,
    skippedLockedCount,
    albumId: req.albumId,
    tracks: targetPairs.map((p) => p.updated),
  };
}
