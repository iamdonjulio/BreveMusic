import { queryClient } from '@/lib/queryClient';
import { resolveLocalDownload } from '@/playback/downloadedStore';
import {
  clearExclusiveFallbackReason,
  getActiveExclusivePlayheadSec,
  isExclusiveAudioRequested,
  releaseExclusiveSession,
  setActiveExclusivePlayhead,
  startExclusiveForLocal,
} from '@/playback/exclusiveTransport';
import { desktop } from '@/desktop';

export interface AudioFormatInfo {
  codec: string | null;
  kbps: number | null;
  sampleRateHz: number | null;
  bitDepth: number | null;
}

export interface StreamStats {
  itag?: string | number | null;
  codec: string | null;
  bitrateKbps: number | null;
  sampleRateHz: number | null;
  bitDepth?: number | null;
  channels: number | null;
  mode: 'local' | 'addon' | 'direct' | 'SABR';
}

export interface TrackMeta {
  title: string;
  artist: string;
  album: string | null;
  durationSec: number | null;
  artworkUrl?: string | null;
}

export interface ResolvedAddonStream {
  url: string;
  sourceName: string;
  transport: 'dash' | 'hls' | null;
  format: AudioFormatInfo;
  headers?: Record<string, string>;
}

export interface LoadedTrack {
  videoId: string;
  title: string;
  author: string;
  thumbnails: { url: string }[];
  durationSec: number;
  format: string;
  client: string;
  stream: StreamStats;
  loudnessDb: number | null;
}

export type SourceMergeResult = 'merged' | 'cutover' | 'busy' | 'unavailable' | 'cancelled' | 'failed';

export function isLossless(format: AudioFormatInfo | null | undefined): boolean {
  const c = format?.codec?.toLowerCase() ?? '';
  return c === 'flac' || c === 'alac' || c === 'wav' || c === 'pcm' || c === 'aiff' || c === 'aif';
}

export function isDolbyAtmos(format: AudioFormatInfo | null | undefined): boolean {
  const c = format?.codec?.toLowerCase() ?? '';
  return c.includes('dolby') || c === 'ec-3' || c === 'ac-3' || c === 'ac-4';
}

export function summary(format: AudioFormatInfo): string {
  const parts = [
    format.codec ? format.codec.toUpperCase() : null,
    format.bitDepth ? `${format.bitDepth}-bit` : null,
    format.sampleRateHz ? `${+(format.sampleRateHz / 1000).toFixed(1)} kHz` : null,
    format.kbps ? `${format.kbps} kbps` : null,
  ].filter(Boolean);
  return parts.join(' · ') || 'Audio';
}

export function proxied(url: string): string {
  return url;
}

export function isAddonKey(_key: string): boolean {
  return false;
}

export async function addonStreamFor(
  _meta: TrackMeta,
  _signal?: AbortSignal,
  _options?: { forDownload?: boolean; requireLossless?: boolean },
): Promise<ResolvedAddonStream | null> {
  return null;
}

export async function streamForKey(
  _key: string,
  _options?: { fresh?: boolean; forDownload?: boolean },
): Promise<ResolvedAddonStream | null> {
  return null;
}

export async function warmAddonSearch(_meta: TrackMeta): Promise<void> {}

function scheduleLazyBpmAnalysis(
  videoId: string,
  meta?: TrackMeta | null,
  signal?: AbortSignal,
  audio?: HTMLAudioElement,
): void {
  if (!desktop?.library?.getAudioFeatures || signal?.aborted) return;

  const run = () => {
    if (signal?.aborted) return;
    const timer = setTimeout(() => {
      if (signal?.aborted) return;
      void (async () => {
        const feat = await desktop?.library?.getAudioFeatures?.(videoId).catch(() => null);
        if (signal?.aborted || feat?.analyzedAt) return;
        const amHit = await desktop?.audiometa?.resolveTrack?.(videoId).catch(() => null);
        if (signal?.aborted) return;
        if (amHit?.bpm && amHit.bpm > 0) {
          void queryClient.invalidateQueries({ queryKey: ['audio-features', videoId] });
          return;
        }
        const { analyzer } = await import('@/playback/automix');
        if (signal?.aborted) return;
        analyzer.request(videoId, { title: meta?.title ?? 'Track', artist: meta?.artist ?? '' }, false);
      })();
    }, 2500);
    signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
  };

  if (!audio || (!audio.paused && audio.readyState >= 3)) {
    run();
    return;
  }

  audio.addEventListener('playing', run, { once: true, signal });
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    }),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]);
}

