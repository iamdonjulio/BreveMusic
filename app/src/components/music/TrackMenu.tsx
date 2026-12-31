import { Activity, ChevronLeft, ChevronRight, Minus, MoreHorizontal, Plus, Tag } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  AddToPlaylistIcon,
  AlbumIcon,
  ArtistIcon,
  AutomixIcon,
  CopyLogIcon,
  DownloadIcon,
  DownloadedIcon,
  HistoryIcon,
  InfoIcon,
  LikeFilledIcon,
  LikeIcon,
  PlayLastIcon,
  PlayNextIcon,
  RemoveFromPlaylistIcon,
  SleepTimerIcon,
  SlidersIcon,
} from '@/components/icons/MenuIcons';
import {
  Menu,
  MenuHeader,
  MenuItem,
  MenuQuickAction,
  MenuQuickActions,
  MenuSeparator,
  type MenuPlacement,
} from '@/components/Menu';
import {
  useAddToPlaylist,
  useLikeStatus,
  usePlaylistOptions,
  useRemoveFromHistory,
  useRemoveFromPlaylist,
  useSetLiked,
  useSignedIn,
} from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { desktop, getDesktopLogHeading } from '@/desktop';
import {
  cancelCloudTrackDownload,
  deleteCloudTrackDownload,
  queueCloudTrackDownload,
  useCloudDownloadItem,
} from '@/playback/cloudDownloadsStore';
import { removeDownloadedTrack, useDownloads } from '@/playback/download';
import type { QueueSource } from '@/playback/queue/timeline';
import {
  formatLyricsOffset,
  LYRICS_OFFSET_STEP_MS,
  MAX_LYRICS_OFFSET_MS,
  MIN_LYRICS_OFFSET_MS,
  useLyricsSettings,
} from '@/lyrics/settings';
import {
  cancelSleepTimer,
  CUSTOM_MAX,
  CUSTOM_MIN,
  CUSTOM_STEP,
  formatCountdown,
  setCustomMinutes,
  setSleepFadeOut,
  sleepAfterThisSong,
  sleepDuration,
  SLEEP_PRESETS,
  startSleepTimer,
  useSleepTimer,
} from '@/playback/sleepTimer';
import { useTrackLog } from '@/playback/trackLog';
import { queryClient } from '@/lib/queryClient';
import { artistCredits, artistOpenTarget } from '@/lib/artistCredits';
import { ArtistChoices } from './ArtistChoices';
import { describeStream } from '@/shell/NerdStats';
import { albumPageFor, artistPageFor } from '@/shell/nowPlayingLinks';
import { openEditTags } from '@/shell/metadataDialogStore';
import { openSongInfo } from '@/shell/SongInfoDialog';
import { usePlayer } from '@/state/player';
import { copyText, toast } from '@/state/toast';
import { useUi } from '@/state/ui';

export type TrackMenuVariant = 'outside' | 'now-playing';

const isAddonKey = (videoId: string) => videoId.startsWith('src:');

export function PlaylistChoices({
  videoId,
  onDone,
  onBack,
}: {
  videoId: string | string[];
  onDone: () => void;
  onBack: () => void;
}) {
  const firstId = Array.isArray(videoId) ? (videoId[0] ?? '') : videoId;
  const options = usePlaylistOptions(firstId, Boolean(firstId));
  const add = useAddToPlaylist();
  const count = Array.isArray(videoId) ? videoId.length : 1;
  return (
    <>
      <MenuItem icon={<ChevronLeft size={14} />} onSelect={onBack}>
        Back
      </MenuItem>
      <MenuSeparator />
      <MenuHeader>Add to Playlist</MenuHeader>
      {options.isPending && (
        <MenuItem disabled onSelect={() => {}}>
          Loading…
        </MenuItem>
      )}
      {options.isError && (
        <MenuItem disabled onSelect={() => {}}>
          Couldn’t load your playlists
        </MenuItem>
      )}
      {options.data?.length === 0 && (
        <MenuItem disabled onSelect={() => {}}>
          No playlists yet
        </MenuItem>
      )}
      {options.data?.map((option) => (
        <MenuItem
          key={option.playlistId}
          onSelect={() => {
            add.mutate(
              { playlistId: option.playlistId, videoId },
              {
                onSuccess: () =>
                  toast(count > 1 ? `Added ${count} songs to ${option.title}` : `Added to ${option.title}`),
                onError: () => toast(`Couldn’t add to ${option.title}`),
              },
            );
            onDone();
          }}
        >
          {option.title}
        </MenuItem>
      ))}
    </>
  );
}

