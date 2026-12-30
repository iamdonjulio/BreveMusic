import type { Candidate } from '@/playback/queue/builder';
import type { LibrarySection } from './library';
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
  return { data: [], next: null };
}

export async function fetchExplore(): Promise<Shelf[]> {
  return [];
}

export async function fetchCategories(): Promise<CategoryGroup[]> {
  return [];
}

export async function fetchSearch(_query: string): Promise<SearchResults> {
  return { top: [], songs: [], artists: [], albums: [], playlists: [], videos: [] };
}

export async function searchSongs(_query: string): Promise<Track[]> {
  return [];
}

export async function searchVideos(_query: string): Promise<Track[]> {
  return [];
}

export async function fetchWatchNext(_videoId: string, _signedIn: boolean): Promise<unknown> {
  return null;
}

export async function fetchSuggestions(_input: string): Promise<Suggestions> {
  return { queries: [], items: [] };
}

export async function fetchAlbum(id: string): Promise<AlbumPage> {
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

export async function fetchArtist(id: string): Promise<ArtistPage> {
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

export async function fetchLibrary(_section: LibrarySection): Promise<Paged<BrowsePage>> {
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
  return null;
}

export async function fetchLastPlayedFromYouTube(): Promise<Track | null> {
  return null;
}
