// Diagnostics: "External player" and "Save to phone" checks. Everything shown or copied has the token redacted.
import { useState } from 'react';
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { buildIntentUrl, packageFor, playerDef, redactWith } from './intent';
import { getExternalPrefs } from './prefs';
import { launchIntent } from './launch';
import { downloadProblem, downloadUrl, probeDownload, streamUrl, type DownloadProbe } from './urls';

/** `intent` / `save.url` hold the REAL token (Test intent needs it); only red() output is ever displayed or copied. */
interface Snapshot {
  sample: string;
  player: string;
  intent: string;
  testOutcome?: string;
  save?: { url: string; probe: DownloadProbe; verdict: string };
}

/** Last results of this visit; read by the "Copy report" button of the Diagnostics page. */
let last: Snapshot | null = null;

const red = (t: string) => redactWith(t, api.token);

async function sampleItem(): Promise<BaseItemDto | null> {
  try {
    const r = await api.getItems({ includeItemTypes: ['Movie', 'Episode'], recursive: true, limit: 1, fields: ['MediaSources'] });
    const it = r.Items[0];
    if (!it) return null;
    return it.MediaSources?.length ? it : { ...it, ...(await api.getItem(it.Id)) };
  } catch {
    return null;
  }
}

function describe(): { player: string } {
  const prefs = getExternalPrefs();
  const pkg = packageFor(prefs.player, prefs.customPackage);
  return { player: `${playerDef(prefs.player).label}${pkg ? ` (${pkg})` : prefs.player === 'ask' ? '' : ' (invalid package: system chooser)'}, position ${prefs.passPosition ? 'passed' : 'not passed'}` };
}

export function externalPlayerLines(): string[] {
  const d = describe();
  const l = ['== External player / Save to phone =='];
  l.push(`Player: ${d.player}`);
  if (!last) return [...l, 'not run'];
  l.push(`Sample: ${last.sample}`);
  l.push(`Intent (token redacted): ${red(last.intent)}`);
  l.push(`Test intent: ${last.testOutcome ?? 'not run'}`);
  if (last.save) {
    const p = last.save.probe;
    l.push(`Save to phone URL (token redacted): ${red(last.save.url)}`);
    l.push(`Download probe: ${p.status || 'no answer'}${p.error ? ` (${p.error})` : ''}, Content-Length ${p.totalBytes ?? p.contentLength ?? '?'}, Content-Disposition ${p.contentDisposition ?? 'not readable (CORS) or absent'}, Accept-Ranges ${p.acceptRanges ?? '?'}; ${last.save.verdict}`);
  }
  return l;
}

export function ExternalPlayerDiagSection({ onChange }: { onChange?: () => void }) {
  const [snap, setSnap] = useState<Snapshot | null>(last);
  const [busy, setBusy] = useState<'build' | 'test' | 'save' | null>(null);
  const d = describe();

  const set = (s: Snapshot) => {
    last = s;
    setSnap(s);
    onChange?.();
  };

  const build = async (): Promise<Snapshot | null> => {
    const it = await sampleItem();
    if (!it) return null;
    const prefs = getExternalPrefs();
    const pos = prefs.passPosition ? 90_000 : undefined;
    const intent = buildIntentUrl({ url: streamUrl(api, it), player: prefs.player, customPackage: prefs.customPackage, title: it.Name, positionMs: pos });
    return { sample: it.Name ?? it.Id, player: d.player, intent };
  };

  const show = async () => {
    setBusy('build');
    const b = await build();
    setBusy(null);
    if (b) set(b);
    else set({ sample: 'no movie or episode found', player: d.player, intent: '-' });
  };
  const test = async () => {
    // Fires from this tap (user gesture) with the intent built by "Build sample intent".
    if (!snap || snap.intent === '-') return;
    setBusy('test');
    const out = await launchIntent(snap.intent);
    setBusy(null);
    set({ ...snap, testOutcome: out === 'launched' ? 'launched (the page lost focus or visibility: an app or chooser took over)' : 'no handler detected (page stayed visible for 1.5 s)' });
  };
  const probe = async () => {
    setBusy('save');
    const it = await sampleItem();
    if (!it) {
      setBusy(null);
      return;
    }
    const url = downloadUrl(api, it);
    const p = await probeDownload(url);
    const problem = p.status ? downloadProblem(p.status) : p.error ? `no answer: ${p.error}` : 'no answer';
    setBusy(null);
    set({ ...(snap ?? { sample: it.Name ?? it.Id, player: d.player, intent: '-' }), sample: it.Name ?? it.Id, save: { url, probe: p, verdict: problem ?? 'OK: download would start (200/206)' } });
  };

  return (
    <section className="settings__section" aria-label="External player" data-testid="diag-external">
      <h2 className="settings__h2">External player / Save to phone</h2>
      <div className="settings__group">
        <div className="settings__row settings__row--wrap">
          <span className="settings__label">Player</span>
          <span className="settings__value">{d.player}</span>
        </div>
        {snap ? (
          <div className="settings__row settings__row--wrap">
            <span className="settings__label">Intent</span>
            <span className="settings__value settings__break" data-testid="diag-intent">{red(snap.intent)}</span>
          </div>
        ) : null}
        {snap?.testOutcome ? (
          <div className="settings__row settings__row--wrap">
            <span className="settings__label">Test</span>
            <span className="settings__value">{snap.testOutcome}</span>
          </div>
        ) : null}
        {snap?.save ? (
          <div className="settings__row settings__row--wrap">
            <span className="settings__label">Save</span>
            <span className="settings__value settings__break" data-testid="diag-save">
              {red(snap.save.url)} {'->'} {snap.save.probe.status || 'no answer'}; length {snap.save.probe.totalBytes ?? '?'}; disposition {snap.save.probe.contentDisposition ?? 'n/a'}; {snap.save.verdict}
            </span>
          </div>
        ) : null}
        <button type="button" className="settings__row settings__row--button" onClick={() => void show()} disabled={busy !== null} data-testid="diag-ext-build">
          <span className="settings__label">{busy === 'build' ? 'Building...' : 'Build sample intent'}</span>
        </button>
        <button type="button" className="settings__row settings__row--button" onClick={() => void test()} disabled={busy !== null || !snap || snap.intent === '-'} data-testid="diag-ext-test">
          <span className="settings__label">Test intent</span>
        </button>
        <button type="button" className="settings__row settings__row--button" onClick={() => void probe()} disabled={busy !== null} data-testid="diag-ext-probe">
          <span className="settings__label">{busy === 'save' ? 'Probing...' : 'Check Save to phone (range probe)'}</span>
        </button>
      </div>
      <p className="settings__footer">The token is never shown. Test intent opens the sample movie in your chosen player app.</p>
    </section>
  );
}
