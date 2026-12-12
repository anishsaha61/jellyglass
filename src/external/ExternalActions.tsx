// Detail page block for movies / episodes: Open in external player, Save to phone, Copy link, a one-time note about the
// token in these links, and a one-tap hint when the in-app player cannot handle the file well.
// Hidden offline: all of this needs the server.
import { useEffect, useState } from 'react';
import type { BaseItemDto } from '@/api/types';
import { useApi } from '@/store/auth';
import { GlassButton, GlassSheet } from '@/components/glass';
import { analyzeCompatAsync } from '@/offline/compat';
import { onlineDirectPlay } from '@/offline/onlineMirror';
import { useOnlineStatus } from '@/offline/useOnlineStatus';
import { ExternalIcon, LinkIcon, PhoneSaveIcon } from './icons';
import { isVideoItem, useExternalActions } from './useExternalActions';
import { setExternalPrefs, useExternalPrefs } from './prefs';
import './external.css';

export interface CompatHint {
  summary: string;
  lines: string[];
}

/** Why the in-app player may struggle with this file (null = fine / unknown). Same knowledge the download prompt uses. */
export function useCompatHint(item: BaseItemDto | undefined, enabled: boolean): CompatHint | null {
  const api = useApi();
  const [hint, setHint] = useState<CompatHint | null>(null);
  const id = item?.Id;
  const have = item?.MediaSources?.[0];
  useEffect(() => {
    let cancelled = false;
    setHint(null);
    if (!enabled || !id) return;
    void (async () => {
      let source = have;
      if (!source) source = (await api.getItem(id).catch(() => undefined))?.MediaSources?.[0];
      if (!source || cancelled) return;
      const report = await analyzeCompatAsync(source);
      const mirror = onlineDirectPlay(source);
      const bad = (report.verdict !== 'ok' && report.verdict !== 'unknown') || mirror?.direct === false;
      if (!bad || cancelled) return;
      const lines = [...report.reasons];
      if (!lines.length && mirror && !mirror.direct) lines.push('The server has to convert it while streaming, which can drop audio tracks and quality.');
      setHint({ summary: report.summary, lines });
    })();
    return () => {
      cancelled = true;
    };
  }, [api, id, have, enabled]);
  return hint;
}

export function ExternalActions({ item }: { item: BaseItemDto }) {
  const online = useOnlineStatus();
  const [prefs] = useExternalPrefs();
  const ext = useExternalActions(item);
  const [linksOpen, setLinksOpen] = useState(false);
  const show = isVideoItem(item) && online;
  const hint = useCompatHint(item, show && prefs.offerWhenUnsupported);
  if (!show) return null;

  return (
    <div className="ext" data-testid="external-actions">
      <div className="item-actions ext__row">
        <GlassButton size="sm" icon={<ExternalIcon />} onClick={() => void ext.openExternal()} aria-label="Open in external player">
          Open in external player
        </GlassButton>
        <GlassButton size="sm" icon={<PhoneSaveIcon />} onClick={() => void ext.saveToPhone()} disabled={ext.busy} aria-label="Save to phone (browser download)">
          Save to phone
        </GlassButton>
        <GlassButton size="sm" icon={<LinkIcon />} onClick={() => setLinksOpen(true)} aria-label="Copy a link">
          Copy link
        </GlassButton>
      </div>
      {hint ? (
        <div className="ext__hint" role="note" data-testid="external-codec-hint">
          <p className="ext__hint-title">May not play well in the app</p>
          <p className="ext__hint-text">
            {hint.summary ? `${hint.summary}. ` : ''}
            {hint.lines.join(' ')} An external player plays the original file, with every audio track.
          </p>
          <GlassButton variant="primary" size="sm" icon={<ExternalIcon />} onClick={() => void ext.openExternal()} aria-label="Open in external player (recommended)">
            Open in external player
          </GlassButton>
        </div>
      ) : null}
      {!prefs.tokenNoteSeen ? (
        <div className="ext__note" role="note" data-testid="external-token-note">
          <span>The links used here contain your Jellyfin login token. Only use player apps and browsers you trust.</span>
          <GlassButton size="sm" variant="ghost" onClick={() => setExternalPrefs({ tokenNoteSeen: true })}>
            Got it
          </GlassButton>
        </div>
      ) : null}
      <p className="ext__fine jg-muted">
        Save to phone: the file goes to your phone's Downloads folder, plays in any player app, and is not tracked inside Jellyglass.
      </p>
      <GlassSheet open={linksOpen} onClose={() => setLinksOpen(false)} title="Copy link" aria-label="Copy link">
        <div className="ext__sheet">
          <GlassButton
            icon={<ExternalIcon />}
            onClick={() => {
              setLinksOpen(false);
              void ext.copyStreamLink();
            }}
          >
            Copy stream link
          </GlassButton>
          <GlassButton
            icon={<PhoneSaveIcon />}
            onClick={() => {
              setLinksOpen(false);
              void ext.copyDownloadLink();
            }}
          >
            Copy download link
          </GlassButton>
          <p className="ext__fine jg-muted">Both links contain your login token. Paste them only into apps you trust.</p>
        </div>
      </GlassSheet>
      {ext.toast}
    </div>
  );
}
