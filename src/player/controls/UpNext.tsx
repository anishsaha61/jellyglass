// OWNER: video player agent.
// "Up Next" card shown when an episode ends: 10 s countdown, play now, cancel.
import { JellyImg } from '@/components/media/JellyImg';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { GlassButton, GlassPanel } from '@/components/glass';
import { NextGlyph } from './icons';

export interface UpNextProps {
  next: BaseItemDto;
  seconds?: number;
  onPlay: () => void;
  onCancel: () => void;
}

export function UpNext({ next, seconds = 10, onPlay, onCancel }: UpNextProps) {
  const [left, setLeft] = useState(seconds);
  // Parent re-renders must not restart the countdown: read the callback through a ref.
  const onPlayRef = useRef(onPlay);
  onPlayRef.current = onPlay;

  useEffect(() => {
    if (left <= 0) {
      onPlayRef.current();
      return;
    }
    const t = window.setTimeout(() => setLeft((l) => l - 1), 1000);
    return () => window.clearTimeout(t);
  }, [left]);

  const img = api.imageUrl(next, 'Primary', { maxWidth: 480 }) ?? api.imageUrl(next, 'Thumb', { maxWidth: 480 });
  const se =
    next.ParentIndexNumber !== undefined && next.IndexNumber !== undefined ? `S${next.ParentIndexNumber}:E${next.IndexNumber}` : '';

  return (
    <GlassPanel variant="thick" className="vp-upnext" role="dialog" aria-label="Up next" aria-live="polite">
      {img ? <JellyImg className="vp-upnext__img" src={img} alt="" /> : null}
      <div className="vp-upnext__body">
        <div className="vp-upnext__eyebrow">Up next in {left}s</div>
        <div className="vp-upnext__title">{[se, next.Name].filter(Boolean).join(' · ')}</div>
        <div className="vp-upnext__actions">
          <GlassButton variant="primary" size="sm" icon={<NextGlyph width={16} height={16} />} onClick={onPlay} autoFocus>
            Play now
          </GlassButton>
          <GlassButton variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </GlassButton>
        </div>
      </div>
      <div className="vp-upnext__progress" style={{ ['--vp-upnext-pct' as string]: `${((seconds - left) / seconds) * 100}%` }} />
    </GlassPanel>
  );
}
