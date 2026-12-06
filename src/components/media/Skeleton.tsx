// OWNER: pages agent. Loading placeholders with shimmer (disabled under reduced motion via CSS).
import type { CSSProperties } from 'react';
import { cx } from '@/lib/cx';
import type { CardShape } from './utils';

export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  return <div className={cx('skeleton', className)} style={style} aria-hidden="true" />;
}

export function SkeletonCard({ shape = 'poster' }: { shape?: CardShape }) {
  return (
    <div className={cx('media-card', `media-card--${shape}`, 'media-card--skeleton')} aria-hidden="true">
      <Skeleton className="media-card__frame" />
      <Skeleton className="skeleton--line" style={{ width: '80%' }} />
      <Skeleton className="skeleton--line" style={{ width: '50%' }} />
    </div>
  );
}

export function SkeletonRow({ shape = 'poster', count = 8 }: { shape?: CardShape; count?: number }) {
  return (
    <div className="row__track row__track--skeleton" role="status" aria-label="Loading">
      {Array.from({ length: count }, (_, i) => (
        <SkeletonCard key={i} shape={shape} />
      ))}
    </div>
  );
}

export function SkeletonGrid({ shape = 'poster', count = 18 }: { shape?: CardShape; count?: number }) {
  return (
    <div className={cx('poster-grid', `poster-grid--${shape}`)} role="status" aria-label="Loading">
      {Array.from({ length: count }, (_, i) => (
        <SkeletonCard key={i} shape={shape} />
      ))}
    </div>
  );
}
