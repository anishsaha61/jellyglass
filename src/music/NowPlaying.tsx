// OWNER: music/offline agent. Full-screen now-playing sheet (opened from the MiniPlayer).
// Portalled to <body>: the Shell overlay is a stacking context below the tab bar, so a sheet rendered inside it
// would sit underneath the tabs.
import { JellyImg } from '@/components/media/JellyImg';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { GlassSheet, GlassSlider } from '@/components/glass';
import { formatClock } from '@/lib/time';
import { cancelDownload, canDownloadItem, removeDownload, useDownloadRecord, useDownloadStore } from '@/offline/downloads';
import { useArtwork } from '@/offline/useArtwork';
import {
  CheckGlyph,
  ChevronDownGlyph,
  DownloadGlyph,
  NextGlyph,
  NoteGlyph,
  PauseGlyph,
  PlayGlyph,
  PrevGlyph,
  QueueGlyph,
  RepeatGlyph,
  RepeatOneGlyph,
  ShuffleGlyph,
  VolumeGlyph,
} from './icons';
import { QueueSheet } from './QueueSheet';
import { useMusicPlayer } from './useMusicPlayer';
import './music.css';

export interface NowPlayingProps {
  open: boolean;
  onClose: () => void;
}

export default function NowPlaying({ open, onClose }: NowPlayingProps) {
  const current = useMusicPlayer((s) => s.current);
  const playing = useMusicPlayer((s) => s.playing);
  const buffering = useMusicPlayer((s) => s.buffering);
  const position = useMusicPlayer((s) => s.position);
  const duration = useMusicPlayer((s) => s.duration);
  const shuffle = useMusicPlayer((s) => s.shuffle);
  const repeat = useMusicPlayer((s) => s.repeat);
  const volume = useMusicPlayer((s) => s.volume);
  const { toggle, next, prev, seek, toggleShuffle, cycleRepeat, setVolume } = useMusicPlayer.getState();
  const [scrub, setScrub] = useState<number | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const art = useArtwork(current, 800);
  const dl = useDownloadRecord(current?.Id);
  const start = useDownloadStore((s) => s.start);

  if (!current) return null;

  const shown = scrub ?? position;
  const max = Math.max(duration, 1);
  const artists = current.ArtistItems?.length
    ? current.ArtistItems
    : (current.Artists ?? []).map((name) => ({ Name: name, Id: '' }));
  const dlBusy = dl?.status === 'downloading' || dl?.status === 'queued';

  const onDownload = () => {
    if (dl?.status === 'done') void removeDownload(current.Id);
    else if (dlBusy) cancelDownload(current.Id);
    else start(current);
  };

  return createPortal(
    <>
      <GlassSheet open={open} onClose={queueOpen ? undefined : onClose} className="np" aria-label="Now playing">
        <div className="np__top">
          <button type="button" className="music-iconbtn glass-float glass-orb glass-press" onClick={onClose} aria-label="Close now playing">
            <ChevronDownGlyph width={26} height={26} />
          </button>
          <span className="np__label">{buffering ? 'Buffering...' : 'Now Playing'}</span>
          <button type="button" className="music-iconbtn glass-float glass-orb glass-press" onClick={() => setQueueOpen(true)} aria-label="Open queue">
            <QueueGlyph width={24} height={24} />
          </button>
        </div>

        <div className="np__art">
          {art.src ? <JellyImg src={art.src} alt={current.Album ? `Album art for ${current.Album}` : ''} onFail={art.onError} draggable={false} /> : <NoteGlyph width={64} height={64} />}
        </div>

        <div className="np__meta">
          <div className="np__title">{current.Name ?? 'Unknown track'}</div>
          <div className="np__sub">
            {artists.map((a, i) => (
              <span key={`${a.Id}-${i}`}>
                {i > 0 ? ', ' : ''}
                {a.Id ? (
                  <Link to={`/item/${a.Id}`} onClick={onClose}>
                    {a.Name}
                  </Link>
                ) : (
                  a.Name
                )}
              </span>
            ))}
            {current.Album && current.AlbumId ? (
              <>
                {artists.length ? ' · ' : ''}
                <Link to={`/item/${current.AlbumId}`} onClick={onClose}>
                  {current.Album}
                </Link>
              </>
            ) : null}
          </div>
        </div>

        <div className="np__seek">
          <GlassSlider
            aria-label="Seek"
            min={0}
            max={max}
            step={0.5}
            value={Math.min(shown, max)}
            onChange={(v) => setScrub(v)}
            onCommit={(v) => {
              seek(v);
              setScrub(null);
            }}
          />
          <div className="np__times">
            <span>{formatClock(shown)}</span>
            <span>{formatClock(duration)}</span>
          </div>
        </div>

        <div className="np__transport glass-float">
          <button type="button" className={`music-iconbtn glass-orb glass-press${shuffle ? ' is-on is-active glass-bubble' : ''}`} onClick={toggleShuffle} aria-label="Shuffle" aria-pressed={shuffle}>
            <ShuffleGlyph width={22} height={22} />
          </button>
          <button type="button" className="music-iconbtn music-iconbtn--lg glass-orb glass-press" onClick={prev} aria-label="Previous track">
            <PrevGlyph width={30} height={30} />
          </button>
          <button type="button" className="np__play glass-orb glass-press glass-bubble glass-bubble--accent" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
            {playing ? <PauseGlyph width={34} height={34} /> : <PlayGlyph width={34} height={34} />}
          </button>
          <button type="button" className="music-iconbtn music-iconbtn--lg glass-orb glass-press" onClick={next} aria-label="Next track">
            <NextGlyph width={30} height={30} />
          </button>
          <button
            type="button"
            className={`music-iconbtn glass-orb glass-press${repeat !== 'off' ? ' is-on is-active glass-bubble' : ''}`}
            onClick={cycleRepeat}
            aria-label={`Repeat: ${repeat}`}
          >
            {repeat === 'one' ? <RepeatOneGlyph width={22} height={22} /> : <RepeatGlyph width={22} height={22} />}
          </button>
        </div>

        <div className="np__footer">
          <label className="np__volume">
            <VolumeGlyph width={18} height={18} />
            <GlassSlider aria-label="Volume" min={0} max={1} step={0.01} value={volume} onChange={setVolume} />
          </label>
          {canDownloadItem(current) ? (
            <button
              type="button"
              className={`np__dl${dl?.status === 'done' ? ' is-on' : ''}`}
              onClick={onDownload}
              aria-label={dl?.status === 'done' ? 'Remove download' : dlBusy ? 'Cancel download' : 'Download for offline'}
            >
              {dl?.status === 'done' ? <CheckGlyph width={18} height={18} /> : <DownloadGlyph width={18} height={18} />}
              <span>{dl?.status === 'done' ? 'Downloaded' : dlBusy ? `${Math.round((dl?.progress ?? 0) * 100)}%` : dl?.status === 'error' ? 'Retry' : 'Download'}</span>
            </button>
          ) : null}
        </div>
      </GlassSheet>
      <QueueSheet open={open && queueOpen} onClose={() => setQueueOpen(false)} />
    </>,
    document.body,
  );
}
