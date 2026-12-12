// "Open in external player", "Copy stream link", "Save to phone" and "Copy download link" for one video item.
// Used by the detail page (ExternalActions.tsx) and the in-app player's More sheet. Every message goes through
// `say()` which strips the access token, and no URL is ever logged.
import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { BaseItemDto } from '@/api/types';
import { useApi } from '@/store/auth';
import { GlassButton, GlassSheet, GlassToast } from '@/components/glass';
import { PhoneSaveIcon } from './icons';
import { buildIntentUrl, playerDef, redactWith } from './intent';
import { getExternalPrefs } from './prefs';
import { launchIntent, usePendingReturn } from './launch';
import { downloadProblem, downloadProblemShort, downloadUrl, probeDownload, streamUrl } from './urls';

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

type HelpId = 'download' | 'forbidden' | 'noplayer';
interface SayOptions {
  detail?: string;
  error?: boolean;
  help?: HelpId;
  /** Offer "Copy link" on the toast (stream or download link). */
  copy?: 'stream' | 'download';
}
interface ToastMsg {
  title: string;
  detail?: string;
  key: number;
  error: boolean;
  help?: HelpId;
  copy?: 'stream' | 'download';
}

/** The long explanations that used to fill the toast. Shown in a sheet from the toast's Help action. */
const HELP: Record<HelpId, { title: string; paragraphs: string[] }> = {
  download: {
    title: 'Save to phone',
    paragraphs: [
      "Chrome downloads the original file with a progress notification. It goes to the phone's Downloads folder and plays in any player app.",
      'It is not tracked inside Jellyglass: it does not appear in Downloads here, and watch progress is not synced.',
      "If nothing appears, Chrome may have blocked an insecure (http) download. Allow 'Insecure content' for this site in Chrome's site settings, or use Copy download link.",
    ],
  },
  forbidden: {
    title: 'Downloads are not allowed',
    paragraphs: [
      'The server refused the download (403). Your Jellyfin user needs "Allow media downloads": Dashboard > Users > your user > Profile. Ask the server admin if you are not one.',
      'Open in external player streams the file and does not need this permission.',
    ],
  },
  noplayer: {
    title: 'No player app responded',
    paragraphs: [
      'Install a player app such as VLC, MX Player or mpv, or pick the one you have in Settings > External player.',
      'External players only open from Chrome on Android. On other browsers use Copy link and paste the stream link into a player.',
    ],
  },
};

export function useExternalActions(item: BaseItemDto | undefined): ExternalActions {
  const api = useApi();
  const [msg, setMsg] = useState<ToastMsg | null>(null);
  const [help, setHelp] = useState<HelpId | null>(null);
  const [busy, setBusy] = useState(false);
  const itemRef = useRef(item);
  itemRef.current = item;

  /** Toast: a short title, at most one short detail line, an optional Help / Copy link action. Errors stay longer. */
  const say = useCallback(
    (title: string, o: SayOptions = {}) =>
      setMsg({ title: redactWith(title, api.token), detail: o.detail ? redactWith(o.detail, api.token) : undefined, key: Date.now(), error: !!o.error, help: o.help, copy: o.copy }),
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
        say('Could not build the player link', { error: true, detail: e instanceof Error ? e.message : undefined });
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
        android ? `No player app responded` : 'No app responded',
        {
          error: true,
          detail: android
            ? `Install ${prefs.player === 'ask' ? 'VLC, MX Player or mpv' : want.short}, or use Copy link.`
            : 'External players only open from Chrome on Android.',
          help: 'noplayer',
          copy: 'stream',
        },
      );
    },
    [api, full, say],
  );

  const copyStreamLink = useCallback(async () => {
    const it = await full();
    if (!it) return;
    const ok = await copyText(streamUrl(api, it));
    say(ok ? 'Stream link copied' : 'Could not copy', { error: !ok, detail: ok ? 'It contains your login token. Paste it only into apps you trust.' : 'Your browser blocked clipboard access.' });
  }, [api, full, say]);

  const copyDownloadLink = useCallback(async () => {
    const it = itemRef.current;
    if (!it) return;
    const ok = await copyText(downloadUrl(api, it));
    say(ok ? 'Download link copied' : 'Could not copy', { error: !ok, detail: ok ? 'It contains your login token. Paste it only into apps you trust.' : 'Your browser blocked clipboard access.' });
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
        const short = downloadProblemShort(probe.status as number);
        say(short.title, { error: true, detail: short.detail, help: probe.status === 403 ? 'forbidden' : undefined, copy: 'download' });
        return;
      }
      startBrowserDownload(url);
      say('Download started in Chrome', { detail: 'Saved to Downloads. See notifications.', help: 'download' });
    } finally {
      setBusy(false);
    }
  }, [api, say]);

  const closeToast = useCallback(() => setMsg(null), []);
  let action: ReactNode = undefined;
  if (msg?.help) {
    action = (
      <GlassButton size="sm" variant="ghost" onClick={() => {
          setHelp(msg.help ?? null);
          setMsg(null);
        }} data-testid="external-toast-help">
        Help
      </GlassButton>
    );
  } else if (msg?.copy) {
    const which = msg.copy;
    action = (
      <GlassButton size="sm" variant="ghost" onClick={() => void (which === 'stream' ? copyStreamLink() : copyDownloadLink())} data-testid="external-toast-copy">
        Copy link
      </GlassButton>
    );
  }
  const helpDoc = help ? HELP[help] : null;
  const toast = (
    <>
      <GlassToast
        key={msg?.key}
        open={!!msg}
        onClose={closeToast}
        duration={msg?.error ? 8000 : 4000}
        dismissible
        lens={false}
        tone={msg?.error ? 'assertive' : 'polite'}
        action={action}
        data-testid="external-toast"
      >
        <span className="glass-toast__title">{msg?.title}</span>
        {msg?.detail ? <span className="glass-toast__detail">{msg.detail}</span> : null}
      </GlassToast>
      <GlassSheet open={!!helpDoc} onClose={() => setHelp(null)} title={helpDoc?.title} aria-label={helpDoc?.title ?? 'Help'} data-testid="external-help">
        <div className="ext__sheet">
          {helpDoc?.paragraphs.map((t) => (
            <p key={t} className="ext__help-p">
              {t}
            </p>
          ))}
          {help === 'download' ? (
            <GlassButton
              icon={<PhoneSaveIcon />}
              onClick={() => {
                setHelp(null);
                void copyDownloadLink();
              }}
            >
              Copy download link
            </GlassButton>
          ) : null}
        </div>
      </GlassSheet>
    </>
  );

  return { openExternal, copyStreamLink, saveToPhone, copyDownloadLink, busy, toast };
}