/** "12:04 left", ticking while the submenu is open. */
function useSleepRemaining(): number | null {
  const endsAt = useSleepTimer((s) => s.endsAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (endsAt === null) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [endsAt]);
  return endsAt === null ? null : endsAt - now;
}

/** Android's SleepTimerPicker: presets, After this song, Custom, Fade out, and Turn off while one runs. */
function SleepTimerChoices({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const afterTrack = useSleepTimer((s) => s.afterTrack);
  const fadeOut = useSleepTimer((s) => s.fadeOut);
  const customMinutes = useSleepTimer((s) => s.customMinutes);
  const remaining = useSleepRemaining();
  const running = remaining !== null || afterTrack;
  const choose = (minutes: number) => {
    startSleepTimer(minutes);
    toast(`Sleep timer set for ${sleepDuration(minutes)}`);
    onDone();
  };

  return (
    <>
      <MenuItem icon={<ChevronLeft size={14} />} onSelect={onBack}>
        Back
      </MenuItem>
      <MenuSeparator />
      <MenuHeader>
        {remaining !== null ? `Sleep timer · ${formatCountdown(remaining)} left` : afterTrack ? 'Sleep timer · after this song' : 'Sleep timer'}
      </MenuHeader>
      <MenuItem
        checked={afterTrack}
        onSelect={() => {
          sleepAfterThisSong();
          toast('Playback will stop after this song');
          onDone();
        }}
      >
        After this song
      </MenuItem>
      {SLEEP_PRESETS.map((minutes) => (
        <MenuItem key={minutes} checked={false} onSelect={() => choose(minutes)}>
          {sleepDuration(minutes)}
        </MenuItem>
      ))}
      <div className="flex items-center gap-2 rounded-[9px] px-2 py-1">
        <span className="inline-grid w-3.5 flex-none" />
        <button
          className="min-w-0 flex-1 truncate rounded-[7px] py-0.5 text-start type-body text-primary hover:bg-quinary"
          onClick={() => choose(customMinutes)}
        >
          Custom · {sleepDuration(customMinutes)}
        </button>
        <button
          className="grid size-6 flex-none place-items-center rounded-full text-secondary hover:bg-quinary hover:text-primary disabled:opacity-40"
          aria-label="Shorter"
          disabled={customMinutes <= CUSTOM_MIN}
          onClick={() => setCustomMinutes(customMinutes - CUSTOM_STEP)}
        >
          <Minus size={13} />
        </button>
        <button
          className="grid size-6 flex-none place-items-center rounded-full text-secondary hover:bg-quinary hover:text-primary disabled:opacity-40"
          aria-label="Longer"
          disabled={customMinutes >= CUSTOM_MAX}
          onClick={() => setCustomMinutes(customMinutes + CUSTOM_STEP)}
        >
          <Plus size={13} />
        </button>
      </div>
      <MenuSeparator />
      <MenuItem checked={fadeOut} description="Lowers the volume over the last 30 seconds" onSelect={() => setSleepFadeOut(!fadeOut)}>
        Fade out
      </MenuItem>
      {running && (
        <MenuItem
          destructive
          onSelect={() => {
            cancelSleepTimer();
            toast('Sleep timer off');
            onDone();
          }}
        >
          Turn off timer
        </MenuItem>
      )}
    </>
  );
}

/** Android's LyricsOffsetSheet as a subpage of the player's three-dot menu. */
function LyricsOffsetChoices({ onBack }: { onBack: () => void }) {
  const offsetMs = useLyricsSettings((s) => s.offsetMs);
  const setOffsetMs = useLyricsSettings((s) => s.setOffsetMs);
  const [dragging, setDragging] = useState(false);

  const fraction =
    (offsetMs - MIN_LYRICS_OFFSET_MS) / (MAX_LYRICS_OFFSET_MS - MIN_LYRICS_OFFSET_MS);

  const updateFromClientX = (clientX: number, rect: DOMRect) => {
    if (rect.width <= 0) return;
    const f = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const raw = MIN_LYRICS_OFFSET_MS + f * (MAX_LYRICS_OFFSET_MS - MIN_LYRICS_OFFSET_MS);
    setOffsetMs(Math.round(raw / LYRICS_OFFSET_STEP_MS) * LYRICS_OFFSET_STEP_MS);
  };

  return (
    <>
      <MenuItem icon={<ChevronLeft size={14} />} onSelect={onBack}>
        Back
      </MenuItem>
      <MenuSeparator />
      <div className="px-2.5 pt-1 pb-2">
        <div className="type-[700_15px/19px] text-primary">Lyrics offset</div>
        <p className="mt-0.5 type-caption-1 text-secondary">Positive values show lyrics later</p>

        <div className="mt-3 rounded-[14px] bg-quinary px-2.5 py-3 text-center">
          <div className="type-[600_21px/26px] tabular-nums text-primary" data-testid="lyrics-offset-readout">
            {formatLyricsOffset(offsetMs)}
          </div>
          <div className="mt-2.5 flex items-center gap-1.5">
            <button
              type="button"
              className="grid size-7 flex-none place-items-center rounded-full text-primary/85 transition-colors hover:bg-quaternary disabled:opacity-25"
              aria-label="Decrease lyrics offset"
              disabled={offsetMs <= MIN_LYRICS_OFFSET_MS}
              onClick={() => setOffsetMs(offsetMs - LYRICS_OFFSET_STEP_MS)}
            >
              <Minus size={14} strokeWidth={2.2} />
            </button>
            <div
              role="slider"
              tabIndex={0}
              aria-label="Lyrics offset"
              aria-valuemin={MIN_LYRICS_OFFSET_MS}
              aria-valuemax={MAX_LYRICS_OFFSET_MS}
              aria-valuenow={offsetMs}
              aria-valuetext={formatLyricsOffset(offsetMs)}
              data-dragging={dragging || undefined}
              className="group/offset flex h-7 flex-1 cursor-pointer touch-none items-center outline-none"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture?.(e.pointerId);
                setDragging(true);
                updateFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
              }}
              onPointerMove={(e) => {
                if (dragging) updateFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
              }}
              onPointerUp={() => setDragging(false)}
              onPointerCancel={() => setDragging(false)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') {
                  e.stopPropagation();
                  e.preventDefault();
                  setOffsetMs(offsetMs - LYRICS_OFFSET_STEP_MS);
                } else if (e.key === 'ArrowRight') {
                  e.stopPropagation();
                  e.preventDefault();
                  setOffsetMs(offsetMs + LYRICS_OFFSET_STEP_MS);
                } else if (e.key === 'Home') {
                  e.stopPropagation();
                  e.preventDefault();
                  setOffsetMs(MIN_LYRICS_OFFSET_MS);
                } else if (e.key === 'End') {
                  e.stopPropagation();
                  e.preventDefault();
                  setOffsetMs(MAX_LYRICS_OFFSET_MS);
                }
              }}
            >
              <div className="relative h-1.5 w-full overflow-hidden rounded-pill bg-quaternary transition-[height] duration-120 ease-out group-hover/offset:h-2.5 group-data-dragging/offset:h-2.5">
                <div
                  className="h-full rounded-pill bg-primary/90"
                  style={{ width: `${Math.max(4, fraction * 100)}%` }}
                />
              </div>
            </div>
            <button
              type="button"
              className="grid size-7 flex-none place-items-center rounded-full text-primary/85 transition-colors hover:bg-quaternary disabled:opacity-25"
              aria-label="Increase lyrics offset"
              disabled={offsetMs >= MAX_LYRICS_OFFSET_MS}
              onClick={() => setOffsetMs(offsetMs + LYRICS_OFFSET_STEP_MS)}
            >
              <Plus size={14} strokeWidth={2.2} />
            </button>
          </div>
        </div>

        <div className="mt-2.5 flex justify-center">
          <button
            type="button"
            disabled={offsetMs === 0}
            className={`rounded-pill px-4 py-1.5 type-caption-1 font-medium transition-colors ${
              offsetMs === 0
                ? 'cursor-default text-primary/35'
                : 'cursor-pointer text-primary/85 hover:bg-quinary'
            }`}
            onClick={() => setOffsetMs(0)}
          >
            Reset
          </button>
        </div>
      </div>
    </>
  );
}

