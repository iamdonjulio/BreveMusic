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
  const minutes = Math.round(album.duration / 60);
  return {
    id: album.id,
    title: album.title,
    subtitle: ['Album', album.year ? String(album.year) : null].filter(Boolean).join(' • '),
    meta: `${album.trackCount} ${album.trackCount === 1 ? 'song' : 'songs'}${minutes > 0 ? ` • ${minutes} min` : ''}`,
    description: null,
    thumbnail: album.artworkPath,
    artists: [{ name: album.artist, id: null }],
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

  return { data: { title: '', shelves: [], grid: [], tracks: [] }, next: null };
}

export async function fetchLibraryPlaylists(): Promise<MusicItem[]> {
  return [];
}

export type LikeStatus = 'LIKE' | 'DISLIKE' | 'INDIFFERENT';

export async function fetchLikeStatus(_videoId: string): Promise<LikeStatus> {
  return 'INDIFFERENT';
}

export async function setTrackLiked(_videoId: string, _liked: boolean): Promise<void> {}
export async function setTrackDisliked(_videoId: string, _disliked: boolean): Promise<void> {}
export async function removeFromPlaylist(_playlistId: string, _videoId: string, _setVideoId: string): Promise<void> {}
export async function removeFromHistory(_feedbackToken: string): Promise<void> {}
export async function setListSaved(_playlistId: string, _saved: boolean): Promise<void> {}

export interface PlaylistOption {
  playlistId: string;
  title: string;
}

export async function fetchPlaylistOptions(_videoId: string): Promise<PlaylistOption[]> {
  return [];
}

export async function addToPlaylist(_playlistId: string, _videoId: string | string[]): Promise<void> {}
export async function createPlaylist(_title: string, _videoIds: string[], _description = ''): Promise<string> {
  return '';
}

export interface Radio {
  candidates: Candidate[];
  seedIsVideo: boolean;
}

export async function fetchRadio(_videoId: string): Promise<Radio> {
  return { candidates: [], seedIsVideo: false };
}

export async function fetchTrackLinks(_videoId: string): Promise<Track | null> {
  return null;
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
