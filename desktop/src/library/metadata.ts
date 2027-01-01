import { extname } from 'node:path';

export const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  '.flac',
  '.wav',
  '.aif',
  '.aiff',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
]);

export interface FallbackTags {
  title: string;
  artist: string;
  album: string;
  trackNumber: number | null;
  year: number | null;
}

export function mimeForAudioExt(ext: string): string | undefined {
  switch (ext.toLowerCase()) {
    case '.flac':
      return 'audio/flac';
    case '.wav':
      return 'audio/wav';
    case '.aif':
    case '.aiff':
      return 'audio/aiff';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
    case '.aac':
      return 'audio/mp4';
    case '.ogg':
      return 'audio/ogg';
    case '.opus':
      return 'audio/opus';
    default:
      return undefined;
  }
}

export function formatNameForExt(ext: string, container?: string, codec?: string): string {
  const c = (codec || container || '').toUpperCase();
  if (c.includes('FLAC')) return 'FLAC';
  if (c.includes('ALAC')) return 'ALAC';
  if (c.includes('OPUS') || ext.toLowerCase() === '.opus') return 'OPUS';
  if (c.includes('PCM') || ext.toLowerCase() === '.wav') return 'WAV';
  if (c.includes('AIFF') || ext.toLowerCase() === '.aif' || ext.toLowerCase() === '.aiff') return 'AIFF';
  if (c.includes('MP3') || c.includes('MPEG') || ext.toLowerCase() === '.mp3') return 'MP3';
  if (c.includes('AAC') || ext.toLowerCase() === '.m4a' || ext.toLowerCase() === '.aac') return 'AAC';
  if (c.includes('VORBIS') || ext.toLowerCase() === '.ogg') return 'OGG';
  return ext.replace(/^\./, '').toUpperCase() || 'AUDIO';
}

/**
 * Fallback tag extractor for untagged audio files or folder-organized libraries.
 * Handles layouts like `Artist/Album (2001)/01 - Title.flac`, `Album/01 Title.wav`,
 * or root folders (`folderHint` used as album when no parent folder exists).
 */
export function fallbackMetadataFromPath(relativePath: string, folderHint?: string): FallbackTags {
  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  const rawFile = segments.pop() ?? normalized;
  const ext = extname(rawFile);
  const base = ext ? rawFile.slice(0, -ext.length) : rawFile;

  let trackNumber: number | null = null;
  let title = base.trim();
  // Handle "Album - 02 - Song Title", "Disc 1 - 02 - Song Title", or "02 - Song Title"
  const prefixedTrackMatch = /^(.+?)\s+-\s+(\d{1,3})\s*(?:[-._]|\s)\s*(.+)$/.exec(title);
  if (prefixedTrackMatch) {
    const parsedNum = Number.parseInt(prefixedTrackMatch[2]!, 10);
    if (Number.isFinite(parsedNum) && parsedNum > 0) trackNumber = parsedNum;
    title = prefixedTrackMatch[3]!.trim();
  } else {
    const trackMatch = /^(\d{1,3})\s*(?:[-._]|\s)\s*(.+)$/.exec(title);
    if (trackMatch) {
      const parsedNum = Number.parseInt(trackMatch[1]!, 10);
      if (Number.isFinite(parsedNum) && parsedNum > 0) trackNumber = parsedNum;
      title = trackMatch[2]!.trim();
    }
  }

  let album = folderHint?.trim() || 'Unknown Album';
  const artist = 'Unknown Artist';
  let year: number | null = null;

  const isGenericContainerFolder = (name: string): boolean =>
    /^(?:wav|flac|mp3|aac|alac|aif|aiff|ogg|opus|cd|cd\s*\d+|disc\s*\d+|disk\s*\d+|dvd|bd|bluray|blu-ray|audio|music|tracks)$/i.test(
      name.trim(),
    );

  // Skip trailing generic format/disc subfolders (e.g. "WAV", "FLAC", "Disc 1", "CD 2")
  // and step up to the parent release folder when one exists.
  while (segments.length > 1 && isGenericContainerFolder(segments[segments.length - 1]!)) {
    segments.pop();
  }
  if (segments.length >= 1) {
    const candidate = segments[segments.length - 1]!.trim();
    if (candidate && !isGenericContainerFolder(candidate)) {
      album = candidate;
    }
  }

  const yearMatch = /\((\d{4})\)\s*$/.exec(album);
  if (yearMatch) {
    const y = Number.parseInt(yearMatch[1]!, 10);
    if (y >= 1900 && y <= 2100) {
      year = y;
      album = album.slice(0, yearMatch.index).trim() || album;
    }
  }

  return {
    title: title || base || 'Untitled',
    artist,
    album,
    trackNumber,
    year,
  };
}

/**
 * Validates a duration returned by `music-metadata`: accepts only finite numbers
 * strictly between 1s and 2h (7200s). Returns `null` otherwise.
 */
export function validateMusicMetadataDuration(duration?: number | null): number | null {
  if (typeof duration !== 'number' || !Number.isFinite(duration)) return null;
  if (duration <= 1 || duration >= 7200) return null;
  return duration;
}

/**
 * Resolves accurate track duration in seconds from `music-metadata`, guarding
 * against invalid/inflated values and returning `null` when unverified.
 */
export function resolveTrackDurationSeconds(
  format: {
    duration?: number;
    sampleRate?: number;
    bitsPerSample?: number;
    numberOfChannels?: number;
    numberOfSamples?: number;
    bitrate?: number;
  } | undefined,
  resolvedFormat: string,
  totalBytes?: number,
  parsedBytes?: number,
): number | null {
  let duration = format?.duration && Number.isFinite(format.duration) ? format.duration : 0;
  let hasExactDuration = false;

  if (
    (resolvedFormat === 'WAV' || resolvedFormat === 'AIFF') &&
    totalBytes &&
    totalBytes > 44 &&
    format?.sampleRate &&
    format?.bitsPerSample &&
    format?.numberOfChannels
  ) {
    const bytesPerSec = format.sampleRate * format.numberOfChannels * (format.bitsPerSample / 8);
    if (bytesPerSec > 0) {
      const pcmDuration = (totalBytes - 44) / bytesPerSec;
      if (pcmDuration > 0) {
        if (duration <= 0 || Math.abs(pcmDuration - duration) > 2) {
          duration = pcmDuration;
        }
        hasExactDuration = true;
      }
    }
  }

  if (
    format?.numberOfSamples &&
    format.numberOfSamples > 0 &&
    format?.sampleRate &&
    format.sampleRate > 0
  ) {
    const sampleDuration = format.numberOfSamples / format.sampleRate;
    if (sampleDuration > 0) {
      duration = sampleDuration;
      hasExactDuration = true;
    }
  }

  if (
    !hasExactDuration &&
    totalBytes &&
    parsedBytes &&
    totalBytes > parsedBytes * 2 &&
    duration > 0 &&
    format?.bitrate &&
    Number.isFinite(format.bitrate) &&
    format.bitrate >= 32_000
  ) {
    const estDuration = (totalBytes * 8) / format.bitrate;
    if (estDuration > duration * 1.5 && estDuration < 7200) {
      duration = estDuration;
    }
  }

  return validateMusicMetadataDuration(duration);
}
