// OWNER: glass design system agent. Labeled text field (recessed "well" on glass).
// The ref points at the <input>; className applies to the outer wrapper.
import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { cx } from '@/lib/cx';

export interface GlassInputProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
}

export const GlassInput = forwardRef<HTMLInputElement, GlassInputProps>(function GlassInput(
  { className, label, hint, error, id, 'aria-describedby': describedBy, ...rest },
  ref,
) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const noteId = `${inputId}-note`;
  const hasNote = Boolean(error || hint);
  return (
    <div className={cx('glass-input', error ? 'glass-input--error' : undefined, className)}>
      {label ? (
        <label className="glass-input__label" htmlFor={inputId}>
          {label}
        </label>
      ) : null}
      <input
        ref={ref}
        id={inputId}
        className="glass glass--thin glass-input__field"
        aria-invalid={error ? true : undefined}
        aria-describedby={cx(describedBy, hasNote && noteId) || undefined}
        {...rest}
      />
      {error ? (
        <div id={noteId} className="glass-input__error">
          {error}
        </div>
      ) : hint ? (
        <div id={noteId} className="glass-input__hint">
          {hint}
        </div>
      ) : null}
    </div>
  );
});
