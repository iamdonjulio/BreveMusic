import { desktop } from '@/desktop';
import { resolveLocalDownload } from '@/playback/downloadedStore';

export interface TrackAudio {
  bytes: ArrayBuffer;
  musicVideo: boolean;
  mime: string;
}

export interface FetchAudioOptions {
  maxBytes?: number;
  onProgress?: (read: number, total: number) => void;
  premium?: boolean;
  preferM4a?: boolean;
  maxBitrate?: number;
  allowLocal?: boolean;
}

export async function fetchTrackAudio(
  videoId: string,
  signalOrTags?: AbortSignal | object,
  options: FetchAudioOptions = {},
): Promise<TrackAudio> {
  const signal = signalOrTags instanceof AbortSignal ? signalOrTags : undefined;
  if (options.allowLocal !== false) {
    const local = await resolveLocalDownload(videoId);
    if (local) {
      const response = await fetch(local.url, { signal });
      if (response.ok) {
        return {
          bytes: await response.arrayBuffer(),
          musicVideo: false,
          mime: response.headers.get('content-type') || 'audio/flac',
        };
      }
    }
  }
  const resolved = await desktop?.library?.resolveStream?.(videoId);
  if (resolved?.url) {
    const response = await fetch(resolved.url, { signal });
    if (response.ok) {
      return {
        bytes: await response.arrayBuffer(),
        musicVideo: false,
        mime: response.headers.get('content-type') || 'audio/flac',
      };
    }
    throw new Error(`Audio stream fetch failed (${response.status})`);
  }
  throw new Error('Audio stream fetch is not available for this track yet.');
}

export async function fetchAddonTrackAudio(
  videoId: string,
  _signalOrTags?: AbortSignal | object,
  options: FetchAudioOptions = {},
): Promise<TrackAudio> {
  return fetchTrackAudio(videoId, _signalOrTags, options);
}
