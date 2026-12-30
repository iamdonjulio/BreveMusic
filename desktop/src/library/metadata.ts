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
  const trackMatch = /^(\d{1,3})\s*(?:[-._]|\s)\s*(.+)$/.exec(title);
  if (trackMatch) {
    const parsedNum = Number.parseInt(trackMatch[1]!, 10);
    if (Number.isFinite(parsedNum) && parsedNum > 0) trackNumber = parsedNum;
    title = trackMatch[2]!.trim();
  }

  let album = folderHint?.trim() || 'Unknown Album';
  const artist = 'Unknown Artist';
  let year: number | null = null;

  // Use only the immediate parent folder name as fallback album when tags are missing;
  // never treat generic container folders (e.g. "ACDs") as the artist.
  if (segments.length >= 1) {
    album = segments[segments.length - 1]!.trim() || album;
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
