// OWNER: pages agent. Titled horizontal scroll row (scroll-snap, native touch momentum, desktop arrows).
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cx } from '@/lib/cx';
import { useSwipeHandoff } from '@/lib/gestures/handoff';
import { ChevronLeftIcon, ChevronRightIcon } from './icons';
import { SkeletonRow } from './Skeleton';
import type { CardShape } from './utils';

export interface RowProps {
  title: ReactNode;
  /** "See all" link target. */
  to?: string;
  loading?: boolean;
  skeletonShape?: CardShape;
  /** Optional error + retry. */
  error?: string | null;
  onRetry?: () => void;
  className?: string;
  children?: ReactNode;
}

export function Row({ title, to, loading, skeletonShape = 'poster', error, onRetry, className, children }: RowProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [canPrev, setCanPrev] = useState(false);
  const [canNext, setCanNext] = useState(false);

  // Swipe pager edge hand-off: at the row's start/end a further outward swipe changes tab (lib/gestures/handoff.ts).
  useSwipeHandoff(trackRef, error ? 'error' : loading ? 'loading' : 'ready');

  const update = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    setCanPrev(el.scrollLeft > 4);
    setCanNext(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    update();
    const el = trackRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [update, children, loading]);

  const scrollBy = (dir: 1 | -1) => {
    const el = trackRef.current;
    if (!el) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: reduce ? 'auto' : 'smooth' });
  };

  return (
    <section className={cx('row', className)}>
      <header className="row__header">
        <h2 className="row__title">{to ? <Link to={to}>{title}</Link> : title}</h2>
        {to ? (
          <Link to={to} className="row__more">
            See all
          </Link>
        ) : null}
      </header>
      {error ? (
        <div className="row__error" role="alert">
          <span className="jg-error">{error}</span>
          {onRetry ? (
            <button type="button" className="link-button" onClick={onRetry}>
              Retry
            </button>
          ) : null}
        </div>
      ) : loading ? (
        <SkeletonRow shape={skeletonShape} />
      ) : (
        <div className="row__viewport">
          {canPrev ? (
            <button type="button" className="row__arrow row__arrow--prev" aria-label="Scroll left" onClick={() => scrollBy(-1)}>
              <ChevronLeftIcon />
            </button>
          ) : null}
          <div className="row__track" ref={trackRef} onScroll={update}>
            {children}
          </div>
          {canNext ? (
            <button type="button" className="row__arrow row__arrow--next" aria-label="Scroll right" onClick={() => scrollBy(1)}>
              <ChevronRightIcon />
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
