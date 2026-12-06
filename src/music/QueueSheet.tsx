// OWNER: music/offline agent. Reorderable / removable play queue. Reordering: drag the grip (pointer events, works
// with touch) or focus the grip and press ArrowUp / ArrowDown.
import { JellyImg } from '@/components/media/JellyImg';
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { GlassSheet } from '@/components/glass';
import type { BaseItemDto } from '@/api/types';
import { useArtwork } from '@/offline/useArtwork';
import { CloseGlyph, GripGlyph, NoteGlyph } from './icons';
import { useMusicPlayer } from './useMusicPlayer';
import './music.css';

const ROW = 56; // px, must match .queue__row height in music.css

const keys = new WeakMap<BaseItemDto, string>();
let keySeq = 0;
function keyFor(item: BaseItemDto): string {
  let k = keys.get(item);
  if (!k) {
    k = `q${++keySeq}`;
    keys.set(item, k);
  }
  return k;
}

export interface QueueSheetProps {
  open: boolean;
  onClose: () => void;
}

interface DragState {
  from: number;
  to: number;
  dy: number;
}

function QueueArt({ item }: { item: BaseItemDto }) {
  const art = useArtwork(item, 96);
  return (
    <span className="queue__art">
      {art.src ? <JellyImg src={art.src} alt="" loading="lazy" onFail={art.onError} draggable={false} /> : <NoteGlyph width={18} height={18} />}
    </span>
  );
}

export function QueueSheet({ open, onClose }: QueueSheetProps) {
  const queue = useMusicPlayer((s) => s.queue);
  const index = useMusicPlayer((s) => s.index);
  const playing = useMusicPlayer((s) => s.playing);
  const { playAt, removeAt, reorder, clear } = useMusicPlayer.getState();
  const [drag, setDrag] = useState<DragState | null>(null);
  const startY = useRef(0);

  const onDown = (e: PointerEvent<HTMLButtonElement>, i: number) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    startY.current = e.clientY;
    setDrag({ from: i, to: i, dy: 0 });
  };
  const onMove = (e: PointerEvent<HTMLButtonElement>) => {
    setDrag((d) => {
      if (!d) return d;
      const dy = e.clientY - startY.current;
      const to = Math.max(0, Math.min(queue.length - 1, d.from + Math.round(dy / ROW)));
      return { from: d.from, to, dy };
    });
  };
  const onUp = () => {
    if (drag && drag.from !== drag.to) reorder(drag.from, drag.to);
    setDrag(null);
  };
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    if (e.key === 'ArrowUp' && i > 0) {
      e.preventDefault();
      reorder(i, i - 1);
    } else if (e.key === 'ArrowDown' && i < queue.length - 1) {
      e.preventDefault();
      reorder(i, i + 1);
    }
  };

  const shift = (i: number): number => {
    if (!drag) return 0;
    if (i === drag.from) return drag.dy;
    if (drag.from < drag.to && i > drag.from && i <= drag.to) return -ROW;
    if (drag.from > drag.to && i < drag.from && i >= drag.to) return ROW;
    return 0;
  };

  return createPortal(
    <GlassSheet
      open={open}
      onClose={onClose}
      className="queue"
      aria-label="Play queue"
      title={
        <div className="queue__head">
          <span>Queue ({queue.length})</span>
          <span className="queue__head-actions">
            <button type="button" className="queue__text-btn" onClick={clear} disabled={queue.length <= 1}>
              Clear upcoming
            </button>
            <button type="button" className="music-iconbtn glass-float glass-orb glass-press" onClick={onClose} aria-label="Close queue">
              <CloseGlyph width={20} height={20} />
            </button>
          </span>
        </div>
      }
    >
      {queue.length === 0 ? <p className="jg-muted">The queue is empty.</p> : null}
      <ol className="queue__list">
        {queue.map((t, i) => {
          const dragging = drag?.from === i;
          const current = i === index;
          return (
            <li
              key={keyFor(t)}
              className={`queue__row${current ? ' is-current' : ''}${dragging ? ' is-dragging' : ''}`}
              style={{ transform: `translateY(${shift(i)}px)`, transition: dragging ? 'none' : undefined }}
            >
              <button type="button" className="queue__main" onClick={() => playAt(i)} aria-label={`Play ${t.Name ?? 'track'}`}>
                <QueueArt item={t} />
                <span className="queue__text">
                  <span className="queue__title">{t.Name ?? 'Unknown track'}</span>
                  <span className="queue__artist">
                    {current ? (playing ? 'Playing · ' : 'Paused · ') : ''}
                    {t.Artists?.join(', ') || t.AlbumArtist || ''}
                  </span>
                </span>
              </button>
              <button type="button" className="music-iconbtn" onClick={() => removeAt(i)} aria-label={`Remove ${t.Name ?? 'track'} from queue`}>
                <CloseGlyph width={18} height={18} />
              </button>
              <button
                type="button"
                className="music-iconbtn queue__grip"
                aria-label={`Reorder ${t.Name ?? 'track'}. Use arrow keys or drag.`}
                onPointerDown={(e) => onDown(e, i)}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={() => setDrag(null)}
                onKeyDown={(e) => onKey(e, i)}
              >
                <GripGlyph width={20} height={20} />
              </button>
            </li>
          );
        })}
      </ol>
    </GlassSheet>,
    document.body,
  );
}
