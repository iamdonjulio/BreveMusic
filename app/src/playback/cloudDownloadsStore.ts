import { useEffect } from 'react';
import { create } from 'zustand';
import type { DownloadListItem } from '@bitchord/shared/sources';
import { desktop } from '@/desktop';

interface CloudDownloadsState {
  items: DownloadListItem[];
  byTrackId: Record<string, DownloadListItem>;
  initialized: boolean;
}

export const useCloudDownloads = create<CloudDownloadsState>(() => ({
  items: [],
  byTrackId: {},
  initialized: false,
}));

function setItems(items: DownloadListItem[]): void {
  const byTrackId: Record<string, DownloadListItem> = {};
  for (const item of items) {
    byTrackId[item.trackId] = item;
  }
  useCloudDownloads.setState({ items, byTrackId, initialized: true });
}

let subscribed = false;

export function initCloudDownloadsSync(): void {
  const api = desktop?.cloudDownloads;
  if (!api || subscribed) return;
  subscribed = true;
  void api.list().then(setItems).catch(() => {});
  api.onChange(setItems);
}

export function useCloudDownloadItem(trackId: string | null | undefined): DownloadListItem | null {
  useEffect(() => {
    initCloudDownloadsSync();
  }, []);
  return useCloudDownloads((s) => (trackId ? (s.byTrackId[trackId] ?? null) : null));
}

export async function refreshCloudDownloads(): Promise<DownloadListItem[]> {
  const api = desktop?.cloudDownloads;
  if (!api) return [];
  const items = await api.list();
  setItems(items);
  return items;
}

export async function queueCloudTrackDownload(trackId: string) {
  initCloudDownloadsSync();
  return desktop?.cloudDownloads?.queueTrack(trackId) ?? null;
}

export async function queueCloudAlbumDownload(albumId: string) {
  initCloudDownloadsSync();
  return desktop?.cloudDownloads?.queueAlbum(albumId) ?? [];
}

export async function cancelCloudTrackDownload(trackId: string) {
  return desktop?.cloudDownloads?.cancel(trackId) ?? false;
}

export async function retryCloudTrackDownload(trackId: string) {
  return desktop?.cloudDownloads?.retry(trackId) ?? null;
}

export async function deleteCloudTrackDownload(trackId: string) {
  return desktop?.cloudDownloads?.delete(trackId) ?? false;
}
