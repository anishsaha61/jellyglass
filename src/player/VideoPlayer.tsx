// OWNER: video player agent.
// Full-screen video player route (/watch/:id, outside the Shell).
// Query params: ?t=<ticks> start position, ?audio=<streamIndex>, ?sub=<streamIndex|-1>, ?mediaSourceId=<id>.
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { GlassButton, GlassFloat, GlassPanel, GlassSlider } from '@/components/glass';
import { PlayerButton } from './controls/PlayerButton';
import { cx } from '@/lib/cx';
import { qk } from '@/lib/queryClient';
import { formatTicksClock, ticksToSeconds } from '@/lib/time';
import { useApi } from '@/store/auth';
import { useDownloadRecord, useDownloadStore } from '@/offline/downloads';
import { addSidecars, buildSidecars, rememberedChoice, retrySidecar, trackOptions, type TrackOption } from '@/offline/sidecars';
import { useOnlineStatus } from '@/offline/useOnlineStatus';
import {
  AirPlayGlyph,
  AudioGlyph,
  BackGlyph,
  Back10Glyph,
  ExitFullscreenGlyph,
  Fwd10Glyph,
  FullscreenGlyph,
  MuteGlyph,
  NextGlyph,
  PauseGlyph,
  PipGlyph,
  PlayGlyph,
  QualityGlyph,
  SpeedGlyph,
  SubtitlesGlyph,
  VolumeGlyph,
} from './controls/icons';
import { OptionSheet, type SheetOption } from './controls/OptionSheet';
import { SeekBar } from './controls/SeekBar';
import { useTrickplay } from './controls/trickplay';
import { UpNext } from './controls/UpNext';
import { useVideoState } from './controls/useVideoState';
import { useAudioOutput } from './controls/useAudioOutput';
import { usePresentation } from './presentation';
import {
  QUALITY_OPTIONS_MBPS,
  audioStreams,
  computeStartTicks,
  formatMbps,
  initialAudioIndex,
  initialSubtitleIndex,
  isPlayableLocalCopy,
  parseIndexParam,
  streamLabel,
  subtitleDelivery,
  subtitleStreams,
} from './streamPlan';
import { useImageSrc } from '@/hooks/useJellyImage';
import { displayTitle, pauseMusicPlayer, useMediaSession, useWakeLock } from './useMediaIntegrations';
import { usePlaybackSession } from './usePlaybackSession';
import { isVideoItem, useExternalActions } from '@/external/useExternalActions';
import { playerDef } from '@/external/intent';
import { getExternalPrefs } from '@/external/prefs';
import { ExternalIcon } from '@/external/icons';
import './player.css';

const HIDE_DELAY_MS = 3500;
const SKIP_SECONDS = 10;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const DOUBLE_TAP_MS = 300;

type MenuKind = 'audio' | 'subtitles' | 'quality' | 'speed' | 'more';
type MoreAction = 'external' | 'copy' | 'save';

export default function VideoPlayer() {
  const { id } = useParams();
  const location = useLocation();
  if (!id) return <Navigate to="/" replace />;
  // Remount for every item/params change so each playback session starts clean.
  return <PlayerLoader key={`${id}${location.search}`} itemId={id} />;
}

function useGoBack(itemId: string) {
  const navigate = useNavigate();
  return useCallback(() => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate(`/item/${itemId}`, { replace: true });
  }, [navigate, itemId]);
}

