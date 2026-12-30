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
  _signalOrTags?: AbortSignal | object,
  options: FetchAudioOptions = {},
): Promise<TrackAudio> {
  if (options.allowLocal !== false) {
    const local = await resolveLocalDownload(videoId);
    if (local) {
      const response = await fetch(local.url);
      if (response.ok) {
        return {
          bytes: await response.arrayBuffer(),
          musicVideo: false,
          mime: response.headers.get('content-type') || 'audio/flac',
        };
      }
    }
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
