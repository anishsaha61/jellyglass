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
import './player.css';

const HIDE_DELAY_MS = 3500;
const SKIP_SECONDS = 10;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const DOUBLE_TAP_MS = 300;

type MenuKind = 'audio' | 'subtitles' | 'quality' | 'speed';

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

  const ready = query.data && (query.isFetchedAfterMount || query.isError);
  if (ready && query.data) return <PlayerCore item={query.data} />;
  // Offline or server unreachable: prefer cached item data (fresher UserData), else the snapshot saved with the download.
  if ((!online || query.isError) && (query.data ?? offlineItem)) return <PlayerCore item={(query.data ?? offlineItem) as BaseItemDto} />;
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
          <GlassPanel variant="thick" className="vp__error" role="alert">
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

  // Initial selections are computed once per mount (the item query may refetch later).
  const [init] = useState(() => {
    const mediaSourceId = params.get('mediaSourceId') ?? undefined;
    const src = item.MediaSources?.find((s) => s.Id === mediaSourceId) ?? item.MediaSources?.[0];
    return {
      startTicks: computeStartTicks(params.get('t'), item.UserData, item.RunTimeTicks),
      audio: initialAudioIndex(parseIndexParam(params.get('audio')), src),
      sub: initialSubtitleIndex(parseIndexParam(params.get('sub')), src),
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
  });
  const vs = useVideoState(videoRef, ticksToSeconds(item.RunTimeTicks));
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

  const setVolume = useCallback((vol: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = Math.min(1, Math.max(0, vol));
    if (v.volume > 0) v.muted = false;
  }, []);

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (v) v.muted = !v.muted;
  }, []);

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
          const v = videoRef.current;
          if (v) {
            setVolume(v.volume + 0.1);
            showFlash(`Volume ${Math.round(Math.min(1, v.volume) * 100)}%`);
          }
          break;
        }
        case 'ArrowDown': {
          const v = videoRef.current;
          if (v) {
            setVolume(v.volume - 0.1);
            showFlash(`Volume ${Math.round(Math.max(0, v.volume) * 100)}%`);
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
  }, [menu, togglePlay, skip, setVolume, toggleMute, cycleSubtitles, stepRate, pres, poke, showFlash]);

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

  const subtitleOptions: Array<SheetOption<number>> = [
    { value: -1, label: 'Off' },
    ...subs.map((s) => ({
      value: s.Index,
      label: streamLabel(s),
      detail: [s.IsExternal ? 'External' : 'Embedded', subtitleDelivery(s) === 'burn' ? 'burned in (transcodes)' : null, s.IsForced ? 'forced' : null]
        .filter(Boolean)
        .join(' · '),
    })),
  ];
  const audioOptions: Array<SheetOption<number | undefined>> = audios.map((s) => ({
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
                <PlayerButton className="vp__iconbtn" aria-label={vs.muted ? 'Unmute' : 'Mute'} onClick={toggleMute}>
                  {vs.muted || vs.volume === 0 ? <MuteGlyph /> : <VolumeGlyph />}
                </PlayerButton>
                <GlassSlider
                  className="vp__volume-slider"
                  aria-label="Volume"
                  min={0}
                  max={100}
                  step={1}
                  value={vs.muted ? 0 : Math.round(vs.volume * 100)}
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
          <GlassPanel variant="thick" className="vp__error" role="alert">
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
