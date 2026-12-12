// Launching an `intent:` URL from the page, and a heuristic for "no app handled it".
// Chrome Android launches external apps only for a navigation started by a user gesture; if nothing can handle the
// intent it silently does nothing (unless S.browser_fallback_url is set). So after navigating we watch for the page
// losing focus / visibility (the player app or the system chooser took the screen). If neither happens within
// `timeoutMs` we report 'no-handler'. It is a heuristic: a very slow app start can be reported as 'no-handler' and
// some Chrome versions do not fire blur for the chooser sheet, so the hint wording is "if nothing opened...".
import { create } from 'zustand';

export type LaunchOutcome = 'launched' | 'no-handler';

export function launchIntent(intentUrl: string, timeoutMs = 1500): Promise<LaunchOutcome> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (o: LaunchOutcome) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      window.removeEventListener('blur', onLeave);
      window.removeEventListener('pagehide', onLeave);
      document.removeEventListener('visibilitychange', onVis);
      resolve(o);
    };
    const onLeave = () => finish('launched');
    const onVis = () => {
      if (document.visibilityState === 'hidden') finish('launched');
    };
    const timer = window.setTimeout(() => finish(document.visibilityState === 'hidden' ? 'launched' : 'no-handler'), timeoutMs);
    window.addEventListener('blur', onLeave);
    window.addEventListener('pagehide', onLeave);
    document.addEventListener('visibilitychange', onVis);
    // Same-document navigation to a non-http scheme: the page is not replaced when Android takes over (or nobody handles it).
    window.location.href = intentUrl;
  });
}

/** An item that was handed to an external player; ExternalReturnPrompt offers "Mark as watched" when the user comes back. */
export interface PendingReturn {
  itemId: string;
  name: string;
  at: number;
}
export const usePendingReturn = create<{ pending: PendingReturn | null; set: (p: PendingReturn | null) => void }>((set) => ({
  pending: null,
  set: (pending) => set({ pending }),
}));
