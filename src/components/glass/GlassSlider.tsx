// OWNER: glass design system agent. Controlled numeric slider with buffered fill and a gel thumb.
// `onChange` fires while dragging, `onCommit` on release (pointer or keyboard).
import { forwardRef, type InputHTMLAttributes } from 'react';
import { cx } from '@/lib/cx';

export interface GlassSliderProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'defaultValue' | 'onChange' | 'min' | 'max' | 'step'> {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  /** Secondary fill, e.g. buffered range (same units as value). */
  buffered?: number;
  onChange?: (value: number) => void;
  onCommit?: (value: number) => void;
}

function pctOf(v: number, min: number, max: number): number {
  if (!(max > min) || !Number.isFinite(v)) return 0;
  return Math.min(100, Math.max(0, ((v - min) / (max - min)) * 100));
}

export const GlassSlider = forwardRef<HTMLInputElement, GlassSliderProps>(function GlassSlider(
  { className, value, min = 0, max = 100, step = 1, buffered, onChange, onCommit, onPointerUp, onKeyUp, style, ...rest },
  ref,
) {
  const pct = pctOf(value, min, max);
  const buf = buffered === undefined ? pct : Math.max(pct, pctOf(buffered, min, max));
  return (
    <input
      ref={ref}
      type="range"
      className={cx('glass-slider', className)}
      min={min}
      max={max}
      step={step}
      value={Number.isFinite(value) ? value : min}
      style={{ ['--glass-slider-pct' as string]: `${pct}%`, ['--glass-slider-buf' as string]: `${buf}%`, ...style }}
      onChange={(e) => onChange?.(Number(e.currentTarget.value))}
      onPointerUp={(e) => {
        onPointerUp?.(e);
        onCommit?.(Number(e.currentTarget.value));
      }}
      onKeyUp={(e) => {
        onKeyUp?.(e);
        onCommit?.(Number(e.currentTarget.value));
      }}
      {...rest}
    />
  );
});
