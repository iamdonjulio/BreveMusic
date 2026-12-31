import { desktop } from '@/desktop';
import type { Candidate } from '@/playback/queue/builder';
import type { LibrarySection } from './library';
import {
  sourceAlbumToMusicItem,
  sourceArtistToMusicItem,
  sourceTrackToMusicItem,
  sourceTrackToUiTrack,
} from './sourceAdapter';
import type {
  AlbumPage,
  ArtistPage,
  BrowseLink,
  BrowsePage,
  CategoryGroup,
  MusicItem,
  PlaylistPage,
  SearchResults,
  Shelf,
  Suggestions,
  Track,
} from './types';

export interface Paged<T> {
  data: T;
  next: (() => Promise<Paged<T>>) | null;
}

export async function fetchHome(): Promise<Paged<Shelf[]>> {
  const lib = desktop?.library;
  if (!lib) return { data: [], next: null };

  const [albums, tracks] = await Promise.all([lib.albums().catch(() => []), lib.tracks(50, 0).catch(() => [])]);
  const shelves: Shelf[] = [];
  if (albums.length > 0) {
    shelves.push({
      title: 'Albums',
      strapline: null,
      layout: 'square',
      items: albums.slice(0, 20).map(sourceAlbumToMusicItem),
      seeAll: null,
    });
  }
  if (tracks.length > 0) {
    shelves.push({
      title: 'Library Songs',
      strapline: null,
      layout: 'tracks',
      items: tracks.slice(0, 20).map(sourceTrackToMusicItem),
      seeAll: null,
    });
  }
  return { data: shelves, next: null };
}

export async function fetchExplore(): Promise<Shelf[]> {
  return [];
}

export async function fetchCategories(): Promise<CategoryGroup[]> {
  return [];
}

export async function fetchSearch(query: string): Promise<SearchResults> {
  const lib = desktop?.library;
  if (!lib || !query.trim()) return { top: [], songs: [], artists: [], albums: [], playlists: [], videos: [] };

  const res = await lib.search(query).catch(() => ({ tracks: [], albums: [], artists: [] }));
  const songs = res.tracks.map(sourceTrackToMusicItem);
  const albums = res.albums.map(sourceAlbumToMusicItem);
  const artists = res.artists.map(sourceArtistToMusicItem);
  const top: MusicItem[] = [...albums.slice(0, 1), ...artists.slice(0, 1), ...songs.slice(0, 2)];

  return {
    top,
    songs,
    artists,
    albums,
    playlists: [],
    videos: [],
  };
}

export async function searchSongs(query: string): Promise<Track[]> {
  const lib = desktop?.library;
  if (!lib || !query.trim()) return [];
  const res = await lib.search(query).catch(() => ({ tracks: [], albums: [], artists: [] }));
  return res.tracks.map(sourceTrackToUiTrack);
}

export async function searchVideos(_query: string): Promise<Track[]> {
  return [];
}

export async function fetchWatchNext(_videoId: string, _signedIn: boolean): Promise<unknown> {
  return null;
}

export async function fetchSuggestions(input: string): Promise<Suggestions> {
  const lib = desktop?.library;
  if (!lib || !input.trim()) return { queries: [], items: [] };
  const res = await lib.search(input).catch(() => ({ tracks: [], albums: [], artists: [] }));
  return {
    queries: [],
    items: [
      ...res.artists.slice(0, 2).map(sourceArtistToMusicItem),
      ...res.albums.slice(0, 2).map(sourceAlbumToMusicItem),
      ...res.tracks.slice(0, 4).map(sourceTrackToMusicItem),
    ],
  };
}

export async function fetchAlbum(id: string): Promise<AlbumPage> {
  const lib = desktop?.library;
  const detail = lib ? await lib.album(id).catch(() => null) : null;
  if (!detail) {
    return {
      id,
      title: 'Album',
      subtitle: '',
      meta: '',
      description: null,
      thumbnail: null,
      artists: [],
      explicit: false,
      library: null,
      tracks: [],
      playlistId: null,
      more: [],
    };
  }
  const { album, tracks } = detail;
  const artistId = album.artist ? await findArtistPageId(album.artist).catch(() => null) : null;
  const minutes = Math.round(album.duration / 60);
  return {
    id: album.id,
    title: album.title,
    subtitle: ['Album', album.year ? String(album.year) : null].filter(Boolean).join(' • '),
    meta: `${album.trackCount} ${album.trackCount === 1 ? 'song' : 'songs'}${minutes > 0 ? ` • ${minutes} min` : ''}`,
    description: null,
    thumbnail: album.artworkPath,
    artists: [{ name: album.artist, id: artistId }],
    explicit: false,
    library: null,
    tracks: tracks.map(sourceTrackToUiTrack),
    playlistId: null,
    more: [],
  };
}

