// OWNER: pages agent. Glass chrome: segmented control + filter chips (chrome only, never on content cards).
// Materials: styles/glass/surfaces.css (recessed groove + sliding bubble thumb; chips are glass beads).
import { useRef, type ReactNode } from 'react';
import { cx } from '@/lib/cx';
import { useSegmentScrub } from '@/lib/gestures/useSegmentScrub';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  className,
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  className?: string;
}) {
  const index = options.findIndex((o) => o.value === value);
  // Drag along the control: the thumb follows the finger, release selects (lib/gestures/useSegmentScrub.ts).
  const ref = useRef<HTMLDivElement | null>(null);
  useSegmentScrub(ref, {
    count: options.length,
    index: Math.max(0, index),
    onSelect: (i) => {
      const o = options[i];
      if (o) onChange(o.value);
    },
  });
  return (
    <div
      ref={ref}
      className={cx('segmented', 'glass', 'glass--control', className)}
      role="radiogroup"
      aria-label={label}
      style={{ ['--seg-count' as string]: String(Math.max(1, options.length)), ['--seg-index' as string]: String(Math.max(0, index)) }}
    >
      <span className="segmented__thumb" aria-hidden="true" hidden={index < 0} />
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={cx('segmented__item', o.value === value && 'is-active')}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Chip({
  children,
  active,
  onClick,
  to,
  className,
  ...rest
}: {
  children: ReactNode;
  active?: boolean;
  onClick?: () => void;
  to?: never;
  className?: string;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'children' | 'className'>) {
  return (
    <button
      type="button"
      className={cx('chip', 'glass', 'glass--control', active && 'is-active', className)}
      aria-pressed={active}
      onClick={onClick}
      {...rest}
    >
      {children}
    </button>
  );
}