export interface LoadOptions {
  startSec?: number;
  autoplay?: boolean;
  meta?: TrackMeta | null;
  inParty?: boolean;
  prefetch?: boolean;
  youtubeOnly?: boolean;
  preferAddonWaitMs?: number;
  isVideo?: boolean;
  allowExclusive?: boolean;
}

/**
 * Local & HTTP audio engine wrapping HTMLAudioElement + Windows WASAPI Exclusive transport.
 */
export class YouTubeEngine {
  readonly audio: HTMLAudioElement;
  onFatal?: (videoId: string, message: string) => void;
  onRecovered?: (track: LoadedTrack) => void;
  onMergeSource?: (videoId: string, meta: TrackMeta, stream: ResolvedAddonStream) => Promise<SourceMergeResult>;
  onRevertSource?: (videoId: string, meta: TrackMeta | null) => Promise<SourceMergeResult>;

  private exclusiveActive = false;
  private exclusiveTimeSec = 0;
  private exclusivePaused = true;
  private exclusiveDurationSec = 0;
  private loading = false;
  private loadRequestId = 0;
  private activeAbort: AbortController | null = null;
  private stopInFlight: Promise<void> | null = null;

  constructor(audio: HTMLAudioElement) {
    this.audio = audio;
  }

  async warm(): Promise<void> {}

  isLoading(): boolean {
    return this.loading;
  }

  isExclusiveActive(): boolean {
    return this.exclusiveActive;
  }

  isPaused(): boolean {
    return this.exclusiveActive ? this.exclusivePaused : this.audio.paused;
  }

  currentTimeSec(): number {
    if (this.exclusiveActive) return getActiveExclusivePlayheadSec() ?? this.exclusiveTimeSec;
    return Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
  }

  durationSec(): number {
    if (this.exclusiveActive) return this.exclusiveDurationSec;
    return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
  }

  syncExclusiveSnapshot(snapshot: { active?: boolean; positionSec?: number; paused?: boolean; durationSec?: number }): void {
    if (typeof snapshot.active === 'boolean') this.exclusiveActive = snapshot.active;
    if (typeof snapshot.positionSec === 'number') this.exclusiveTimeSec = snapshot.positionSec;
    if (typeof snapshot.paused === 'boolean') this.exclusivePaused = snapshot.paused;
    if (typeof snapshot.durationSec === 'number') this.exclusiveDurationSec = snapshot.durationSec;
  }

  clearExclusiveSession(_fallbackToStandard?: boolean): void {
    this.exclusiveActive = false;
    this.exclusivePaused = true;
    setActiveExclusivePlayhead(null);
  }

  async playControl(): Promise<void> {
    if (this.exclusiveActive) {
      this.exclusivePaused = false;
      await desktop?.exclusiveAudio?.resume().catch(() => {});
      return;
    }
    await this.audio.play();
  }

  pauseControl(): void {
    if (this.exclusiveActive) {
      this.exclusivePaused = true;
      void desktop?.exclusiveAudio?.pause().catch(() => {});
      return;
    }
    this.audio.pause();
  }

  seekControl(sec: number): void {
    if (this.exclusiveActive) {
      this.exclusiveTimeSec = sec;
      void desktop?.exclusiveAudio?.seek(sec).catch(() => {});
      return;
    }
    this.audio.currentTime = sec;
  }

  promotePrefetched(): void {}

  async upgradeNow(): Promise<boolean | null> {
    return null;
  }

  revertToOriginal(): boolean {
    return false;
  }

  async stop(): Promise<void> {
    if (this.stopInFlight) return this.stopInFlight;
    const run = (async () => {
      if (this.activeAbort && !this.activeAbort.signal.aborted) {
        void desktop?.logs?.write?.('INFO', 'playback', 'abort/cleanup active stream');
      }
      this.activeAbort?.abort();
      this.activeAbort = null;
      if (this.exclusiveActive) {
        this.clearExclusiveSession();
        await releaseExclusiveSession();
      }
      this.audio.pause();
      this.audio.currentTime = 0;
      this.audio.removeAttribute('src');
      this.audio.load();
    })().finally(() => {
      if (this.stopInFlight === run) this.stopInFlight = null;
    });
    this.stopInFlight = run;
    return run;
  }