function PlayerLoader({ itemId }: { itemId: string }) {
  const client = useApi();
  const goBack = useGoBack(itemId);
  // Downloaded copy: lets the player open without the server (the item query is skipped while offline).
  const online = useOnlineStatus();
  const record = useDownloadRecord(itemId);
  const downloadsReady = useDownloadStore((s) => s.ready);
  useEffect(() => {
    void useDownloadStore.getState().hydrate();
  }, []);
  const query = useQuery({
    queryKey: qk.item(itemId),
    queryFn: ({ signal }) => client.getItem(itemId, signal),
    // Always refetch: the resume position must be fresh.
    staleTime: 0,
    // Offline there is no server to ask: use cached data or the downloaded snapshot instead.
    enabled: online && navigator.onLine !== false,
  });
  const offlineItem = isPlayableLocalCopy(record) ? record?.item : undefined;

  // Once the player runs it stays mounted: the network coming back (query refetching) must not restart the film.
  const shownRef = useRef<BaseItemDto | null>(null);
  const ready = query.data && (query.isFetchedAfterMount || query.isError);
  // Offline or server unreachable: prefer cached item data (fresher UserData), else the snapshot saved with the download.
  const coreItem =
    ready && query.data ? query.data : (!online || query.isError) && (query.data ?? offlineItem) ? ((query.data ?? offlineItem) as BaseItemDto) : shownRef.current;
  if (coreItem) {
    shownRef.current = coreItem;
    return <PlayerCore item={coreItem} />;
  }
  const waitingForDownloads = (!online || query.isError) && !downloadsReady;

  return (
    <div className="vp vp--controls">
      <div className="vp__top">
        <PlayerButton float className="vp__iconbtn vp__fab" aria-label="Back" onClick={goBack}>
          <BackGlyph />
        </PlayerButton>
      </div>
      {(query.isError || !online) && !query.data && !waitingForDownloads ? (
        <div className="vp__overlay">
          <GlassPanel variant="thick" dark className="vp__error" role="alert">
            <p className="vp__error-title">Could not load this video</p>
            <p className="vp__error-msg">
              {!online ? 'You are offline and this video is not downloaded.' : query.error instanceof Error ? query.error.message : 'Unknown error'}
            </p>
            <div className="vp__error-actions">
              <GlassButton variant="primary" onClick={() => void (online ? query.refetch() : undefined)}>
                Retry
              </GlassButton>
              <GlassButton onClick={goBack}>Back</GlassButton>
            </div>
          </GlassPanel>
        </div>
      ) : (
        <div className="vp__spinner" role="status" aria-label="Loading" />
      )}
    </div>
  );
}

/** Short message about a track switch (why it failed / what plays instead). Disappears after a few seconds. */
function Toast({ notice, onClose }: { notice: { text: string; kind: 'info' | 'error' }; onClose: () => void }) {
  useEffect(() => {
    const t = window.setTimeout(onClose, notice.kind === 'error' ? 7000 : 5000);
    return () => window.clearTimeout(t);
  }, [notice, onClose]);
  return (
    <div className={cx('vp__toast glass-float glass-float--dark', notice.kind === 'error' && 'vp__toast--error')} role={notice.kind === 'error' ? 'alert' : 'status'}>
      <span>{notice.text}</span>
      <button type="button" onClick={onClose} aria-label="Dismiss">
        OK
      </button>
    </div>
  );
}

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName);
}

