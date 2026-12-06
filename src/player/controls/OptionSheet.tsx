// OWNER: video player agent.
// A list of selectable options inside a GlassSheet (audio / subtitles / quality / speed pickers).
import { useEffect, useRef } from 'react';
import { GlassSheet } from '@/components/glass';
import { CheckGlyph } from './icons';

export interface SheetOption<T> {
  value: T;
  label: string;
  detail?: string;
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
    <GlassSheet open={open} onClose={onClose} title={title} className="vp-sheet" aria-label={title}>
      {options.length === 0 ? <p className="vp-sheet__empty">{emptyText ?? 'Nothing to choose.'}</p> : null}
      <ul className="vp-sheet__list" role="listbox" aria-label={title}>
        {options.map((o, i) => {
          const selected = Object.is(o.value, value);
          return (
            <li key={i}>
              <button
                type="button"
                role="option"
                aria-selected={selected}
                className={`vp-sheet__option${selected ? ' is-selected' : ''}`}
                onClick={() => {
                  onSelect(o.value);
                  onClose();
                }}
              >
                <span className="vp-sheet__check">{selected ? <CheckGlyph width={18} height={18} /> : null}</span>
                <span className="vp-sheet__label">
                  {o.label}
                  {o.detail ? <span className="vp-sheet__detail">{o.detail}</span> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </GlassSheet>
  );
}