export async function fetchArtist(id: string): Promise<ArtistPage> {
  const lib = desktop?.library;
  const detail = lib ? await lib.artist(id).catch(() => null) : null;
  if (!detail) {
    return {
      id,
      name: 'Artist',
      description: null,
      heroImage: null,
      audience: null,
      topSongs: [],
      topSongsSeeAll: null,
      shelves: [],
    };
  }
  const { artist, albums, tracks } = detail;
  const shelves: Shelf[] = [];
  if (albums.length > 0) {
    shelves.push({
      title: 'Albums',
      strapline: null,
      layout: 'square',
      items: albums.map(sourceAlbumToMusicItem),
      seeAll: null,
    });
  }
  return {
    id: artist.id,
    name: artist.name,
    description: null,
    heroImage: artist.artworkPath,
    audience: `${artist.trackCount} ${artist.trackCount === 1 ? 'song' : 'songs'} in library`,
    topSongs: tracks.slice(0, 20).map(sourceTrackToUiTrack),
    topSongsSeeAll: null,
    shelves,
  };
}

export async function fetchPlaylist(id: string): Promise<{ page: PlaylistPage; more: Paged<Track[]>['next'] }> {
  const detail = await desktop?.playlists?.get(id).catch(() => null);
  if (detail) {
    const p = detail.playlist;
    return {
      page: {
        id: p.id,
        title: p.title,
        subtitle: `${p.trackCount} ${p.trackCount === 1 ? 'song' : 'songs'}`,
        meta: p.duration > 0 ? `${Math.max(1, Math.round(p.duration / 60))} min` : '',
        description: p.description,
        thumbnail: p.artworkPath,
        artists: [],
        explicit: false,
        library: null,
        tracks: detail.tracks.map((t) => ({
          ...sourceTrackToUiTrack(t),
          removal: { playlistId: p.id, setVideoId: t.id },
        })),
      },
      more: null,
    };
  }
  return {
    page: {
      id,
      title: 'Playlist',
      subtitle: '',
      meta: '',
      description: null,
      thumbnail: null,
      artists: [],
      explicit: false,
      library: null,
      tracks: [],
    },
    more: null,
  };
}

export async function fetchBrowse(_link: BrowseLink): Promise<BrowsePage> {
  return { title: '', shelves: [], grid: [], tracks: [] };
}

export type Raw = Record<string, unknown>;

export function collect(_root: unknown, _key: string, out: Raw[] = []): Raw[] {
  return out;
}

export function runsText(_node: unknown): string {
  return '';
}

export async function fetchLibrary(section: LibrarySection): Promise<Paged<BrowsePage>> {
  const lib = desktop?.library;
  if (!lib) return { data: { title: '', shelves: [], grid: [], tracks: [] }, next: null };

  if (section === 'albums') {
    const albums = await lib.albums().catch(() => []);
    return {
      data: { title: 'Albums', shelves: [], grid: albums.map(sourceAlbumToMusicItem), tracks: [] },
      next: null,
    };
  }
  if (section === 'artists') {
    const artists = await lib.artists().catch(() => []);
    return {
      data: { title: 'Artists', shelves: [], grid: artists.map(sourceArtistToMusicItem), tracks: [] },
      next: null,
    };
  }
  if (section === 'songs') {
    const tracks = await lib.tracks(500, 0).catch(() => []);
    return {
      data: { title: 'Songs', shelves: [], grid: [], tracks: tracks.map(sourceTrackToUiTrack) },
      next: null,
    };
  }
  if (section === 'recent') {
    const tracks = await lib.recentlyPlayed?.(30).catch(() => []) ?? [];
    return {
      data: { title: 'Recently Played', shelves: [], grid: [], tracks: tracks.map(sourceTrackToUiTrack) },
      next: null,
    };
  }
  if (section === 'playlists') {
    const grid = await fetchLibraryPlaylists();
    return {
      data: { title: 'All Playlists', shelves: [], grid, tracks: [] },
      next: null,
    };
  }

  return { data: { title: '', shelves: [], grid: [], tracks: [] }, next: null };
}