function QuickActionsGroup({ track, signedIn }: { track: Track; signedIn: boolean }) {
  const ownSong = !isAddonKey(track.videoId);
  const status = useLikeStatus(signedIn && ownSong ? track.videoId : null);
  const setLiked = useSetLiked();
  const liked = status.data === 'LIKE';
  const rated = signedIn && ownSong;
  if (!rated) return null;

  return (
    <MenuQuickActions>
      <MenuQuickAction
        icon={liked ? <LikeFilledIcon size={20} /> : <LikeIcon size={20} />}
        label={liked ? 'Liked' : 'Like'}
        active={liked}
        disabled={status.isPending || setLiked.isPending}
        onSelect={() =>
          setLiked.mutate(
            { videoId: track.videoId, liked: !liked },
            { onError: () => toast('Couldn’t update your likes') },
          )
        }
      />
    </MenuQuickActions>
  );
}

/** Formats the copied debug log text for [track], prepending the desktop heading when running in Electron. */
export function formatCopyLogText(track: Track): { text: string; lineCount: number } {
  const np = usePlayer.getState().nowPlaying;
  const ids = new Set([track.videoId, ...(np?.videoId === track.videoId ? (np.aliasVideoIds ?? []) : [])]);
  const lines = useTrackLog.getState().lines.filter((line) => line.about && ids.has(line.about));
  const heading = getDesktopLogHeading();
  const text = [
    ...(heading ? [heading] : []),
    `${track.title} — ${track.artists.map((a) => a.name).join(', ')} (${track.videoId})`,
    ...lines.map((line) => `+${(line.t / 1000).toFixed(3)}s ${line.level.toUpperCase()[0]} ${line.message}`),
  ];
  if (np && np.videoId === track.videoId) {
    text.push('', '— Stats for nerds —');
    const stream = describeStream(np);
    if (stream) text.push(`Stream: ${stream}`);
    if (np.streamInfo) text.push(`Info: ${np.streamInfo}`);
    if (np.format) text.push(`Format: ${np.format}`);
    if (np.loudnessDb != null) text.push(`Loudness: ${np.loudnessDb.toFixed(1)} dB`);
  }
  return { text: text.join('\n'), lineCount: lines.length };
}

