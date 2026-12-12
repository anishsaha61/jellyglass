// After an external player was opened and the user comes back to Jellyglass: "Mark as watched?" (external players cannot
// report progress to Jellyfin, and Chrome intents cannot receive a result). Shown at most once per launch, only if the
// page really went to the background after the launch started (so cancelling the chooser does not trigger it).
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { GlassButton, GlassToast } from '@/components/glass';
import { qk } from '@/lib/queryClient';
import { useAuth, useApi } from '@/store/auth';
import { usePendingReturn, type PendingReturn } from './launch';

const MAX_AGE_MS = 8 * 3600_000;

export function ExternalReturnPrompt() {
  const signedIn = useAuth((s) => !!s.token);
  const api = useApi();
  const qc = useQueryClient();
  const [shown, setShown] = useState<PendingReturn | null>(null);
  /** Last time the page went to the background (any reason). Compared with the launch time on return. */
  const lastHidden = useRef(0);

  useEffect(() => {
    if (!signedIn) return;
    const onVis = () => {
      // Tracked even without a pending launch: the same 'hidden' event is what marks the launch as successful, and
      // that handler (launch.ts) resolves after this one runs.
      if (document.visibilityState === 'hidden') {
        lastHidden.current = Date.now();
        return;
      }
      const { pending, set } = usePendingReturn.getState();
      if (!pending || lastHidden.current < pending.at) return; // never left the page: e.g. the chooser was cancelled
      set(null);
      if (Date.now() - pending.at < MAX_AGE_MS) setShown(pending);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [signedIn]);

  if (!shown) return null;
  const markWatched = async () => {
    const id = shown.itemId;
    setShown(null);
    try {
      await api.markPlayed(id);
    } catch {
      /* the next refresh shows the real state */
    }
    void qc.invalidateQueries({ queryKey: qk.item(id) });
    void qc.invalidateQueries({ queryKey: qk.resume() });
    void qc.invalidateQueries({ queryKey: qk.nextUp() });
    void qc.invalidateQueries({ queryKey: ['jf', 'episodes'] });
  };
  return (
    <GlassToast
      open
      duration={10000}
      onClose={() => setShown(null)}
      data-testid="external-return-toast"
      action={
        <GlassButton size="sm" variant="ghost" onClick={() => void markWatched()}>
          Mark watched
        </GlassButton>
      }
    >
      Finished {shown.name}? Players cannot report progress.
    </GlassToast>
  );
}
