// OWNER: arr integration. Android back gesture / browser Back closes an open sheet instead of leaving the page.
// Same idea as the player's OptionSheet: while open, the sheet owns one extra history entry (same URL, router `idx`
// preserved so react-router sees a no-op pop). Closing any other way (button, scrim, Escape) removes the entry again.
// Stacked sheets work: each pop is only handled by the sheet whose own entry was popped (the one still on top keeps
// listening and ignores pops that land on its own entry).
import { useEffect, useRef } from 'react';

export function useCloseOnHistoryBack(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    let pushed = false;
    let popped = false;
    const token = `arr-sheet-${Math.random().toString(36).slice(2)}`;
    const onPop = () => {
      if ((window.history.state as { __arrSheet?: string } | null)?.__arrSheet === token) return; // a sheet above us closed
      popped = true;
      window.removeEventListener('popstate', onPop);
      onCloseRef.current();
    };
    // Deferred so React StrictMode's mount/unmount/mount in dev pushes exactly once.
    const timer = window.setTimeout(() => {
      window.history.pushState({ ...(window.history.state ?? {}), __arrSheet: token }, '');
      pushed = true;
      window.addEventListener('popstate', onPop);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('popstate', onPop);
      if (pushed && !popped && (window.history.state as { __arrSheet?: string } | null)?.__arrSheet === token) window.history.back();
    };
  }, [open]);
}
