// OWNER: pages agent. Thin playback progress bar (value 0..1).
import { cx } from '@/lib/cx';

export function ProgressBar({ value, className, label }: { value: number; className?: string; label?: string }) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100);
  if (pct <= 0) return null;
  return (
    <div
      className={cx('progress-bar', className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-label={label ?? 'Watched'}
    >
      <div className="progress-bar__fill" style={{ width: `${pct}%` }} />
    </div>
  );
}
