import { create } from 'zustand';
import type { Track } from '@/data/music/types';

export interface ReenrichAlbumTarget {
  albumId: string;
  albumTitle: string;
  albumArtist: string;
  trackIds: string[];
  trackNames?: string[];
}

export const useEditTagsStore = create<{ track: Track | null }>()(() => ({ track: null }));
export const useReenrichAlbumStore = create<{ target: ReenrichAlbumTarget | null }>()(() => ({ target: null }));
export const useBatchEditTagsStore = create<{ tracks: Track[] | null }>()(() => ({ tracks: null }));

export function openEditTags(track: Track): void {
  useEditTagsStore.setState({ track });
}

export function closeEditTags(): void {
  useEditTagsStore.setState({ track: null });
}

export function openReenrichAlbum(target: ReenrichAlbumTarget): void {
  useReenrichAlbumStore.setState({ target });
}

export function closeReenrichAlbum(): void {
  useReenrichAlbumStore.setState({ target: null });
}

export function openBatchEditTags(tracks: Track[]): void {
  useBatchEditTagsStore.setState({ tracks: tracks.length ? tracks : null });
}

export function closeBatchEditTags(): void {
  useBatchEditTagsStore.setState({ tracks: null });
}
