// @vitest-environment happy-dom
import type { SourceTrack } from '@bitchord/shared/sources';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLibraryTrack } = vi.hoisted(() => ({
  mockLibraryTrack: vi.fn<(id: string) => Promise<SourceTrack | null>>(),
}));

vi.mock('@/desktop', () => ({
  desktop: {
    library: {
      track: (id: string) => mockLibraryTrack(id),
    },
  },
}));

vi.mock('@/state/player', () => ({
  usePlayer: (selector: (s: { nowPlaying: null }) => unknown) => selector({ nowPlaying: null }),
}));

import { clearSongInfoLookupCache } from '@/data/music/songInfo';
import { openSongInfo, SongInfoDialog } from './SongInfoDialog';

describe('SongInfoDialog', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearSongInfoLookupCache();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
      openSongInfo(null as never);
    });
    host.remove();
    vi.restoreAllMocks();
  });

  it('displays local audio metadata without social counters and falls back gracefully to Unavailable', async () => {
    mockLibraryTrack.mockResolvedValue({
      id: 'rcl_123',
      title: 'Karale Nin Kai',
      artist: 'K. J. Yesudas',
      album: 'Devadoothan',
      albumArtist: 'Vidyasagar',
      trackNumber: 1,
      discNumber: 1,
      year: null,
      duration: 372,
      format: 'FLAC',
      bitrate: 1619,
      sampleRate: 48000,
      bitDepth: 24,
      artworkPath: null,
      streamUrl: 'http://127.0.0.1:8080/Devadoothan/01.flac',
      source: 'rclone',
      sourcePath: 'Devadoothan/01.flac',
      size: 75_300_000,
      modifiedAt: 1700000000000,
    });

    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    act(() => {
      openSongInfo({
        videoId: 'rcl_123',
        title: 'Karale Nin Kai',
        artists: [{ name: 'K. J. Yesudas', id: null }],
        album: { name: 'Devadoothan', id: null },
        durationSec: 372,
        explicit: false,
        thumbnail: null,
        index: 1,
        plays: null,
      });
      root.render(
        <QueryClientProvider client={qc}>
          <SongInfoDialog />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 120));
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const text = dialog!.textContent ?? '';

    expect(text).not.toContain('Views');
    expect(text).not.toContain('Likes');
    expect(text).not.toContain('Comments');
    expect(text).not.toContain('Video ID');

    expect(text).toContain('Track ID');
    expect(text).toContain('rcl_123');
    expect(text).toContain('rclone HTTP');
    expect(text).toContain('Devadoothan/01.flac');
    expect(text).toContain('71.8 MB');
    expect(text).toContain('FLAC');
    expect(text).toContain('48 kHz / 24-bit');
    expect(text).toContain('1619 kbps');
    expect(text).toContain('6:12');
    expect(text).toContain('Unavailable');
  });
});
