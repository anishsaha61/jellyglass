// OWNER: glass design system agent. Segmented control (radiogroup) with a sliding glass indicator.
import {
  forwardRef,
  useRef,
  type ForwardedRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { cx } from '@/lib/cx';
import { lensAttr, useMergedRef } from './useMergedRef';
import { useSegmentScrub } from '@/lib/gestures/useSegmentScrub';

export interface GlassSegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  /** Accessible name when label is not text. */
  ariaLabel?: string;
}

export interface GlassSegmentedProps<T extends string> extends Omit<HTMLAttributes<HTMLDivElement>, 'onChange'> {
  options: ReadonlyArray<GlassSegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  /** Disable every option. */
  disabled?: boolean;
  lens?: boolean | string;
}

function SegmentedInner<T extends string>(
  { className, options, value, onChange, size = 'md', disabled = false, lens, style, ...rest }: GlassSegmentedProps<T>,
  ref: ForwardedRef<HTMLDivElement>,
) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const index = options.findIndex((o) => o.value === value);
  // Drag along the control: the indicator follows the finger, release selects (lib/gestures/useSegmentScrub.ts).
  const rootRef = useRef<HTMLDivElement | null>(null);
  const setRef = useMergedRef(ref, rootRef);
  useSegmentScrub(rootRef, {
    count: options.length,
    index: Math.max(0, index),
    disabled,
    isDisabled: (i) => !!options[i]?.disabled,
    onSelect: (i) => {
      const o = options[i];
      if (o && !o.disabled) onChange(o.value);
    },
  });

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir || !options.length || disabled) return;
    e.preventDefault();
    let i = index < 0 ? 0 : index;
    for (let step = 0; step < options.length; step++) {
      i = (i + dir + options.length) % options.length;
      const opt = options[i];
      if (opt && !opt.disabled) {
        onChange(opt.value);
        buttons.current[i]?.focus();
        return;
      }
    }
  };

  return (
    <div
      ref={setRef}
      role="radiogroup"
      aria-disabled={disabled || undefined}
      data-lens={lensAttr(lens, 'pill')}
      className={cx('glass', 'glass-segmented', `glass-segmented--${size}`, className)}
      style={{ ['--seg-count' as string]: String(Math.max(1, options.length)), ['--seg-index' as string]: String(Math.max(0, index)), ...style }}
      onKeyDown={onKey}
      {...rest}
    >
      <span className="glass-segmented__indicator" aria-hidden="true" hidden={index < 0} />
      {options.map((o, i) => {
        const checked = i === index;
        return (
          <button
            key={o.value}
            ref={(el) => {
              buttons.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={o.ariaLabel}
            tabIndex={checked || (index < 0 && i === 0) ? 0 : -1}
            disabled={disabled || o.disabled}
            className="glass-segmented__option"
            onClick={() => onChange(o.value)}
          >
            {o.icon}
            <span>{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export const GlassSegmented = forwardRef(SegmentedInner) as <T extends string>(
  props: GlassSegmentedProps<T> & { ref?: ForwardedRef<HTMLDivElement> },
) => ReactElement;
