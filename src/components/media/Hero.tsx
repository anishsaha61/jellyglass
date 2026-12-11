// OWNER: pages agent. Hero carousel: backdrop + logo + meta + Play/Resume. Scroll-snap, auto-advance, dots.
import { JellyImg } from './JellyImg';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { BaseItemDto } from '@/api/types';
import { api } from '@/api/jellyfin';
import { GlassButton } from '@/components/glass';
import { PlayIcon } from '@/components/icons';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useTabActive } from '@/components/tabActivity';
import { useSwipeHandoff } from '@/lib/gestures/handoff';
import { cx } from '@/lib/cx';
import { formatRemaining, formatRuntime } from '@/lib/time';
import { InfoIcon } from './icons';
import { ProgressBar } from './ProgressBar';
import { episodeLabel, isVideoPlayable, resumeFraction, watchHref } from './utils';

const ADVANCE_MS = 8000;

function HeroSlide({ item, active }: { item: BaseItemDto; active: boolean }) {
  const navigate = useNavigate();
  const backdrop = api.imageUrl(item, 'Backdrop', { maxWidth: 1600 }) ?? api.imageUrl(item, 'Primary', { maxWidth: 1000 });
  const logo = api.imageUrl(item, 'Logo', { maxWidth: 560 });
  const isEpisode = item.Type === 'Episode';
  const title = isEpisode ? (item.SeriesName ?? item.Name ?? '') : (item.Name ?? '');
  const resumeTicks = item.UserData?.PlaybackPositionTicks ?? 0;
  const playable = isVideoPlayable(item);
  const meta = [
    isEpisode ? [episodeLabel(item), item.Name].filter(Boolean).join(' · ') : item.ProductionYear ? String(item.ProductionYear) : '',
    item.OfficialRating ?? '',
    resumeTicks > 0 ? formatRemaining(item.RunTimeTicks, resumeTicks) : playable ? formatRuntime(item.RunTimeTicks) : '',
  ].filter(Boolean);
  const progress = resumeFraction(item);

  return (
    <div className="hero__slide" role="group" aria-roledescription="slide" aria-label={title} aria-hidden={!active}>
      <div className="hero__media" aria-hidden="true">
        {backdrop ? <JellyImg className="hero__img" src={backdrop} alt="" decoding="async" loading={active ? 'eager' : 'lazy'} draggable={false} /> : null}
        <div className="hero__tint" />
      </div>
      <div className="hero__scrim" />
      <div className="hero__content">
        {logo ? (
          <JellyImg className="hero__logo" src={logo} alt={title} decoding="async" draggable={false} />
        ) : (
          <h2 className="hero__title">{title}</h2>
        )}
        {meta.length ? <p className="hero__meta">{meta.join(' · ')}</p> : null}
        <ProgressBar value={progress} className="hero__progress" label="Watched" />
        {item.Overview ? <p className="hero__overview">{item.Overview}</p> : null}
        <div className="hero__actions">
          {playable ? (
            <GlassButton
              variant="primary"
              icon={<PlayIcon width={18} height={18} />}
              tabIndex={active ? 0 : -1}
              onClick={() => navigate(watchHref(item))}
            >
              {resumeTicks > 0 ? 'Resume' : 'Play'}
            </GlassButton>
          ) : null}
          <Link to={`/item/${item.Id}`} tabIndex={active ? 0 : -1} className="glass glass-button glass-button--default glass-button--md lg-press hero__more">
            <span className="glass-button__icon">
              <InfoIcon width={18} height={18} />
            </span>
            Details
          </Link>
        </div>
      </div>
    </div>
  );
}

export function Hero({ items, onActiveChange }: { items: BaseItemDto[]; onActiveChange?: (item: BaseItemDto | null) => void }) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const reduced = useReducedMotion();
  // Kept-alive Home in the background (another tab on screen, or peeking in during a swipe): no autoplay.
  const tabActive = useTabActive();
  const count = items.length;
  useSwipeHandoff(trackRef, count);

  const goTo = useCallback(
    (i: number) => {
      const el = trackRef.current;
      if (!el || !count) return;
      const next = ((i % count) + count) % count;
      el.scrollTo({ left: next * el.clientWidth, behavior: reduced ? 'auto' : 'smooth' });
    },
    [count, reduced],
  );

  const onScroll = () => {
    const el = trackRef.current;
    if (!el || !el.clientWidth) return;
    const i = Math.round(el.scrollLeft / el.clientWidth);
    setIndex((prev) => (prev === i ? prev : i));
  };

  useEffect(() => {
    if (reduced || paused || !tabActive || count < 2) return;
    const t = setInterval(() => {
      if (document.hidden) return;
      goTo(index + 1);
    }, ADVANCE_MS);
    return () => clearInterval(t);
  }, [reduced, paused, tabActive, count, index, goTo]);

  const active = items[Math.min(index, Math.max(0, count - 1))] ?? null;
  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);

  if (!count) return null;

  return (
    <section
      className="hero"
      aria-roledescription="carousel"
      aria-label="Featured"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      onTouchStart={() => setPaused(true)}
      onTouchEnd={() => setPaused(false)}
    >
      <div className="hero__track" ref={trackRef} onScroll={onScroll}>
        {items.map((item, i) => (
          <HeroSlide key={item.Id} item={item} active={i === index} />
        ))}
      </div>
      {count > 1 ? (
        <div className="hero__dots" role="group" aria-label="Choose slide">
          {items.map((item, i) => (
            <button
              key={item.Id}
              type="button"
              className={cx('hero__dot', i === index && 'is-active')}
              aria-label={`Show slide ${i + 1} of ${count}`}
              aria-current={i === index}
              onClick={() => goTo(i)}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
