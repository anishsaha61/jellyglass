// OWNER: music/offline agent. Rendered by the Shell in its overlay slot above the tab bar.
// Returns null when nothing is playing; while visible it publishes --jg-miniplayer-height on <html>
// (its height plus a small gap) so the Shell pads page content.
import { JellyImg } from '@/components/media/JellyImg';
import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { GlassFloat } from '@/components/glass';
import { useArtwork } from '@/offline/useArtwork';
import { NextGlyph, NoteGlyph, PauseGlyph, PlayGlyph } from './icons';
import { useMusicPlayer } from './useMusicPlayer';
import './music.css';

const NowPlaying = lazy(() => import('./NowPlaying'));

const GAP = 8;

export function MiniPlayer() {
  const current = useMusicPlayer((s) => s.current);
  const playing = useMusicPlayer((s) => s.playing);
  const position = useMusicPlayer((s) => s.position);
  const duration = useMusicPlayer((s) => s.duration);
  const toggle = useMusicPlayer((s) => s.toggle);
  const next = useMusicPlayer((s) => s.next);
  const [open, setOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const art = useArtwork(current, 96);
  const visible = !!current;

  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = ref.current;
    if (!visible || !el) {
      root.style.setProperty('--jg-miniplayer-height', '0px');
      return;
    }
    const apply = () => root.style.setProperty('--jg-miniplayer-height', `${Math.ceil(el.getBoundingClientRect().height) + GAP}px`);
    apply();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(apply) : null;
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      root.style.setProperty('--jg-miniplayer-height', '0px');
    };
  }, [visible]);

  if (!current) return null;

  const artist = current.Artists?.join(', ') || current.AlbumArtist || current.Album || '';
  const pct = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
  const openSheet = () => {
    setEverOpened(true);
    setOpen(true);
  };

  return (
    <>
      <GlassFloat ref={ref} className="miniplayer" data-lens-priority="70" role="region" aria-label="Mini player">
        <button type="button" className="miniplayer__main" onClick={openSheet} aria-label={`Open now playing: ${current.Name ?? 'track'}`}>
          <span className="miniplayer__art">
            {art.src ? <JellyImg src={art.src} alt="" onFail={art.onError} draggable={false} /> : <NoteGlyph width={20} height={20} />}
          </span>
          <span className="miniplayer__text">
            <span className="miniplayer__title">{current.Name ?? 'Unknown track'}</span>
            <span className="miniplayer__artist">{artist}</span>
          </span>
        </button>
        <button type="button" className="music-iconbtn glass-orb glass-press glass-bubble glass-bubble--accent" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
          {playing ? <PauseGlyph width={24} height={24} /> : <PlayGlyph width={24} height={24} />}
        </button>
        <button type="button" className="music-iconbtn glass-orb glass-press" onClick={next} aria-label="Next track">
          <NextGlyph width={22} height={22} />
        </button>
        <span className="miniplayer__progress" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </span>
      </GlassFloat>
      {everOpened ? (
        <Suspense fallback={null}>
          <NowPlaying open={open} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
}
