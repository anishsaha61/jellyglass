// OWNER: video player agent.
// A list of selectable options inside a GlassSheet (audio / subtitles / quality / speed pickers).
import { useEffect, useRef } from 'react';
import { GlassSheet } from '@/components/glass';
import { CheckGlyph } from './icons';

export interface SheetOption<T> {
  value: T;
  label: string;
  detail?: string;
  /** Shown but not selectable (e.g. a track that is not downloaded while offline); `detail` says why. */
  disabled?: boolean;
  /** Small status chip next to the label ("Playing", "Offline"...). */
  badge?: string;
  /** Secondary button on the row (e.g. "Download" a track). Does not select the option or close the sheet. */
  action?: { label: string; onClick: () => void; disabled?: boolean };
}

export interface OptionSheetProps<T> {
  open: boolean;
  title: string;
  options: Array<SheetOption<T>>;
  value: T;
  onSelect: (value: T) => void;
  onClose: () => void;
  emptyText?: string;
}

/**
 * Android back gesture / browser Back closes the sheet instead of leaving the player: while the sheet is
 * open it owns one extra history entry (same URL, router `idx` preserved so react-router sees a no-op pop).
 * Closing the sheet any other way (option, scrim, Escape) removes that entry again.
 */
function useCloseOnHistoryBack(open: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    let pushed = false;
    let popped = false;
    const token = `vp-sheet-${Math.random().toString(36).slice(2)}`;
    const onPop = () => {
      popped = true;
      onCloseRef.current();
    };
    // Deferred so React StrictMode's mount/unmount/mount in dev pushes exactly once.
    const timer = window.setTimeout(() => {
      window.history.pushState({ ...(window.history.state ?? {}), __vpSheet: token }, '');
      pushed = true;
      window.addEventListener('popstate', onPop, { once: true });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('popstate', onPop);
      if (pushed && !popped && window.history.state?.__vpSheet === token) window.history.back();
    };
  }, [open]);
}

export function OptionSheet<T>({ open, title, options, value, onSelect, onClose, emptyText }: OptionSheetProps<T>) {
  useCloseOnHistoryBack(open, onClose);
  return (
    <GlassSheet open={open} onClose={onClose} title={title} dark className="vp-sheet" aria-label={title}>
      {options.length === 0 ? <p className="vp-sheet__empty">{emptyText ?? 'Nothing to choose.'}</p> : null}
      <ul className="vp-sheet__list" role="listbox" aria-label={title}>
        {options.map((o, i) => {
          const selected = Object.is(o.value, value);
          return (
            <li key={i} className={o.action ? 'vp-sheet__row has-action' : 'vp-sheet__row'}>
              <button
                type="button"
                role="option"
                aria-selected={selected}
                aria-disabled={o.disabled || undefined}
                className={`vp-sheet__option${selected ? ' is-selected' : ''}${o.disabled ? ' is-disabled' : ''}`}
                onClick={() => {
                  if (o.disabled) return;
                  onSelect(o.value);
                  onClose();
                }}
              >
                <span className="vp-sheet__check">{selected ? <CheckGlyph width={18} height={18} /> : null}</span>
                <span className="vp-sheet__label">
                  <span className="vp-sheet__name">
                    {o.label}
                    {o.badge ? <span className="vp-sheet__badge">{o.badge}</span> : null}
                  </span>
                  {o.detail ? <span className="vp-sheet__detail">{o.detail}</span> : null}
                </span>
              </button>
              {o.action ? (
                <button type="button" className="vp-sheet__action" disabled={o.action.disabled} onClick={o.action.onClick}>
                  {o.action.label}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </GlassSheet>
  );
}
