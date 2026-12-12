// "Open in external player", "Copy stream link", "Save to phone" and "Copy download link" for one video item.
// Used by the detail page (ExternalActions.tsx) and the in-app player's More sheet. Every message goes through
// `say()` which strips the access token, and no URL is ever logged.
import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { BaseItemDto } from '@/api/types';
import { useApi } from '@/store/auth';
import { GlassToast } from '@/components/glass';
import { buildIntentUrl, playerDef, redactWith } from './intent';
import { getExternalPrefs } from './prefs';
import { launchIntent, usePendingReturn } from './launch';
import { downloadProblem, downloadUrl, probeDownload, streamUrl } from './urls';

const TICKS_PER_MS = 10_000;

export function isVideoItem(item: BaseItemDto | undefined): item is BaseItemDto {
  if (!item || item.IsFolder) return false;
  return item.Type === 'Movie' || item.Type === 'Episode' || item.Type === 'Video' || item.Type === 'MusicVideo' || item.MediaType === 'Video';
}

export interface OpenOptions {
  /** Resume position in ms. Omitted: the item's saved resume position (if the preference allows). */
  positionMs?: number;
  /** Called right before the intent is fired (the player pauses its <video> here). */
  beforeLaunch?: () => void;
  /** Called when no app seems to have taken over (the player resumes here). */
  onNoHandler?: () => void;
}

export interface ExternalActions {
  openExternal: (o?: OpenOptions) => Promise<void>;
  copyStreamLink: () => Promise<void>;
  saveToPhone: () => Promise<void>;
  copyDownloadLink: () => Promise<void>;
  busy: boolean;
  /** Render once next to the buttons. */
  toast: ReactNode;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

/** Starts a browser download: a hidden anchor click inside the user gesture. The server answers with Content-Disposition: attachment. */
export function startBrowserDownload(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.setAttribute('download', '');
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => a.remove(), 1000);
}

export function useExternalActions(item: BaseItemDto | undefined): ExternalActions {
  const api = useApi();
  const [msg, setMsg] = useState<{ text: string; key: number; long?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const itemRef = useRef(item);
  itemRef.current = item;

  const say = useCallback(
    (text: string, long = false) => setMsg({ text: redactWith(text, api.token), key: Date.now(), long }),
    [api],
  );

  /** The item with MediaSources (detail pages sometimes hold a slim DTO). */
  const full = useCallback(async (): Promise<BaseItemDto | null> => {
    const it = itemRef.current;
    if (!it) return null;
    if (it.MediaSources?.length) return it;
    try {
      return { ...it, ...(await api.getItem(it.Id)) };
    } catch {
      return it;
    }
  }, [api]);

  const openExternal = useCallback(
    async (o: OpenOptions = {}) => {
      const it = await full();
      if (!it) return;
      const prefs = getExternalPrefs();
      let positionMs: number | undefined;
      if (prefs.passPosition) positionMs = o.positionMs ?? Math.floor((it.UserData?.PlaybackPositionTicks ?? 0) / TICKS_PER_MS);
      let intent: string;
      try {
        intent = buildIntentUrl({ url: streamUrl(api, it), player: prefs.player, customPackage: prefs.customPackage, title: it.Name, positionMs });
      } catch (e) {
        say(e instanceof Error ? e.message : 'Could not build the player link.');
        return;
      }
      o.beforeLaunch?.();
      const startedAt = Date.now();
      const outcome = await launchIntent(intent);
      if (outcome === 'launched') {
        usePendingReturn.getState().set({ itemId: it.Id, name: it.Name ?? 'this video', at: startedAt });
        return;
      }
      o.onNoHandler?.();
      const want = playerDef(prefs.player);
      const android = /Android/i.test(navigator.userAgent);
      say(
        android
          ? `No player app responded. Install ${prefs.player === 'ask' ? 'VLC, MX Player or mpv' : want.short} (or change the player in Settings > External player), or use Copy stream link.`
          : 'No app responded. External players only open from Chrome on Android; use Copy stream link instead.',
        true,
      );
    },
    [api, full, say],
  );

  const copyStreamLink = useCallback(async () => {
    const it = await full();
    if (!it) return;
    const ok = await copyText(streamUrl(api, it));
    say(ok ? 'Stream link copied. It contains your login token: paste it only into a player app you trust.' : 'Could not copy. Your browser blocked clipboard access.', true);
  }, [api, full, say]);

  const copyDownloadLink = useCallback(async () => {
    const it = itemRef.current;
    if (!it) return;
    const ok = await copyText(downloadUrl(api, it));
    say(ok ? 'Download link copied. It contains your login token: use it only in a browser or download manager you trust.' : 'Could not copy. Your browser blocked clipboard access.', true);
  }, [api, say]);

  const saveToPhone = useCallback(async () => {
    const it = itemRef.current;
    if (!it) return;
    setBusy(true);
    try {
      const url = downloadUrl(api, it);
      // Ask the server first so a missing download permission shows a clear message instead of a failed download.
      // A probe that cannot even connect (network / CORS) is not conclusive: the download may still work.
      const probe = await probeDownload(url);
      const problem = probe.status ? downloadProblem(probe.status) : null;
      if (problem) {
        say(problem, true);
        return;
      }
      startBrowserDownload(url);
      say(
        "Download started in Chrome (see your notifications). The file goes to the phone's Downloads folder and plays in any player app; it is not tracked inside Jellyglass. " +
          "If nothing appears, Chrome may have blocked an insecure (http) download: allow 'Insecure content' for this site in Chrome's site settings, or use Copy download link.",
        true,
      );
    } finally {
      setBusy(false);
    }
  }, [api, say]);

  const toast = (
    <GlassToast key={msg?.key} open={!!msg} onClose={() => setMsg(null)} duration={msg?.long ? 9000 : 4000} data-testid="external-toast">
      {msg?.text}
    </GlassToast>
  );

  return { openExternal, copyStreamLink, saveToPhone, copyDownloadLink, busy, toast };
}
