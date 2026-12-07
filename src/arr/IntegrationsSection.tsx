// OWNER: arr integration. Settings > Integrations: Radarr and Sonarr rows, each opening a connection sheet
// (URL, API key with show/hide, enable toggle, Test connection with a plain-English diagnosis, Save, Remove).
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { GlassButton, GlassInput, GlassSheet } from '@/components/glass';
import { cx } from '@/lib/cx';
import { useOnlineStatus } from '@/offline/useOnlineStatus';
import { isMixed, normalizeArrUrl, testConnection, type TestResult } from './client';
import { invalidateArr } from './hooks';
import { useArrStore, type ArrServiceConfig } from './store';
import { CorsHelpSheet } from './CorsHelpSheet';
import { SERVICE_DEFAULT_PORT, SERVICE_LABEL, type ArrService } from './types';
import '@/pages/Settings.css';
import './arr.css';

function Chevron() {
  return (
    <svg className="settings__chevron" width="8" height="13" viewBox="0 0 8 13" aria-hidden="true">
      <path d="M1.5 1.5 6.5 6.5l-5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function summary(cfg: ArrServiceConfig): string {
  if (!cfg.url || !cfg.apiKey) return 'Set up';
  return cfg.enabled ? 'On' : 'Off';
}

function hostOf(cfg: ArrServiceConfig): string | null {
  if (!cfg.url) return null;
  try {
    const u = new URL(cfg.url);
    return u.host + u.pathname.replace(/\/$/, '');
  } catch {
    return null;
  }
}

export function IntegrationsSection() {
  const radarr = useArrStore((s) => s.radarr);
  const sonarr = useArrStore((s) => s.sonarr);
  const [open, setOpen] = useState<ArrService | null>(null);
  const [cors, setCors] = useState<{ service: ArrService; url: string } | null>(null);
  // Links from error states land on /settings#integrations: bring the section into view.
  useEffect(() => {
    if (window.location.hash !== '#integrations') return;
    const t = window.setTimeout(() => document.getElementById('integrations')?.scrollIntoView({ block: 'start' }), 50);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <section className="settings__section" id="integrations">
      <h2 className="settings__h2">Integrations</h2>
      <div className="settings__group">
        {(['radarr', 'sonarr'] as const).map((s) => {
          const cfg = s === 'radarr' ? radarr : sonarr;
          return (
            <button key={s} type="button" className="settings__row settings__row--button" onClick={() => setOpen(s)} aria-haspopup="dialog">
              <span className="settings__label">
                {SERVICE_LABEL[s]}
                <small className="jg-muted settings__hint">{hostOf(cfg) ?? (s === 'radarr' ? 'Request movies, follow downloads' : 'Request shows, follow downloads')}</small>
              </span>
              <span className={cx('settings__value', cfg.enabled && cfg.url && cfg.apiKey && 'arr-ok-text')}>{summary(cfg)}</span>
              <Chevron />
            </button>
          );
        })}
      </div>
      <p className="settings__footer">
        Jellyglass talks to Radarr and Sonarr straight from this browser. Addresses and API keys are stored on this device only and kept when you sign out.
      </p>
      {open ? (
        <ConnectionSheet
          key={open}
          service={open}
          onClose={() => setOpen(null)}
          onCorsHelp={(url) => {
            setCors({ service: open, url });
            setOpen(null);
          }}
        />
      ) : null}
      <CorsHelpSheet open={!!cors} draft={cors ?? undefined} onClose={() => setCors(null)} />
    </section>
  );
}

function ConnectionSheet({ service, onClose, onCorsHelp }: { service: ArrService; onClose: () => void; onCorsHelp: (draftUrl: string) => void }) {
  const stored = useArrStore((s) => s[service]);
  const setConfig = useArrStore((s) => s.setConfig);
  const remove = useArrStore((s) => s.remove);
  const qc = useQueryClient();
  const online = useOnlineStatus();
  const name = SERVICE_LABEL[service];
  const [url, setUrl] = useState(stored.url);
  const [apiKey, setApiKey] = useState(stored.apiKey);
  const [enabled, setEnabled] = useState(stored.url ? stored.enabled : true);
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const normalized = normalizeArrUrl(url);
  const urlError = url.trim() && !normalized ? 'Not a valid address.' : undefined;
  const key = apiKey.trim();
  const keyError = key && !/^[A-Za-z0-9]{16,64}$/.test(key) ? 'API keys are 32 letters/digits. Check for spaces.' : undefined;
  const dirty = normalized !== stored.url || key !== stored.apiKey || enabled !== stored.enabled;
  useEffect(() => setResult(null), [normalized, key]);

  const test = async () => {
    if (!normalized || !key) return;
    setTesting(true);
    setResult(null);
    try {
      setResult(await testConnection(service, { url: normalized, apiKey: key, enabled: true }));
    } finally {
      setTesting(false);
    }
  };

  const save = () => {
    setConfig(service, { url: normalized, apiKey: key, enabled });
    invalidateArr(qc, service);
    onClose();
  };

  return (
    <GlassSheet open onClose={onClose} title={name} aria-label={`${name} connection`} className="arr-sheet">
      <form
        className="arr-conn"
        onSubmit={(e) => {
          e.preventDefault();
          void test();
        }}
      >
        <GlassInput
          label="Address"
          placeholder={`http://192.168.1.10:${SERVICE_DEFAULT_PORT[service]}`}
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onBlur={() => normalized && setUrl(normalized)}
          error={urlError}
          hint={
            normalized && isMixed(normalized)
              ? `This page is https and ${name} is http: the browser may block it (mixed content). Test to find out.`
              : `Include the URL base if ${name} has one, e.g. http://host:${SERVICE_DEFAULT_PORT[service]}/${service}`
          }
        />
        <div className="arr-conn__key">
          <GlassInput
            label="API key"
            type={showKey ? 'text' : 'password'}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            error={keyError}
            hint={`${name} > Settings > General > Security > API Key`}
          />
          <GlassButton size="sm" className="arr-conn__show" onClick={() => setShowKey((v) => !v)} aria-pressed={showKey}>
            {showKey ? 'Hide' : 'Show'}
          </GlassButton>
        </div>
        <div className="settings__group arr-form__group">
          <label className="settings__row arr-form__row">
            <span className="settings__label">
              Enabled
              <small className="jg-muted settings__hint">Show requests, downloads and Manage controls for {name}.</small>
            </span>
            <input type="checkbox" role="switch" className="settings__switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          </label>
        </div>

        {result ? <TestOutcome service={service} result={result} onCorsHelp={() => onCorsHelp(normalized)} /> : null}

        <div className="arr-sheet__actions">
          <GlassButton type="submit" disabled={!normalized || !key || testing || !online}>
            {testing ? 'Testing…' : 'Test connection'}
          </GlassButton>
          <GlassButton variant="primary" onClick={save} disabled={!normalized || !key || !!keyError || !dirty}>
            Save
          </GlassButton>
        </div>
        {!online ? <p className="settings__footer">You're offline: connect to test.</p> : null}
        {stored.url || stored.apiKey ? (
          confirmRemove ? (
            <div className="arr-conn__remove">
              <span className="jg-muted">Remove the {name} address and API key from this device?</span>
              <GlassButton size="sm" onClick={() => setConfirmRemove(false)}>
                Keep
              </GlassButton>
              <GlassButton
                size="sm"
                className="glass-button--danger"
                onClick={() => {
                  remove(service);
                  invalidateArr(qc, service);
                  onClose();
                }}
              >
                Remove
              </GlassButton>
            </div>
          ) : (
            <button type="button" className="link-button arr-conn__remove-link" onClick={() => setConfirmRemove(true)}>
              Remove {name} from this device
            </button>
          )
        ) : null}
      </form>
    </GlassSheet>
  );
}

function TestOutcome({ service, result, onCorsHelp }: { service: ArrService; result: TestResult; onCorsHelp: () => void }) {
  const name = SERVICE_LABEL[service];
  if (result.ok && result.status) {
    return (
      <div className="arr-test arr-test--ok" role="status">
        <strong>
          Connected to {result.status.appName} {result.status.version}
        </strong>
        {result.status.instanceName && result.status.instanceName !== result.status.appName ? <span className="jg-muted">{result.status.instanceName}</span> : null}
        <span className="jg-muted">Save to start using it.</span>
      </div>
    );
  }
  if (result.wrongApp && result.status) {
    return (
      <div className="arr-test arr-test--warn" role="alert">
        <strong>That's {result.status.appName}, not {name}</strong>
        <span className="jg-muted">The address answers, but it belongs to {result.status.appName}. Use {name}'s address instead.</span>
      </div>
    );
  }
  const x = result.explanation;
  return (
    <div className="arr-test arr-test--bad" role="alert" data-kind={result.error?.kind}>
      <strong>{x?.title ?? 'Connection failed'}</strong>
      {x?.detail ? <span className="jg-muted">{x.detail}</span> : null}
      {x?.fixes.length ? (
        <ul>
          {x.fixes.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      ) : null}
      {result.error?.kind === 'cors' ? (
        <GlassButton size="sm" variant="primary" onClick={onCorsHelp}>
          Fix CORS
        </GlassButton>
      ) : null}
    </div>
  );
}
