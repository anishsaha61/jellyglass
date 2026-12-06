// OWNER: pages agent. Opaque content card (no backdrop-filter) for posters / thumbs / album art.
import { JellyImg } from './JellyImg';
import { memo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { BaseItemDto } from '@/api/types';
import { cx } from '@/lib/cx';
import { CheckIcon } from './icons';
import { ProgressBar } from './ProgressBar';
import { cardImage, cardText, itemHref, resumeFraction, shapeForItem, type CardShape } from './utils';

export interface MediaCardProps {
  item: BaseItemDto;
  /** Defaults to a shape inferred from the item type. */
  shape?: CardShape;
  /** Show resume progress bar (default true). */
  showProgress?: boolean;
  /** Override the second text line. */
  subtitle?: string;
  /** Override the link target. */
  to?: string;
  /** Called on click (before navigation), e.g. to save a recent search. */
  onNavigate?: (item: BaseItemDto) => void;
  className?: string;
}

const WIDTHS: Record<CardShape, number> = { poster: 320, thumb: 480, square: 320 };

function MediaCardImpl({ item, shape: shapeProp, showProgress = true, subtitle, to, onNavigate, className }: MediaCardProps) {
  const shape = shapeProp ?? shapeForItem(item);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const { title, subtitle: sub } = cardText(item, shape);
  const image = cardImage(item, shape, WIDTHS[shape]);
  const progress = showProgress ? resumeFraction(item) : 0;
  const played = !!item.UserData?.Played && item.Type !== 'Series' && item.Type !== 'Season';
  const unplayed = item.UserData?.UnplayedItemCount ?? 0;
  const subtitleText = subtitle ?? sub;
  const label = [title, subtitleText].filter(Boolean).join(', ');

  return (
    <Link
      to={to ?? itemHref(item)}
      className={cx('media-card', `media-card--${shape}`, className)}
      aria-label={label}
      aria-current={className?.includes('media-card--current') ? 'true' : undefined}
      onClick={onNavigate ? () => onNavigate(item) : undefined}
    >
      <div className={cx('media-card__frame', loaded && 'is-loaded')}>
        <span className="media-card__placeholder" aria-hidden="true">
          {title.slice(0, 1).toUpperCase()}
        </span>
        {image.src && !failed ? (
          <JellyImg
            className="media-card__img"
            src={image.src}
            srcSet={image.srcSet}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onLoad={() => setLoaded(true)}
            onFail={() => setFailed(true)}
          />
        ) : null}
        {played ? (
          <span className="media-card__badge media-card__badge--played" aria-label="Played">
            <CheckIcon width={14} height={14} />
          </span>
        ) : unplayed > 0 ? (
          <span className="media-card__badge" aria-label={`${unplayed} unplayed`}>
            {unplayed > 99 ? '99+' : unplayed}
          </span>
        ) : null}
        <ProgressBar value={progress} className="media-card__progress" />
      </div>
      <div className="media-card__title">{title}</div>
      {subtitleText ? <div className="media-card__subtitle">{subtitleText}</div> : null}
    </Link>
  );
}

export const MediaCard = memo(MediaCardImpl);
