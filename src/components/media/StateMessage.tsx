// OWNER: pages agent. Empty / error state block with optional retry.
import type { ReactNode } from 'react';
import { GlassButton } from '@/components/glass';
import { cx } from '@/lib/cx';

export function StateMessage({
  title,
  message,
  onRetry,
  tone = 'neutral',
  children,
}: {
  title: string;
  message?: string;
  onRetry?: () => void;
  tone?: 'neutral' | 'error';
  children?: ReactNode;
}) {
  return (
    <div className={cx('state-message', tone === 'error' && 'state-message--error')} role={tone === 'error' ? 'alert' : 'status'}>
      <h2 className="state-message__title">{title}</h2>
      {message ? <p className="jg-muted state-message__text">{message}</p> : null}
      {onRetry ? (
        <GlassButton onClick={onRetry} size="sm">
          Try again
        </GlassButton>
      ) : null}
      {children}
    </div>
  );
}
