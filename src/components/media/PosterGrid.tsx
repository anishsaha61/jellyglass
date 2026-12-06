// OWNER: pages agent. Responsive card grid with an infinite-scroll sentinel (IntersectionObserver).
import { useEffect, type ReactNode } from 'react';
import type { BaseItemDto } from '@/api/types';
import { useInView } from '@/hooks/useInView';
import { cx } from '@/lib/cx';
import { MediaCard } from './MediaCard';
import { SkeletonCard } from './Skeleton';
import type { CardShape } from './utils';

export interface PosterGridProps {
  items: BaseItemDto[];
  shape?: CardShape;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onNavigate?: (item: BaseItemDto) => void;
  empty?: ReactNode;
  className?: string;
}

export function PosterGrid({ items, shape = 'poster', hasMore, loadingMore, onLoadMore, onNavigate, empty, className }: PosterGridProps) {
  const { ref, inView } = useInView<HTMLDivElement>('800px 0px');

  // Re-evaluates whenever the list grows, so a still-visible sentinel keeps loading.
  useEffect(() => {
    if (inView && hasMore && !loadingMore) onLoadMore?.();
  }, [inView, hasMore, loadingMore, onLoadMore, items.length]);

  if (!items.length && !loadingMore) return <>{empty ?? <p className="jg-muted">Nothing here yet.</p>}</>;

  return (
    <>
      <div className={cx('poster-grid', `poster-grid--${shape}`, className)}>
        {items.map((item) => (
          <MediaCard key={item.Id} item={item} shape={shape} onNavigate={onNavigate} className="media-card--grid" />
        ))}
        {loadingMore ? Array.from({ length: 6 }, (_, i) => <SkeletonCard key={`s${i}`} shape={shape} />) : null}
      </div>
      {hasMore ? <div ref={ref} className="poster-grid__sentinel" aria-hidden="true" /> : null}
    </>
  );
}
