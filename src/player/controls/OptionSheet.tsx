// OWNER: video player agent.
// A list of selectable options inside a GlassSheet (audio / subtitles / quality / speed pickers).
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

export function OptionSheet<T>({ open, title, options, value, onSelect, onClose, emptyText }: OptionSheetProps<T>) {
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
