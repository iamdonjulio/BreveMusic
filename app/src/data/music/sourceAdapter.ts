import type { SourceAlbum, SourceArtist, SourceTrack } from '@bitchord/shared/sources';
import type { MusicItem, Track } from './types';

function formatQualityLabel(track: SourceTrack): string | null {
  const parts: string[] = [];
  if (track.format) parts.push(track.format);
  if (track.bitDepth && track.sampleRate) {
    const khz = +(track.sampleRate / 1000).toFixed(1);
    parts.push(`${track.bitDepth}-bit / ${khz} kHz`);
  } else if (track.bitrate) {
    parts.push(`${track.bitrate} kbps`);
  }
  return parts.length ? parts.join(' · ') : null;
}

export function sourceTrackToUiTrack(t: SourceTrack): Track {
  return {
    videoId: t.id,
    title: t.title,
    artists: [{ name: t.artist || 'Unknown Artist', id: null }],
    album: t.album ? { name: t.album, id: null } : null,
    durationSec: t.duration || null,
    explicit: false,
    thumbnail: t.artworkPath,
    index: t.trackNumber,
    plays: formatQualityLabel(t),
  };
}

export function sourceTrackToMusicItem(t: SourceTrack): MusicItem {
  return {
    kind: 'song',
    id: t.id,
    title: t.title,
    subtitle: [t.artist, t.album].filter(Boolean).join(' • '),
    artists: [{ name: t.artist || 'Unknown Artist', id: null }],
    album: t.album ? { name: t.album, id: null } : null,
    thumbnail: t.artworkPath,
    wide: false,
    durationSec: t.duration || null,
    explicit: false,
  };
}

export function sourceAlbumToMusicItem(a: SourceAlbum): MusicItem {
  return {
    kind: 'album',
    id: a.id,
    title: a.title,
    subtitle: [a.artist, a.year ? String(a.year) : null].filter(Boolean).join(' • '),
    artists: [{ name: a.artist || 'Unknown Artist', id: null }],
    album: { name: a.title, id: a.id },
    thumbnail: a.artworkPath,
    wide: false,
    durationSec: a.duration || null,
    explicit: false,
  };
}

export function sourceArtistToMusicItem(a: SourceArtist): MusicItem {
  return {
    kind: 'artist',
    id: a.id,
    title: a.name,
    subtitle: `${a.albumCount} ${a.albumCount === 1 ? 'album' : 'albums'} · ${a.trackCount} ${a.trackCount === 1 ? 'song' : 'songs'}`,
    artists: [{ name: a.name, id: a.id }],
    album: null,
    thumbnail: a.artworkPath,
    wide: false,
    durationSec: null,
    explicit: false,
  };
}

export function uiTrackToSourceTrack(track: Track): SourceTrack {
  return {
    id: track.videoId,
    title: track.title,
    artist: track.artists.map((a) => a.name).join(', ') || 'Unknown Artist',
    album: track.album?.name ?? '',
    albumArtist: track.artists[0]?.name ?? 'Unknown Artist',
    trackNumber: track.index,
    discNumber: null,
    year: null,
    duration: track.durationSec ?? 0,
    format: 'FLAC',
    bitrate: null,
    sampleRate: null,
    bitDepth: null,
    artworkPath: track.thumbnail,
    streamUrl: '',
    source: 'rclone',
    sourcePath: '',
    modifiedAt: 0,
  };
}