/** The phone's Copy log: this track's log lines, then its stats for nerds. */
function copyLog(track: Track) {
  const { text, lineCount } = formatCopyLogText(track);
  void copyText(text, `Copied ${lineCount} log line${lineCount === 1 ? '' : 's'}`);
}

function DownloadedRemoveRow({ track, onClose }: { track: Track; onClose: () => void }) {
  const downloadedPath = useDownloads((s) => s.downloaded[track.videoId]);
  const cloudItem = useCloudDownloadItem(track.videoId);

  if (cloudItem?.status === 'completed') {
    return (
      <MenuItem
        icon={
          <span className="text-primary">
            <DownloadedIcon size={17} />
          </span>
        }
        trailing={<span className="type-caption-1 font-medium text-primary">Remove</span>}
        onSelect={() => {
          onClose();
          void deleteCloudTrackDownload(track.videoId).then(() => toast('Removed local copy'));
        }}
      >
        Remove Download
      </MenuItem>
    );
  }

  if (cloudItem?.status === 'queued' || cloudItem?.status === 'downloading') {
    return (
      <MenuItem
        icon={<DownloadIcon size={17} />}
        trailing={<span className="type-caption-1 font-medium text-secondary">Cancel</span>}
        onSelect={() => {
          onClose();
          void cancelCloudTrackDownload(track.videoId);
        }}
      >
        {cloudItem.status === 'queued' ? 'Queued for download' : 'Downloading…'}
      </MenuItem>
    );
  }

  if (desktop?.cloudDownloads && !track.videoId.startsWith('loc_')) {
    return (
      <MenuItem
        icon={<DownloadIcon size={17} />}
        onSelect={() => {
          onClose();
          void queueCloudTrackDownload(track.videoId)
            .then((rec) => toast(rec ? 'Added to downloads' : 'Unable to queue download'))
            .catch((err) => toast(err instanceof Error ? err.message : 'Download failed'));
        }}
      >
        Download
      </MenuItem>
    );
  }

  if (!downloadedPath) return null;
  return (
    <MenuItem
      icon={
        <span className="text-primary">
          <DownloadedIcon size={17} />
        </span>
      }
      trailing={<span className="type-caption-1 font-medium text-primary">Remove</span>}
      onSelect={() => {
        onClose();
        void removeDownloadedTrack(track.videoId);
      }}
    >
      Downloaded
    </MenuItem>
  );
}