  async load(videoId: string, options: LoadOptions = {}): Promise<LoadedTrack> {
    const startSec = options.startSec ?? 0;
    const autoplay = options.autoplay ?? true;
    const meta = options.meta;
    const reqId = ++this.loadRequestId;
    const t0 = performance.now();

    this.loading = true;
    try {
      // Stop any previous track BEFORE creating this load's AbortController so stop()
      // does not abort the incoming load.
      await this.stop();
      if (reqId !== this.loadRequestId) {
        const err = new Error('Track load superseded');
        err.name = 'SupersededError';
        throw err;
      }

      const ac = new AbortController();
      this.activeAbort = ac;

      const assertCurrent = () => {
        if (reqId !== this.loadRequestId || ac.signal.aborted) {
          const err = new Error('Track load superseded');
          err.name = 'SupersededError';
          throw err;
        }
      };

      clearExclusiveFallbackReason();

      let resolveTimedOut = false;
      const [local, resolved, wantExclusive, fetchedLibraryTrack] = await Promise.all([
        withTimeout(resolveLocalDownload(videoId).catch(() => null), 800, null),
        withTimeout(
          desktop?.library?.resolveStream?.(videoId).catch(() => null) ?? Promise.resolve(null),
          5000,
          null,
        ).then((r) => {
          if (r === null && desktop?.library?.resolveStream) resolveTimedOut = true;
          return r;
        }),
        options.allowExclusive !== false
          ? withTimeout(isExclusiveAudioRequested().catch(() => false), 600, false)
          : Promise.resolve(false),
        withTimeout(desktop?.library?.track?.(videoId).catch(() => null) ?? Promise.resolve(null), 800, null),
      ]);
      assertCurrent();

      let playableUrl = local?.url?.trim() || resolved?.url?.trim() || '';
      const libraryTrack = fetchedLibraryTrack;
      // Never fall back to a stale persisted streamUrl when desktop.library.resolveStream
      // is available and reported no live/reachable stream.
      if (!playableUrl && !resolveTimedOut && !desktop?.library?.resolveStream) {
        playableUrl = libraryTrack?.streamUrl?.trim() || '';
      }
      const isLocalPlayback = Boolean(local || resolved?.isLocal);
      const localFilePath = local?.path ?? resolved?.localPath ?? null;

      let scheme = '';
      if (playableUrl) {
        try {
          scheme = new URL(playableUrl).protocol;
        } catch {
          scheme = '';
        }
      }
      const validScheme =
        scheme === 'http:' ||
        scheme === 'https:' ||
        scheme === 'bitchord-local:' ||
        scheme === 'bitchord-local-src:' ||
        scheme === 'bitchord-gdrive-src:' ||
        scheme === 'file:' ||
        scheme === 'blob:';

      if (!playableUrl || !validScheme) {
        const reason = resolveTimedOut
          ? 'Stream resolution timed out'
          : !playableUrl
            ? 'No playable audio URL available (check Sources settings)'
            : `Unsupported audio URL scheme "${scheme || 'invalid'}"`;
        void desktop?.logs?.write?.('ERROR', 'playback', `abort-play track=${videoId} src="${playableUrl}" reason=${reason}`);
        throw new Error(reason);
      }

      void desktop?.logs?.write?.(
        'INFO',
        'playback',
        `play-ready track=${videoId} scheme=${scheme} local=${isLocalPlayback} src=${playableUrl}`,
      );

      assertCurrent();
      if (wantExclusive && scheme !== 'bitchord-gdrive-src:') {
        const res = localFilePath
          ? await startExclusiveForLocal(localFilePath, startSec, autoplay)
          : playableUrl
            ? await desktop?.exclusiveAudio?.start({
                url: playableUrl,
                startSec,
                paused: !autoplay,
              })
            : null;
        if (res?.ok) {
          this.exclusiveActive = true;
          this.exclusivePaused = !autoplay;
          this.exclusiveTimeSec = startSec;
          this.exclusiveDurationSec = libraryTrack?.duration || meta?.durationSec || 0;
          if (autoplay) {
            void desktop?.library?.recordPlay?.(videoId).then(() => {
              void queryClient.invalidateQueries({ queryKey: ['music', 'library', 'recent'] });
            });
            scheduleLazyBpmAnalysis(videoId, meta, ac.signal);
          }
          return {
            videoId,
            title: libraryTrack?.title || meta?.title || 'Track',
            author: libraryTrack?.artist || meta?.artist || 'Artist',
            thumbnails: libraryTrack?.artworkPath
              ? [{ url: libraryTrack.artworkPath }]
              : meta?.artworkUrl
                ? [{ url: meta.artworkUrl }]
                : [],
            durationSec: this.exclusiveDurationSec,
            format: libraryTrack?.format || 'Local',
            client: 'WASAPI Exclusive',
            stream: {
              codec: libraryTrack?.format?.toLowerCase() ?? null,
              bitrateKbps: libraryTrack?.bitrate ?? null,
              sampleRateHz: res.state?.outputSampleRateHz ?? libraryTrack?.sampleRate ?? null,
              bitDepth: res.state?.outputBitDepth ?? libraryTrack?.bitDepth ?? null,
              channels: 2,
              mode: isLocalPlayback ? 'local' : 'direct',
            },
            loudnessDb: null,
          };
        }
      }

      const onFirstByte = () => {
        const ms = Math.round(performance.now() - t0);
        void desktop?.logs?.write?.('INFO', 'playback', `first-byte track=${videoId} elapsedMs=${ms}`);
        const d = this.audio.duration;
        if (Number.isFinite(d) && d > 0 && desktop?.library?.saveDuration) {
          void desktop.library.saveDuration(videoId, d).then((updated) => {
            if (updated) void queryClient.invalidateQueries({ queryKey: ['music'] });
          });
        }
      };
      this.audio.addEventListener('loadeddata', onFirstByte, { once: true, signal: ac.signal });

      this.audio.src = playableUrl;
      if (startSec > 0) this.audio.currentTime = startSec;
      if (autoplay) {
        try {
          await this.audio.play();
          assertCurrent();
          void desktop?.library?.recordPlay?.(videoId).then(() => {
            void queryClient.invalidateQueries({ queryKey: ['music', 'library', 'recent'] });
          });
          scheduleLazyBpmAnalysis(videoId, meta, ac.signal, this.audio);
        } catch (playErr) {
          this.audio.removeEventListener('loadeddata', onFirstByte);
          if (reqId !== this.loadRequestId || ac.signal.aborted) {
            const err = new Error('Track load superseded');
            err.name = 'SupersededError';
            throw err;
          }
          const mediaErr = this.audio.error;
          const errMsg = playErr instanceof Error ? playErr.message : String(playErr);
          const fmt = libraryTrack?.format?.toUpperCase() ?? '';
          void desktop?.logs?.write?.(
            'ERROR',
            'playback',
            `track=${videoId} format=${libraryTrack?.format ?? 'unknown'} url=${playableUrl} mediaError=${mediaErr?.code ?? 'none'}:${mediaErr?.message ?? ''} err=${errMsg}`,
          );
          if ((fmt === 'AIFF' || fmt === 'ALAC') && (mediaErr?.code === 4 || /supported source/i.test(errMsg))) {
            throw new Error(
              `${fmt} playback is not supported when streaming in Chromium. Download the track for local playback or use FLAC/WAV.`,
            );
          }
          throw playErr;
        }
      }

      return {
        videoId,
        title: libraryTrack?.title || meta?.title || 'Track',
        author: libraryTrack?.artist || meta?.artist || 'Artist',
        thumbnails: libraryTrack?.artworkPath
          ? [{ url: libraryTrack.artworkPath }]
          : meta?.artworkUrl
            ? [{ url: meta.artworkUrl }]
            : [],
        durationSec: libraryTrack?.duration || meta?.durationSec || 0,
        format: libraryTrack?.format || 'Local',
        client: libraryTrack ? libraryTrack.source : 'Local',
        stream: {
          codec: libraryTrack?.format?.toLowerCase() ?? null,
          bitrateKbps: libraryTrack?.bitrate ?? null,
          sampleRateHz: libraryTrack?.sampleRate ?? null,
          bitDepth: libraryTrack?.bitDepth ?? null,
          channels: 2,
          mode: local ? 'local' : 'direct',
        },
        loudnessDb: null,
      };
    } finally {
      this.loading = false;
    }
  }

  async loadAddonStream(
    videoId: string,
    stream: ResolvedAddonStream,
    meta: TrackMeta,
    startSec: number,
    autoplay: boolean,
    _allowExclusive: boolean,
  ): Promise<LoadedTrack> {
    this.loading = true;
    try {
      this.audio.src = stream.url;
      if (startSec > 0) this.audio.currentTime = startSec;
      if (autoplay) await this.audio.play();
      return {
        videoId,
        title: meta.title,
        author: meta.artist,
        thumbnails: meta.artworkUrl ? [{ url: meta.artworkUrl }] : [],
        durationSec: meta.durationSec ?? 0,
        format: summary(stream.format),
        client: stream.sourceName,
        stream: {
          codec: stream.format.codec,
          bitrateKbps: stream.format.kbps,
          sampleRateHz: stream.format.sampleRateHz,
          bitDepth: stream.format.bitDepth,
          channels: 2,
          mode: 'addon',
        },
        loudnessDb: null,
      };
    } finally {
      this.loading = false;
    }
  }
}
