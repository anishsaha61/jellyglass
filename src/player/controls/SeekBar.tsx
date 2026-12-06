// OWNER: video player agent.
// Seek bar with buffered ranges, scrubbing (pointer + keyboard) and a time/thumbnail tooltip.
import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { formatClock } from '@/lib/time';
import { useImageSrc } from '@/hooks/useJellyImage';
import { trickplayFrame, type TrickplayHandle } from './trickplay';

export interface SeekBarProps {
  currentTime: number;
  duration: number;
  buffered: Array<[number, number]>;
  trickplay: TrickplayHandle | null;
  onSeek: (seconds: number) => void;
  /** Called while the user drags (true) / releases (false). */
  onScrubbingChange?: (scrubbing: boolean) => void;
}

const THUMB_DISPLAY_WIDTH = 176;

export function SeekBar({ currentTime, duration, buffered, trickplay, onSeek, onScrubbingChange }: SeekBarProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [hover, setHover] = useState<{ time: number; x: number } | null>(null);
  const draggingRef = useRef(false);

  const timeAt = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el || duration <= 0) return { time: 0, x: 0 };
      const rect = el.getBoundingClientRect();
      const x = Math.min(rect.width, Math.max(0, clientX - rect.left));
      return { time: (x / rect.width) * duration, x };
    },
    [duration],
  );

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (duration <= 0 || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    onScrubbingChange?.(true);
    const t = timeAt(e.clientX);
    setScrubTime(t.time);
    setHover(t);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const t = timeAt(e.clientX);
    if (draggingRef.current) setScrubTime(t.time);
    if (draggingRef.current || e.pointerType === 'mouse') setHover(t);
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>, commit: boolean) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    onScrubbingChange?.(false);
    const t = timeAt(e.clientX);
    if (commit) onSeek(t.time);
    setScrubTime(null);
    if (e.pointerType !== 'mouse') setHover(null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = currentTime - 5;
    else if (e.key === 'ArrowRight') next = currentTime + 5;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = duration - 1;
    else if (e.key === 'PageUp') next = currentTime + 60;
    else if (e.key === 'PageDown') next = currentTime - 60;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    onSeek(Math.min(Math.max(0, next), Math.max(0, duration)));
  };

  const shown = scrubTime ?? currentTime;
  const pct = duration > 0 ? Math.min(100, (shown / duration) * 100) : 0;
  const frame = hover && trickplay ? trickplayFrame(trickplay, hover.time) : null;
  const frameImg = useImageSrc(frame?.url);
  const scale = frame ? THUMB_DISPLAY_WIDTH / frame.width : 1;
  const trackWidth = trackRef.current?.getBoundingClientRect().width ?? 0;
  const tipHalf = frame ? THUMB_DISPLAY_WIDTH / 2 : 32;
  const tipX = hover ? Math.min(Math.max(hover.x, tipHalf), Math.max(tipHalf, trackWidth - tipHalf)) : 0;

  return (
    <div className="vp-seek">
      <span className="vp-seek__time">{formatClock(shown)}</span>
      <div
        ref={trackRef}
        className={`vp-seek__track${scrubTime !== null ? ' is-scrubbing' : ''}`}
        role="slider"
        tabIndex={0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={`${formatClock(shown)} of ${formatClock(duration)}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => endDrag(e, true)}
        onPointerCancel={(e) => endDrag(e, false)}
        onPointerLeave={(e) => {
          if (!draggingRef.current && e.pointerType === 'mouse') setHover(null);
        }}
        onKeyDown={onKeyDown}
      >
        <div className="vp-seek__rail">
          {duration > 0
            ? buffered.map(([s, e2], i) => (
                <div
                  key={i}
                  className="vp-seek__buffered"
                  style={{ left: `${(s / duration) * 100}%`, width: `${Math.max(0, ((e2 - s) / duration) * 100)}%` }}
                />
              ))
            : null}
          <div className="vp-seek__fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="vp-seek__thumb" style={{ left: `${pct}%` }} />
        {hover ? (
          <div className="vp-seek__tip" style={{ left: `${tipX}px` }} aria-hidden="true">
            {frame ? (
              <div
                className="vp-seek__frame"
                style={{
                  width: frame.width * scale,
                  height: frame.height * scale,
                  backgroundImage: frameImg.src ? `url("${frameImg.src}")` : undefined,
                  backgroundPosition: `-${frame.x * scale}px -${frame.y * scale}px`,
                  backgroundSize: `${frame.sheetWidth * scale}px ${frame.sheetHeight * scale}px`,
                }}
              />
            ) : null}
            <span className="vp-seek__tiptime">{formatClock(hover.time)}</span>
          </div>
        ) : null}
      </div>
      <span className="vp-seek__time vp-seek__time--end">-{formatClock(Math.max(0, duration - shown))}</span>
    </div>
  );
}