function TrackMenuItems({
  track,
  variant,
  source,
  onClose,
}: {
  track: Track;
  variant: TrackMenuVariant;
  source?: QueueSource | null;
  onClose: () => void;
}) {
  const [view, setView] = useState<'main' | 'playlists' | 'sleep-timer' | 'lyrics-offset' | 'artist'>('main');
  const signedIn = useSignedIn();
  const automix = usePlayer((s) => s.automix);
  const lyricsOffsetMs = useLyricsSettings((s) => s.offsetMs);
  const sleepEndsAt = useSleepTimer((s) => s.endsAt);
  const sleepAfterTrack = useSleepTimer((s) => s.afterTrack);
  const navigate = useNavigate();
  const removeFromPlaylist = useRemoveFromPlaylist();
  const removeFromHistory = useRemoveFromHistory();
  // The same credits the LCD links: a single unlinked byline ("A & B") is split into its names.
  const artistTarget = artistOpenTarget(artistCredits('', track.artists));

  /** Opens a page whose address may need a lookup first; the full player closes as the route changes. */
  const go = (resolve: () => Promise<string>) => {
    onClose();
    resolve()
      .then((href) => {
        useUi.getState().setFullScreen(false);
        navigate(href);
      })
      .catch(() => toast('Couldn’t open that page'));
  };

  if (view === 'playlists') {
    return <PlaylistChoices videoId={track.videoId} onDone={onClose} onBack={() => setView('main')} />;
  }
  if (view === 'sleep-timer') {
    return <SleepTimerChoices onBack={() => setView('main')} onDone={onClose} />;
  }
  if (view === 'lyrics-offset') {
    return <LyricsOffsetChoices onBack={() => setView('main')} />;
  }
  if (view === 'artist' && artistTarget?.pick) {
    return (
      <ArtistChoices
        artists={artistTarget.artists}
        onBack={() => setView('main')}
        onPick={(artist) => go(() => artistPageFor(track.videoId, artist))}
      />
    );
  }

  const { playNext, addToQueue } = usePlayer.getState();
  const nowPlaying = variant === 'now-playing';
  const isAddonTrack = isAddonKey(track.videoId);
  const removal = !nowPlaying && signedIn && !isAddonTrack ? (track.removal ?? null) : null;
  const historyToken =
    !nowPlaying && signedIn && !isAddonTrack && (track.historyToken ?? null) && (!source || source.type === 'library')
      ? track.historyToken!
      : null;
  const showPlaylistGroup = (signedIn && !isAddonTrack) || !!removal;
  const rated = signedIn && !isAddonTrack;
  const artistNames = artistTarget?.artists.map((a) => a.name).join(', ') ?? '';
  const hasRealAlbum = Boolean(
    track.album?.id || (track.album?.name?.trim() && !/^unknown album$/i.test(track.album.name.trim())),
  );
  const hasRealArtist =
    artistTarget !== null &&
    artistTarget.artists.some((a) => a.name.trim() && !/^unknown artist$/i.test(a.name.trim()));
  const showAlbum = !isAddonTrack && hasRealAlbum;
  const showArtist = !isAddonTrack && hasRealArtist;
  const fallbackQuery = [track.title, artistNames].filter(Boolean).join(' ');

  return (
    <>
      <QuickActionsGroup track={track} signedIn={signedIn} />

      {showPlaylistGroup && (
        <>
          <MenuSeparator />
          {signedIn && !isAddonTrack && (
            <MenuItem
              icon={<AddToPlaylistIcon size={17} />}
              trailing={<ChevronRight size={14} />}
              onSelect={() => setView('playlists')}
            >
              Add to playlist
            </MenuItem>
          )}
          {removal && (
            <MenuItem
              icon={<RemoveFromPlaylistIcon size={17} />}
              onSelect={() => {
                onClose();
                removeFromPlaylist.mutate(
                  { playlistId: removal.playlistId, videoId: track.videoId, setVideoId: removal.setVideoId },
                  {
                    onSuccess: () => toast('Removed from playlist'),
                    onError: () => toast('Couldn’t remove it from the playlist'),
                  },
                );
              }}
            >
              Remove from this playlist
            </MenuItem>
          )}
        </>
      )}

      {(rated || showPlaylistGroup) && <MenuSeparator />}
      <MenuItem icon={<PlayNextIcon size={17} />} onSelect={() => (onClose(), playNext([track]), toast('Playing next'))}>
        Play next
      </MenuItem>
      <MenuItem icon={<PlayLastIcon size={17} />} onSelect={() => (onClose(), addToQueue([track]), toast('Added to queue'))}>
        Add to queue
      </MenuItem>
      <DownloadedRemoveRow track={track} onClose={onClose} />
      {historyToken && (
        <MenuItem
          icon={<HistoryIcon size={17} />}
          onSelect={() => {
            onClose();
            removeFromHistory.mutate({ token: historyToken }, {
              onSuccess: () => toast('Removed from history'),
              onError: () => toast('Couldn’t remove it from history'),
            });
          }}
        >
          Remove from history
        </MenuItem>
      )}

      <MenuSeparator />
      {showAlbum && (
        <MenuItem
          icon={<AlbumIcon size={17} />}
          description={track.album?.name ?? null}
          onSelect={() => go(() => albumPageFor(track.videoId, track.album, fallbackQuery))}
        >
          Open album
        </MenuItem>
      )}
      {showArtist && (
        <MenuItem
          icon={<ArtistIcon size={17} />}
          description={artistNames || null}
          onSelect={() => {
            if (!artistTarget) return;
            if (artistTarget.pick) {
              setView('artist');
            } else {
              go(() => artistPageFor(track.videoId, artistTarget.artists[0]!));
            }
          }}
        >
          Open artist
        </MenuItem>
      )}
      <MenuItem icon={<InfoIcon size={17} />} onSelect={() => (onClose(), openSongInfo(track))}>
        Song Info
      </MenuItem>
      {desktop?.metadata && (
        <MenuItem icon={<Tag size={16} />} onSelect={() => (onClose(), openEditTags(track))}>
          Edit Tags
        </MenuItem>
      )}
      {desktop?.library?.remeasureDuration && (
        <MenuItem
          icon={<InfoIcon size={17} />}
          onSelect={() => {
            onClose();
            void desktop?.library?.remeasureDuration?.(track.videoId).then((updated) => {
              if (updated) {
                void queryClient.invalidateQueries({ queryKey: ['music'] });
                toast(`Updated duration (${Math.floor(updated.duration / 60)}:${String(Math.floor(updated.duration % 60)).padStart(2, '0')})`);
              } else {
                toast('Could not re-measure track duration');
              }
            });
          }}
        >
          Fix Duration
        </MenuItem>
      )}
      {desktop?.library?.getAudioFeatures && (
        <MenuItem
          icon={<Activity size={16} />}
          onSelect={() => {
            onClose();
            void (async () => {
              const cached = await desktop?.library?.getAudioFeatures?.(track.videoId).catch(() => null);
              if (cached?.bpm && cached.bpm > 0) {
                toast(`BPM: ${Math.round(cached.bpm)} BPM${cached.musicalKey ? ` · ${cached.musicalKey}` : ''}`);
                return;
              }
              toast(`Analyzing BPM for ${track.title}…`);
              const amHit = await desktop?.audiometa?.resolveTrack?.(track.videoId).catch(() => null);
              if (amHit?.bpm && amHit.bpm > 0) {
                void queryClient.invalidateQueries({ queryKey: ['audio-features', track.videoId] });
                toast(
                  `Detected ${Math.round(amHit.bpm)} BPM${amHit.musicalKey ? ` · ${amHit.musicalKey}` : ''} (Audiometa)`,
                );
                return;
              }
              const { analyzer } = await import('@/playback/automix');
              const artist = track.artists.map((a) => a.name).join(', ');
              const finish = () => {
                const st = analyzer.statusOf(track.videoId);
                if (st === 'done') {
                  const res = analyzer.get(track.videoId);
                  if (res?.bpm && res.bpm > 0) {
                    toast(`Detected ${Math.round(res.bpm)} BPM for ${track.title}`);
                  } else {
                    toast(`Could not detect BPM for ${track.title}`);
                  }
                  return true;
                }
                if (st === 'error') {
                  toast(`BPM analysis failed for ${track.title}`);
                  return true;
                }
                return false;
              };
              const unsub = analyzer.subscribe(() => {
                if (finish()) unsub();
              });
              analyzer.request(track.videoId, { title: track.title, artist }, true);
              if (finish()) unsub();
            })();
          }}
        >
          Analyze BPM
        </MenuItem>
      )}

      {nowPlaying && (
        <>
          <MenuSeparator />
          <MenuItem
            icon={<SlidersIcon size={17} />}
            description={lyricsOffsetMs !== 0 ? formatLyricsOffset(lyricsOffsetMs) : null}
            trailing={<ChevronRight size={14} />}
            onSelect={() => setView('lyrics-offset')}
          >
            Lyrics offset
          </MenuItem>
          <MenuItem
            icon={<SleepTimerIcon size={17} />}
            description={sleepEndsAt !== null ? 'On' : sleepAfterTrack ? 'After this song' : null}
            trailing={<ChevronRight size={14} />}
            onSelect={() => setView('sleep-timer')}
          >
            Sleep timer
          </MenuItem>
          {automix && (
            <MenuItem icon={<AutomixIcon size={17} />} onSelect={() => (onClose(), useUi.getState().setAutomixOverviewOpen(true))}>
              Automix overview
            </MenuItem>
          )}
          <MenuItem icon={<CopyLogIcon size={17} />} onSelect={() => (onClose(), copyLog(track))}>
            Copy log
          </MenuItem>
        </>
      )}
    </>
  );
}