export async function fetchLibraryPlaylists(): Promise<MusicItem[]> {
  const list = await desktop?.playlists?.list().catch(() => []);
  if (!list?.length) return [];
  return list.map((p) => ({
    kind: 'playlist',
    id: p.id,
    title: p.title,
    subtitle: `${p.trackCount} ${p.trackCount === 1 ? 'song' : 'songs'}`,
    artists: [],
    album: null,
    thumbnail: p.artworkPath,
    wide: false,
    durationSec: p.duration || null,
    explicit: false,
  }));
}

export type LikeStatus = 'LIKE' | 'DISLIKE' | 'INDIFFERENT';

export async function fetchLikeStatus(videoId: string): Promise<LikeStatus> {
  if (!videoId || !desktop?.library?.isLiked) return 'INDIFFERENT';
  const liked = await desktop.library.isLiked(videoId).catch(() => false);
  return liked ? 'LIKE' : 'INDIFFERENT';
}

export async function setTrackLiked(videoId: string, liked: boolean): Promise<void> {
  if (!videoId || !desktop?.library?.setLiked) return;
  await desktop.library.setLiked(videoId, liked);
}
export async function setTrackDisliked(_videoId: string, _disliked: boolean): Promise<void> {}
export async function removeFromPlaylist(playlistId: string, videoId: string, _setVideoId: string): Promise<void> {
  await desktop?.playlists?.removeTrack(playlistId, videoId);
}
export async function removeFromHistory(_feedbackToken: string): Promise<void> {}
export async function setListSaved(_playlistId: string, _saved: boolean): Promise<void> {}

export interface PlaylistOption {
  playlistId: string;
  title: string;
}

export async function fetchPlaylistOptions(_videoId: string): Promise<PlaylistOption[]> {
  const list = await desktop?.playlists?.list().catch(() => []);
  return (list ?? []).map((p) => ({ playlistId: p.id, title: p.title }));
}

export async function addToPlaylist(playlistId: string, videoId: string | string[]): Promise<void> {
  const ids = Array.isArray(videoId) ? videoId : [videoId];
  await desktop?.playlists?.addTracks(playlistId, ids);
}

export async function createPlaylist(title: string, videoIds: string[], description = ''): Promise<string> {
  const created = await desktop?.playlists?.create(title, videoIds, description);
  return created?.id ?? '';
}

export interface Radio {
  candidates: Candidate[];
  seedIsVideo: boolean;
}

export async function fetchRadio(videoId: string, excludeIds: string[] = []): Promise<Radio> {
  const lib = desktop?.library;
  if (!lib?.autoplayRecommendations || !videoId) return { candidates: [], seedIsVideo: false };
  const recs = await lib.autoplayRecommendations(videoId, excludeIds, 12).catch(() => []);
  return {
    candidates: recs.map((t) => ({ track: sourceTrackToUiTrack(t), isVideo: false })),
    seedIsVideo: false,
  };
}

export async function fetchTrackLinks(videoId: string): Promise<Track | null> {
  const lib = desktop?.library;
  if (!lib || !videoId) return null;
  const t = await lib.track(videoId).catch(() => null);
  if (!t) return null;

  let albumId: string | null = null;
  if (t.album?.trim() && !/^unknown album$/i.test(t.album.trim())) {
    const albums = await lib.albums().catch(() => []);
    const needle = t.album.trim().toLowerCase();
    const artistNeedle = (t.albumArtist || t.artist || '').trim().toLowerCase();
    const exact =
      albums.find(
        (a) =>
          a.title.trim().toLowerCase() === needle &&
          a.source === t.source &&
          (!artistNeedle || a.artist.trim().toLowerCase() === artistNeedle),
      ) ??
      albums.find((a) => a.title.trim().toLowerCase() === needle);
    albumId = exact?.id ?? null;
  }

  const artistName = (t.artist || t.albumArtist || '').trim();
  const artistId =
    artistName && !/^unknown artist$/i.test(artistName)
      ? await findArtistPageId(artistName).catch(() => null)
      : null;

  const ui = sourceTrackToUiTrack(t);
  return {
    ...ui,
    artists: [{ name: t.artist || 'Unknown Artist', id: artistId }],
    album: t.album ? { name: t.album, id: albumId } : null,
  };
}

export async function fetchAudioVersion(_videoId: string): Promise<Track | null> {
  return null;
}

export async function findArtistPageId(_name: string): Promise<string | null> {
  const lib = desktop?.library;
  if (!lib) return null;
  const detail = await lib.artist(_name).catch(() => null);
  return detail?.artist.id ?? null;
}

export async function fetchLastPlayedFromYouTube(): Promise<Track | null> {
  return null;
}