function PlayerCore({ item }: { item: BaseItemDto }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const goBack = useGoBack(item.Id);
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLTrackElement>(null);
  /** Hidden <audio> for a downloaded sidecar audio track (offline track switching, see sidecarSync.ts). */
  const audioRef = useRef<HTMLAudioElement>(null);
  const record = useDownloadRecord(item.Id);

  // Initial selections are computed once per mount (the item query may refetch later).
  const [init] = useState(() => {
    const mediaSourceId = params.get('mediaSourceId') ?? undefined;
    const src = item.MediaSources?.find((s) => s.Id === mediaSourceId) ?? item.MediaSources?.[0];
    // A downloaded item resumes with the track the user picked last time it played (offline sidecar or not).
    const downloaded = useDownloadStore.getState().records[item.Id]?.status === 'done';
    const remembered = downloaded ? rememberedChoice(item.Id) : {};
    const audioParam = parseIndexParam(params.get('audio')) ?? remembered.audio;
    const subParam = parseIndexParam(params.get('sub')) ?? remembered.sub;
    return {
      startTicks: computeStartTicks(params.get('t'), item.UserData, item.RunTimeTicks),
      audio: initialAudioIndex(audioParam, src),
      sub: initialSubtitleIndex(subParam, src),
      fallbackSource: src,
      mediaSourceId,
    };
  });

  const session = usePlaybackSession({
    itemId: item.Id,
    videoRef,
    enabled: true,
    initialStartTicks: init.startTicks,
    initialAudioIndex: init.audio,
    initialSubtitleIndex: init.sub,
    mediaSourceId: init.mediaSourceId,
    fallbackSource: init.fallbackSource,
    audioRef,
  });
  const vs = useVideoState(videoRef, ticksToSeconds(item.RunTimeTicks));
  // Volume / mute act on whatever is audible: the <video>, or the sidecar <audio> while the video is muted for it.
  const output = useAudioOutput(videoRef, audioRef, session.sidecarAudio);
  const pres = usePresentation(containerRef, videoRef);
  const online = useOnlineStatus();
  // Trickplay and episode lookups need the server: skip them offline and when playing the local copy.
  const serverReachable = online && navigator.onLine !== false && !session.offline;
  const trickplay = useTrickplay(item.Id, session.source?.Id, serverReachable);
  useWakeLock(videoRef);

  // ----- adjacent episodes ------------------------------------------------------
  const seriesId = item.Type === 'Episode' ? item.SeriesId : undefined;
  const episodesQ = useQuery({
    queryKey: qk.episodes(seriesId ?? '', undefined),
    queryFn: ({ signal }) => api.getEpisodes(seriesId as string, {}, signal),
    enabled: Boolean(seriesId) && serverReachable,
    staleTime: 5 * 60_000,
  });
  const { prevEpisode, nextEpisode } = useMemo(() => {
    const list = (episodesQ.data?.Items ?? []).filter((e) => e.LocationType !== 'Virtual');
    const i = list.findIndex((e) => e.Id === item.Id);
    return { prevEpisode: i > 0 ? list[i - 1] : undefined, nextEpisode: i >= 0 ? list[i + 1] : undefined };
  }, [episodesQ.data, item.Id]);

  const playItem = useCallback((target: BaseItemDto) => navigate(`/watch/${target.Id}`, { replace: true }), [navigate]);

  useMediaSession(videoRef, item, {
    onPrevious: prevEpisode ? () => playItem(prevEpisode) : undefined,
    onNext: nextEpisode ? () => playItem(nextEpisode) : undefined,
  });

  // ----- music player: pause when video starts --------------------------------------
  useEffect(() => {
    pauseMusicPlayer();
    const v = videoRef.current;
    const onPlay = () => pauseMusicPlayer();
    v?.addEventListener('play', onPlay);
    return () => v?.removeEventListener('play', onPlay);
  }, []);

  // ----- ended -> mark played + Up Next -------------------------------------------------
  const [upNext, setUpNext] = useState<BaseItemDto | null>(null);
  const nextEpisodeRef = useRef(nextEpisode);
  nextEpisodeRef.current = nextEpisode;
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    let cancelled = false;
    const onEnded = async () => {
      api.markPlayed(item.Id).catch(() => undefined);
      if (!seriesId) return;
      let next = nextEpisodeRef.current;
      if (!next) {
        try {
          const res = await api.getNextUp({ seriesId, limit: 2 });
          next = res.Items.find((e) => e.Id !== item.Id);
        } catch {
          /* ignore */
        }
      }
      if (!cancelled && next) setUpNext(next);
    };
    v.addEventListener('ended', onEnded);
    return () => {
      cancelled = true;
      v.removeEventListener('ended', onEnded);
    };
  }, [item.Id, seriesId]);

  // ----- controls visibility ---------------------------------------------------------
  const [menu, setMenu] = useState<MenuKind | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [idleHidden, setIdleHidden] = useState(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const pinned = vs.paused || menu !== null || scrubbing || session.phase !== 'ready' || upNext !== null;

  const poke = useCallback(() => {
    setIdleHidden(false);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setIdleHidden(true), HIDE_DELAY_MS);
  }, []);
  useEffect(() => {
    if (!pinned) poke();
  }, [pinned, poke]);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);
  const showControls = pinned || !idleHidden;

  // ----- actions ------------------------------------------------------------------------
  const [flash, setFlash] = useState<{ key: number; text: string; side?: 'left' | 'right' } | null>(null);
  const flashTimer = useRef<number | undefined>(undefined);
  const showFlash = useCallback((text: string, side?: 'left' | 'right') => {
    window.clearTimeout(flashTimer.current);
    setFlash({ key: Date.now(), text, side });
    flashTimer.current = window.setTimeout(() => setFlash(null), 650);
  }, []);
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused || v.ended) void v.play().catch(() => undefined);
    else v.pause();
  }, []);

  const seekTo = useCallback((t: number) => {
    const v = videoRef.current;
    if (!v) return;
    const max = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : ticksToSeconds(item.RunTimeTicks);
    v.currentTime = Math.min(Math.max(0, t), Math.max(0, max - 0.25));
  }, [item.RunTimeTicks]);

  const skip = useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      seekTo(v.currentTime + delta);
      showFlash(`${delta > 0 ? '+' : '−'}${Math.abs(delta)}s`, delta > 0 ? 'right' : 'left');
    },
    [seekTo, showFlash],
  );

  const setVolume = output.setVolume;
  const toggleMute = output.toggleMute;

  const setRate = useCallback(
    (r: number) => {
      const v = videoRef.current;
      if (!v) return;
      v.playbackRate = r;
      showFlash(`${r}×`);
    },
    [showFlash],
  );

  const stepRate = useCallback(
    (dir: 1 | -1) => {
      const v = videoRef.current;
      if (!v) return;
      const i = SPEEDS.findIndex((s) => Math.abs(s - v.playbackRate) < 0.01);
      const next = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, (i < 0 ? 2 : i) + dir))];
      if (next !== undefined) setRate(next);
    },
    [setRate],
  );

  const subs = useMemo(() => subtitleStreams(session.source ?? init.fallbackSource), [session.source, init.fallbackSource]);
  const audios = useMemo(() => audioStreams(session.source ?? init.fallbackSource), [session.source, init.fallbackSource]);
  const lastSubRef = useRef<number | null>(null);
  const cycleSubtitles = useCallback(() => {
    if (session.subtitleIndex >= 0) {
      lastSubRef.current = session.subtitleIndex;
      session.setSubtitle(-1);
      showFlash('Subtitles off');
    } else {
      const target = lastSubRef.current ?? subs.find((s) => subtitleDelivery(s) === 'external')?.Index ?? subs[0]?.Index;
      if (target !== undefined) {
        session.setSubtitle(target);
        showFlash('Subtitles on');
      }
    }
  }, [session, subs, showFlash]);

  // ----- subtitle <track> mode --------------------------------------------------------
  const subtitleTrack = session.subtitleTrack;
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const own = trackRef.current?.track ?? null;
    for (let i = 0; i < v.textTracks.length; i++) {
      const t = v.textTracks[i];
      if (t) t.mode = own && t === own ? 'showing' : 'disabled';
    }
  }, [subtitleTrack]);

  // ----- keyboard ----------------------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      if (menu) return; // the sheet owns the keyboard (Escape closes it)
      const onButton = e.target instanceof HTMLButtonElement;
      let handled = true;
      switch (e.key) {
        case ' ':
        case 'Spacebar':
          if (onButton) return;
          togglePlay();
          break;
        case 'k':
        case 'K':
          togglePlay();
          break;
        case 'j':
        case 'J':
          skip(-SKIP_SECONDS);
          break;
        case 'l':
        case 'L':
          skip(SKIP_SECONDS);
          break;
        case 'ArrowLeft':
          skip(-SKIP_SECONDS);
          break;
        case 'ArrowRight':
          skip(SKIP_SECONDS);
          break;
        case 'ArrowUp': {
          const el = output.element();
          if (el) {
            setVolume(el.volume + 0.1);
            showFlash(`Volume ${Math.round(Math.min(1, el.volume) * 100)}%`);
          }
          break;
        }
        case 'ArrowDown': {
          const el = output.element();
          if (el) {
            setVolume(el.volume - 0.1);
            showFlash(`Volume ${Math.round(Math.max(0, el.volume) * 100)}%`);
          }
          break;
        }
        case 'f':
        case 'F':
          void pres.toggleFullscreen();
          break;
        case 'm':
        case 'M':
          toggleMute();
          break;
        case 'c':
        case 'C':
          cycleSubtitles();
          break;
        case '<':
          stepRate(-1);
          break;
        case '>':
          stepRate(1);
          break;
        default:
          handled = false;
      }
      if (handled) {
        e.preventDefault();
        poke();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu, togglePlay, skip, setVolume, toggleMute, cycleSubtitles, stepRate, pres, poke, showFlash, output]);

  // ----- tap / click surface ---------------------------------------------------------------
  const lastTap = useRef<{ t: number; zone: 'left' | 'center' | 'right'; skipped: boolean } | null>(null);
  const singleTapTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(singleTapTimer.current), []);

  const onSurfacePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const zone: 'left' | 'center' | 'right' = x < rect.width / 3 ? 'left' : x > (rect.width * 2) / 3 ? 'right' : 'center';
    const now = performance.now();
    const isTouch = e.pointerType !== 'mouse';
    const prev = lastTap.current;
    const windowMs = prev?.skipped ? DOUBLE_TAP_MS + 300 : DOUBLE_TAP_MS;

    if (prev && now - prev.t < windowMs && prev.zone === zone) {
      window.clearTimeout(singleTapTimer.current);
      if (isTouch && zone !== 'center') {
        skip(zone === 'left' ? -SKIP_SECONDS : SKIP_SECONDS);
        lastTap.current = { t: now, zone, skipped: true };
      } else {
        void pres.toggleFullscreen();
        lastTap.current = null;
      }
      return;
    }
    lastTap.current = { t: now, zone, skipped: false };
    window.clearTimeout(singleTapTimer.current);
    singleTapTimer.current = window.setTimeout(() => {
      if (isTouch) {
        // Tap toggles the controls on touch devices.
        if (showControls && !pinned) {
          window.clearTimeout(hideTimer.current);
          setIdleHidden(true);
        } else poke();
      } else {
        togglePlay();
        poke();
      }
    }, DOUBLE_TAP_MS);
  };

  // ----- derived UI data ----------------------------------------------------------------------
  const { title, subtitle } = displayTitle(item);
  const backdrop =
    api.imageUrl(item, 'Backdrop', { maxWidth: 1920 }) ??
    (item.ParentBackdropItemId && item.ParentBackdropImageTags?.[0]
      ? api.imageUrlById(item.ParentBackdropItemId, 'Backdrop', { maxWidth: 1920 }, item.ParentBackdropImageTags[0])
      : undefined);
  const posterImg = useImageSrc(backdrop);
  const finePointer = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia?.('(hover: hover) and (pointer: fine)').matches,
    [],
  );
  const busy = session.phase === 'loading' || (session.phase === 'ready' && vs.waiting && !vs.paused);
  const methodLabel =
    session.method === 'DirectPlay' ? 'Direct play' : session.method === 'DirectStream' ? 'Direct stream' : session.method === 'Transcode' ? 'Transcoding' : '';

  // ----- offline track states (playing the download: what is in the file / downloaded / missing) -----------------
  const offlineTracks = useMemo(() => {
    if (!session.offline || !record) return null;
    const t = trackOptions(record.item, { variant: record.variant, embeddedAudioIndex: session.embeddedAudioIndex ?? record.embeddedAudioIndex, sidecars: record.sidecars });
    // Safari (audioTracks): every embedded track of the original file is switchable in place.
    if (session.canSwitchEmbedded && record.variant !== 'compatible') t.audio = t.audio.map((o) => (o.state === 'missing' ? { ...o, state: 'embedded', note: 'In the video file' } : o));
    return t;
  }, [session.offline, session.embeddedAudioIndex, session.canSwitchEmbedded, record]);
  const serverOnline = online && navigator.onLine !== false;
  const addTrack = useCallback(
    (o: TrackOption) => {
      if (!record) return;
      if (o.state === 'error') void retrySidecar(item.Id, o.sidecar!.key);
      else void addSidecars(item.Id, buildSidecars(record.item, [{ kind: o.kind, index: o.index }]));
    },
    [record, item.Id],
  );
  const trackDetail = (o: TrackOption, extra?: string): Pick<SheetOption<number>, 'detail' | 'disabled' | 'action'> => {
    const pct = o.sidecar && o.sidecar.estimatedBytes ? Math.round(Math.min(0.99, (o.sidecar.size || 0) / o.sidecar.estimatedBytes) * 100) : null;
    const extraText = extra ? ` · ${extra}` : '';
    switch (o.state) {
      case 'embedded':
        return { detail: `Available offline · in the video file${extraText}` };
      case 'done':
        return { detail: `Available offline · downloaded track${extraText}` };
      case 'queued':
      case 'downloading':
        return serverOnline
          ? { detail: `Downloading${o.state === 'downloading' && pct !== null ? ` ${pct}%` : ''} · plays from the server for now${extraText}` }
          : { detail: `Not downloaded yet (download paused while offline)${extraText}`, disabled: true };
      case 'error':
        return serverOnline
          ? { detail: `Download failed${o.sidecar?.error ? `: ${o.sidecar.error}` : ''} · plays from the server`, action: { label: 'Retry', onClick: () => addTrack(o) } }
          : { detail: `Download failed${o.sidecar?.error ? `: ${o.sidecar.error}` : ''}. Retry while online.`, disabled: true };
      case 'unsupported':
        return serverOnline ? { detail: 'Image subtitles · burned in by the server (streams)' } : { detail: 'Image subtitles: need the server, not available offline', disabled: true };
      default:
        return serverOnline
          ? { detail: `Not downloaded · plays from the server${extraText}`, action: { label: 'Download', onClick: () => addTrack(o) } }
          : { detail: `Not downloaded — add it while online${extraText}`, disabled: true };
    }
  };

  const subtitleOptions: Array<SheetOption<number>> = offlineTracks
    ? [
        { value: -1, label: 'Off' },
        ...offlineTracks.subtitles.map((o) => ({
          value: o.index,
          label: o.label,
          badge: session.subtitleIndex === o.index ? 'Showing' : undefined,
          ...trackDetail(o),
        })),
      ]
    : [
        { value: -1, label: 'Off' },
        ...subs.map((s) => ({
          value: s.Index,
          label: streamLabel(s),
          detail: [s.IsExternal ? 'External' : 'Embedded', subtitleDelivery(s) === 'burn' ? 'burned in (transcodes)' : null, s.IsForced ? 'forced' : null]
            .filter(Boolean)
            .join(' · '),
        })),
      ];
  const audioOptions: Array<SheetOption<number | undefined>> = offlineTracks
    ? offlineTracks.audio.map((o) => ({
        value: o.index,
        label: o.label,
        badge: session.audioIndex === o.index ? 'Playing' : undefined,
        ...trackDetail(o, o.state === 'embedded' && record?.variant === 'compatible' ? 'converted copy' : o.channels ? `${o.channels} ch` : undefined),
      }))
    : audios.map((s) => ({
        value: s.Index,
        label: streamLabel(s),
        detail: s.Channels ? `${s.Channels} ch` : undefined,
      }));
  const sourceMbps = session.source?.Bitrate ? session.source.Bitrate / 1_000_000 : null;
  const qualityOptions: Array<SheetOption<number | null>> = QUALITY_OPTIONS_MBPS.filter(
    (m) => m === null || sourceMbps === null || m <= sourceMbps * 1.2,
  ).map((m) => ({
    value: m,
    label: formatMbps(m),
    detail: m === null ? [methodLabel, sourceMbps ? `source ${sourceMbps.toFixed(1)} Mbps` : null].filter(Boolean).join(' · ') : undefined,
  }));
  const speedOptions: Array<SheetOption<number>> = SPEEDS.map((s) => ({ value: s, label: s === 1 ? 'Normal' : `${s}×` }));

  // ----- external player / save to phone (src/external) ----------------------------------------
  const ext = useExternalActions(item);
  const canExternal = serverReachable && isVideoItem(item);
  const openExternal = useCallback(() => {
    const v = videoRef.current;
    const wasPlaying = !!v && !v.paused && !v.ended;
    void ext.openExternal({
      positionMs: Math.floor(session.currentPosTicks() / 10_000),
      // Pause first: the external app plays the same file, so the in-app audio must not keep running underneath.
      beforeLaunch: () => v?.pause(),
      onNoHandler: () => {
        if (wasPlaying) void v?.play().catch(() => undefined);
      },
    });
  }, [ext, session]);
  const moreOptions: Array<SheetOption<MoreAction>> = [
    {
      value: 'external',
      label: 'Open in external player',
      detail: `Original file in ${getExternalPrefs().player === 'ask' ? 'the app you choose' : playerDef(getExternalPrefs().player).short}${getExternalPrefs().passPosition ? `, from ${formatTicksClock(session.currentPosTicks())}` : ''}`,
    },
    { value: 'copy', label: 'Copy stream link', detail: 'Contains your login token' },
    { value: 'save', label: 'Save to phone (browser download)', detail: "Goes to the phone's Downloads folder; not tracked in Jellyglass" },
  ];
  const onMore = (a: MoreAction) => {
    // After the sheet has closed (it pops its own history entry): a navigation to intent: must not race history.back().
    window.setTimeout(() => {
      if (a === 'external') openExternal();
      else if (a === 'copy') void ext.copyStreamLink();
      else void ext.saveToPhone();
    }, 350);
  };

  const progressDuration = vs.duration > 0 ? vs.duration : ticksToSeconds(item.RunTimeTicks);

  return (
    <div
      ref={containerRef}
      className={cx('vp', showControls ? 'vp--controls' : 'vp--idle', pres.isFullscreen && 'vp--fullscreen')}
      onPointerMove={(e) => {
        if (e.pointerType === 'mouse') poke();
      }}
    >
      <video
        ref={videoRef}
        className="vp__video"
        playsInline
        preload="auto"
        crossOrigin="anonymous"
        controls={false}
        controlsList="nodownload"
        poster={posterImg.src}
        x-webkit-airplay="allow"
        aria-label={title}
      >
        {subtitleTrack ? (
          <track
            key={subtitleTrack.src}
            ref={trackRef}
            kind="subtitles"
            src={subtitleTrack.src}
            srcLang={subtitleTrack.lang}
            label={subtitleTrack.label}
            default
            onLoad={(e) => {
              e.currentTarget.track.mode = 'showing';
            }}
          />
        ) : null}
      </video>
      {/* Sidecar audio track (downloaded separately): plays in sync with the muted <video>. */}
      <audio ref={audioRef} className="vp__sidecar" preload="auto" aria-hidden="true" />

      <div className="vp__surface" onPointerUp={onSurfacePointerUp} aria-hidden="true" />

      {busy ? <div className="vp__spinner" role="status" aria-label="Buffering" /> : null}

      {flash ? (
        <div key={flash.key} className={cx('vp__flash', flash.side && `vp__flash--${flash.side}`)} aria-hidden="true">
          {flash.text}
        </div>
      ) : null}

      {/* Top bar */}
      <div className="vp__top">
        <PlayerButton float active={showControls} className="vp__iconbtn vp__fab" aria-label="Back" onClick={goBack}>
          <BackGlyph />
        </PlayerButton>
        <div className="vp__titles">
          <div className="vp__title">{title}</div>
          {subtitle ? <div className="vp__subtitle">{subtitle}</div> : null}
        </div>
        {session.offline ? (
          <span className="vp__offline-chip glass-float glass-float--dark" role="status">
            Playing offline
          </span>
        ) : null}
      </div>
      {session.localWarning ? (
        <div className="vp__local-warning glass-float glass-float--dark" role="alert">
          <span>{session.localWarning}</span>
          <span className="vp__local-warning-hint">Online playback converts it. Or download a compatible copy: Downloads &gt; Details.</span>
          <span className="vp__local-warning-actions">
            <button type="button" onClick={() => navigate(`/downloads?item=${item.Id}`)}>
              Details
            </button>
            <button type="button" aria-label="Dismiss" onClick={session.dismissLocalWarning}>
              OK
            </button>
          </span>
        </div>
      ) : null}

      {session.notice ? <Toast key={session.notice.id} notice={session.notice} onClose={session.dismissNotice} /> : null}

      {/* Center transport */}
      {session.phase === 'ready' && !busy ? (
        <GlassFloat dark active={showControls} className="vp__center">
          <PlayerButton bubble className="vp__iconbtn vp__iconbtn--md" aria-label={`Back ${SKIP_SECONDS} seconds`} onClick={() => skip(-SKIP_SECONDS)}>
            <Back10Glyph />
          </PlayerButton>
          <PlayerButton accent className="vp__iconbtn vp__iconbtn--lg" aria-label={vs.paused ? 'Play' : 'Pause'} onClick={togglePlay}>
            {vs.paused ? <PlayGlyph /> : <PauseGlyph />}
          </PlayerButton>
          <PlayerButton bubble className="vp__iconbtn vp__iconbtn--md" aria-label={`Forward ${SKIP_SECONDS} seconds`} onClick={() => skip(SKIP_SECONDS)}>
            <Fwd10Glyph />
          </PlayerButton>
        </GlassFloat>
      ) : null}

      {/* Bottom bar */}
      <GlassFloat dark active={showControls} className="vp__bottom">
        <SeekBar
          currentTime={vs.currentTime}
          duration={progressDuration}
          buffered={vs.buffered}
          trickplay={trickplay}
          onSeek={seekTo}
          onScrubbingChange={setScrubbing}
        />
        <div className="vp__row">
          <div className="vp__group">
            <PlayerButton accent className="vp__iconbtn" aria-label={vs.paused ? 'Play' : 'Pause'} onClick={togglePlay}>
              {vs.paused ? <PlayGlyph /> : <PauseGlyph />}
            </PlayerButton>
            <PlayerButton className="vp__iconbtn vp__hide-sm" aria-label={`Back ${SKIP_SECONDS} seconds`} onClick={() => skip(-SKIP_SECONDS)}>
              <Back10Glyph />
            </PlayerButton>
            <PlayerButton className="vp__iconbtn vp__hide-sm" aria-label={`Forward ${SKIP_SECONDS} seconds`} onClick={() => skip(SKIP_SECONDS)}>
              <Fwd10Glyph />
            </PlayerButton>
            {finePointer ? (
              <div className="vp__volume">
                <PlayerButton className="vp__iconbtn" aria-label={output.muted ? 'Unmute' : 'Mute'} onClick={toggleMute}>
                  {output.muted || output.volume === 0 ? <MuteGlyph /> : <VolumeGlyph />}
                </PlayerButton>
                <GlassSlider
                  className="vp__volume-slider"
                  aria-label="Volume"
                  min={0}
                  max={100}
                  step={1}
                  value={output.muted ? 0 : Math.round(output.volume * 100)}
                  onChange={(val) => setVolume(val / 100)}
                />
              </div>
            ) : null}
            {nextEpisode ? (
              <PlayerButton className="vp__iconbtn" aria-label="Next episode" title={nextEpisode.Name} onClick={() => playItem(nextEpisode)}>
                <NextGlyph />
              </PlayerButton>
            ) : null}
          </div>
          <div className="vp__group vp__group--end">
            {methodLabel ? <span className={cx('vp__badge', session.method === 'Transcode' && 'vp__badge--warn')}>{methodLabel}</span> : null}
            <PlayerButton
              bubble={session.subtitleIndex >= 0}
              className={cx('vp__iconbtn', session.subtitleIndex >= 0 && 'is-active')}
              aria-label="Subtitles"
              onClick={() => setMenu('subtitles')}
              disabled={subs.length === 0}
            >
              <SubtitlesGlyph />
            </PlayerButton>
            <PlayerButton className="vp__iconbtn" aria-label="Audio track" onClick={() => setMenu('audio')} disabled={audios.length < 2}>
              <AudioGlyph />
            </PlayerButton>
            <PlayerButton className="vp__iconbtn" aria-label="Quality" onClick={() => setMenu('quality')}>
              <QualityGlyph />
            </PlayerButton>
            <PlayerButton className="vp__iconbtn" aria-label="Playback speed" onClick={() => setMenu('speed')}>
              <SpeedGlyph />
            </PlayerButton>
            {canExternal ? (
              <PlayerButton className="vp__iconbtn" aria-label="Open in external player or save" onClick={() => setMenu('more')}>
                <ExternalIcon width={22} height={22} />
              </PlayerButton>
            ) : null}
            {pres.pipSupported ? (
              <PlayerButton bubble={pres.isPip} className={cx('vp__iconbtn', pres.isPip && 'is-active')} aria-label="Picture in picture" onClick={() => void pres.togglePip()}>
                <PipGlyph />
              </PlayerButton>
            ) : null}
            {pres.airplayAvailable ? (
              <PlayerButton className="vp__iconbtn" aria-label="AirPlay" onClick={pres.showAirplay}>
                <AirPlayGlyph />
              </PlayerButton>
            ) : null}
            <PlayerButton
              
              className="vp__iconbtn"
              aria-label={pres.isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
              onClick={() => void pres.toggleFullscreen()}
            >
              {pres.isFullscreen ? <ExitFullscreenGlyph /> : <FullscreenGlyph />}
            </PlayerButton>
          </div>
        </div>
      </GlassFloat>

      {session.phase === 'error' ? (
        <div className="vp__overlay">
          <GlassPanel variant="thick" dark className="vp__error" role="alert">
            <p className="vp__error-title">Playback failed</p>
            <p className="vp__error-msg">{session.error}</p>
            {session.errorDetails.length ? (
              <ul className="vp__error-details">
                {session.errorDetails.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            ) : null}
            {vs.currentTime > 0 ? <p className="vp__error-msg">Stopped at {formatTicksClock(session.currentPosTicks())}</p> : null}
            <div className="vp__error-actions">
              <GlassButton variant="primary" onClick={session.retry}>
                Retry
              </GlassButton>
              {session.errorDetails.length ? <GlassButton onClick={() => navigate(`/downloads?item=${item.Id}`)}>Download details</GlassButton> : null}
              {canExternal ? (
                <GlassButton onClick={openExternal} aria-label="Open in external player">
                  Open in external player
                </GlassButton>
              ) : null}
              <GlassButton onClick={goBack}>Back</GlassButton>
            </div>
          </GlassPanel>
        </div>
      ) : null}

      {upNext ? (
        <UpNext
          next={upNext}
          lens={!showControls}
          onPlay={() => playItem(upNext)}
          onCancel={() => {
            setUpNext(null);
            poke();
          }}
        />
      ) : null}

      <OptionSheet
        open={menu === 'subtitles'}
        title="Subtitles"
        options={subtitleOptions}
        value={session.subtitleIndex}
        onSelect={(v) => session.setSubtitle(v)}
        onClose={() => setMenu(null)}
      />
      <OptionSheet
        open={menu === 'audio'}
        title="Audio"
        options={audioOptions}
        value={session.audioIndex}
        onSelect={(v) => {
          if (v !== undefined) session.setAudio(v);
        }}
        onClose={() => setMenu(null)}
      />
      <OptionSheet
        open={menu === 'quality'}
        title="Quality"
        options={qualityOptions}
        value={session.maxBitrateMbps}
        onSelect={(v) => session.setQuality(v)}
        onClose={() => setMenu(null)}
      />
      <OptionSheet
        open={menu === 'more'}
        title="More"
        options={moreOptions}
        value={undefined as MoreAction | undefined}
        onSelect={(v) => v && onMore(v)}
        onClose={() => setMenu(null)}
      />
      {ext.toast}
      <OptionSheet
        open={menu === 'speed'}
        title="Playback speed"
        options={speedOptions}
        value={SPEEDS.find((s) => Math.abs(s - vs.rate) < 0.01) ?? 1}
        onSelect={setRate}
        onClose={() => setMenu(null)}
      />
    </div>
  );
}