/**
 * The ⋯ button for a track: `'now-playing'` (miniplayer & full-screen player)
 * or `'outside'` (track rows, cards, and search results), matching Android's
 * SongActionsMenu without "Remove from cache".
 */
export function TrackMenu({
  track,
  className,
  placement,
  variant = 'outside',
  source,
  onOpenChange,
}: {
  track: Track;
  className?: string;
  /** Where the menu opens from the button; the player's sit at the bottom of the window. */
  placement?: MenuPlacement;
  /** Now Playing (PlayerBar + FullScreenPlayer) vs Outside Playing Now (rows/cards/search). */
  variant?: TrackMenuVariant;
  /** Optional container context for playlist/history-specific actions. */
  source?: QueueSource | null;
  /** Told when the menu opens and closes; most mounts don't need to know. */
  onOpenChange?: (open: boolean) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const close = useCallback(() => setAnchor(null), []);
  useEffect(() => {
    onOpenChange?.(anchor !== null);
  }, [anchor, onOpenChange]);

  return (
    <>
      <button
        className={className}
        aria-label={`More options for ${track.title}`}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        data-open={anchor !== null || undefined}
        onClick={(event) => {
          event.stopPropagation();
          setAnchor(anchor ? null : event.currentTarget);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <MoreHorizontal size={18} strokeWidth={2} />
      </button>
      {anchor && (
        <Menu
          anchor={anchor}
          placement={placement}
          onClose={close}
          label={track.title}
          panelClassName="w-[252px]"
        >
          <TrackMenuItems track={track} variant={variant} source={source} onClose={close} />
        </Menu>
      )}
    </>
  );
}
