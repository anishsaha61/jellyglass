// Diagnostics: probes why artwork fails to load (stale build, mixed content, Local Network Access, token rejected,
// service worker). Plain flat list in the same grouped style as Settings.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { runDiagnostics, reportText, resetApp, maskUrl, type DiagnosticsReport, type Status } from '@/diagnostics/checks';
import { useImageErrors } from '@/store/imageErrors';
import './Settings.css';
import './Diagnostics.css';

const LABEL: Record<Status, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };

export default function Diagnostics() {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const errCount = useImageErrors((s) => s.count);
  const firstUrl = useImageErrors((s) => s.firstUrl);

  const run = async () => {
    setRunning(true);
    setCopied(null);
    try {
      setReport(await runDiagnostics());
    } finally {
      setRunning(false);
    }
  };

  const copy = async () => {
    if (!report) return;
    const text = reportText(report, { imageErrors: errCount, firstFailingUrl: firstUrl });
    try {
      await navigator.clipboard.writeText(text);
      setCopied('Report copied (token redacted).');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      setCopied(ok ? 'Report copied (token redacted).' : 'Copy failed. Select the text manually.');
    }
  };

  const groups = report ? [...new Set(report.results.map((r) => r.group))] : [];

  return (
    <div className="jg-page settings diag">
      <Link to="/settings" className="diag__back">
        Settings
      </Link>
      <h1 className="settings__title">Diagnostics</h1>
      <p className="diag__intro jg-muted">Checks why posters and backdrops may not load on this device. Build {__BUILD_ID__}.</p>

      <section className="settings__section">
        <div className="settings__group">
          <button type="button" className="settings__row settings__row--button" onClick={() => void run()} disabled={running}>
            <span className="settings__label">{running ? 'Running checks...' : 'Run checks'}</span>
          </button>
          <button type="button" className="settings__row settings__row--button" onClick={() => void copy()} disabled={!report}>
            <span className="settings__label">Copy report</span>
          </button>
          <button
            type="button"
            className="settings__row settings__row--button settings__row--danger"
            onClick={() => {
              if (window.confirm('Unregister the service worker, clear all caches and reload?')) void resetApp();
            }}
          >
            Reset app (unregister service worker + clear caches + reload)
          </button>
        </div>
        {copied ? <p className="settings__footer">{copied}</p> : null}
      </section>

      <section className="settings__section">
        <h2 className="settings__h2">Image failures seen by the app</h2>
        <div className="settings__group">
          <div className="settings__row">
            <span className="settings__label">Count since launch</span>
            <span className="settings__value">{errCount}</span>
          </div>
          {firstUrl ? (
            <div className="settings__row settings__row--wrap">
              <span className="settings__label">First failing URL</span>
              <span className="settings__value settings__break">{maskUrl(firstUrl)}</span>
            </div>
          ) : null}
        </div>
      </section>

      {report ? (
        <>
          <section className="settings__section" aria-label="Likely cause">
            <h2 className="settings__h2">Likely cause</h2>
            <div className="settings__group">
              {report.causes.map((c) => (
                <div key={c.title} className="settings__row diag__row">
                  <span className={`diag__badge diag__badge--${c.severity === 'likely' ? 'fail' : 'warn'}`}>{c.severity === 'likely' ? 'LIKELY' : 'MAYBE'}</span>
                  <span className="diag__text">
                    <strong>{c.title}</strong>
                    <span className="diag__detail">{c.fix}</span>
                  </span>
                </div>
              ))}
            </div>
          </section>

          {groups.map((g) => (
            <section className="settings__section" key={g}>
              <h2 className="settings__h2">{g}</h2>
              <div className="settings__group">
                {report.results
                  .filter((r) => r.group === g)
                  .map((r) => (
                    <div key={r.id} className="settings__row diag__row">
                      <span className={`diag__badge diag__badge--${r.status}`}>{LABEL[r.status]}</span>
                      <span className="diag__text">
                        <strong>{r.title}</strong>
                        <span className="diag__detail">{r.detail}</span>
                      </span>
                    </div>
                  ))}
              </div>
            </section>
          ))}
        </>
      ) : null}
    </div>
  );
}
