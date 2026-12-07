// Diagnostics: probes why artwork fails to load (stale build, mixed content, Local Network Access, token rejected,
// service worker). Plain flat list in the same grouped style as Settings.
import { useRef, useState } from 'react';
import { runDiagnostics, reportText, resetApp, maskUrl, type DiagnosticsReport, type Status } from '@/diagnostics/checks';
import { keepAliveLines } from '@/diagnostics/keepAliveDiag';
import {
  bgFetchLines,
  runBackgroundFetchTest,
  runSpeedTest,
  speedTestLines,
  type BgFetchResult,
  type SpeedProgress,
  type SpeedTestResult,
} from '@/diagnostics/speedTest';
import { probeKeepAliveAudio } from '@/offline/keepAlive';
import { useImageErrors } from '@/store/imageErrors';
import './Settings.css';
import './Diagnostics.css';

const LABEL: Record<Status, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };

export default function Diagnostics() {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [speed, setSpeed] = useState<SpeedTestResult | null>(null);
  const [speedProgress, setSpeedProgress] = useState<SpeedProgress | null>(null);
  const [speedRunning, setSpeedRunning] = useState(false);
  const speedCtrl = useRef<AbortController | null>(null);
  const [bg, setBg] = useState<BgFetchResult | null>(null);
  const [bgRunning, setBgRunning] = useState(false);
  const [kaTick, setKaTick] = useState(0);
  const [kaProbe, setKaProbe] = useState<string | null>(null);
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

  const startSpeed = async () => {
    const ctrl = new AbortController();
    speedCtrl.current = ctrl;
    setSpeed(null);
    setSpeedProgress(null);
    setSpeedRunning(true);
    try {
      setSpeed(await runSpeedTest({ signal: ctrl.signal, onProgress: setSpeedProgress }));
    } finally {
      setSpeedRunning(false);
      setSpeedProgress(null);
    }
  };

  const startBg = async () => {
    setBgRunning(true);
    setBg(null);
    try {
      setBg(await runBackgroundFetchTest(new AbortController().signal));
    } finally {
      setBgRunning(false);
    }
  };

  const probeAudio = async () => {
    const r = await probeKeepAliveAudio();
    setKaProbe(r.ok ? 'Silent audio can play on this device.' : `Silent audio was blocked: ${r.error ?? 'unknown'}`);
    setKaTick((n) => n + 1);
  };

  const copy = async () => {
    if (!report) return;
    const text = reportText(report, {
      imageErrors: errCount,
      firstFailingUrl: firstUrl,
      extraSections: [
        ['== Download speed test ==', ...(speed ? speedTestLines(speed) : ['not run'])],
        ['== Background fetch test ==', ...(bg ? bgFetchLines(bg) : ['not run'])],
        ['== Keep-alive / page lifecycle ==', ...keepAliveLines()],
      ],
    });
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


      <section className="settings__section" aria-label="Download speed test">
        <h2 className="settings__h2">Download speed test</h2>
        <div className="settings__group">
          {speedRunning ? (
            <button type="button" className="settings__row settings__row--button settings__row--danger" onClick={() => speedCtrl.current?.abort()}>
              Cancel test
            </button>
          ) : (
            <button type="button" className="settings__row settings__row--button" onClick={() => void startSpeed()}>
              <span className="settings__label">Run download speed test</span>
            </button>
          )}
          {speedRunning && speedProgress ? (
            <div className="settings__row diag__row">
              <span className="diag__text">
                <strong>
                  Stage {speedProgress.stage} of {speedProgress.stages}: {speedProgress.streams} stream{speedProgress.streams > 1 ? 's' : ''}
                </strong>
                <progress max={speedProgress.stageBytes} value={speedProgress.bytes} style={{ width: '100%' }} />
                <span className="diag__detail">{speedProgress.mbps.toFixed(1)} MB/s so far</span>
              </span>
            </div>
          ) : null}
          {speed ? (
            <>
              {speed.stages.map((st) => (
                <div key={st.streams} className="settings__row diag__row">
                  <span className="diag__text">
                    <strong>
                      {st.streams} stream{st.streams > 1 ? 's' : ''}: {st.mbps.toFixed(1)} MB/s
                    </strong>
                    <span className="diag__detail">
                      {(st.bytes / 1e6).toFixed(0)} MB in {st.seconds.toFixed(1)} s{st.note ? ` (${st.note})` : ''}
                    </span>
                  </span>
                </div>
              ))}
              <div className="settings__row diag__row">
                <span className="diag__text">
                  <strong>{speed.cancelled ? 'Cancelled' : speed.error ? 'Ended early' : 'What this means'}</strong>
                  <span className="diag__detail">{speed.verdict}</span>
                  <span className="diag__detail">Used {(speed.totalBytes / 1e6).toFixed(0)} MB of mobile data/Wi-Fi from "{speed.item}".</span>
                </span>
              </div>
            </>
          ) : null}
        </div>
        <p className="settings__footer">
          Reads about 48 MB of your first large movie using 1, then 4, then 8 parallel streams (never more than 200 MB in total) and shows MB/s for each. For the cleanest answer run it
          on the home Wi-Fi with Tailscale ON, then again with Tailscale OFF, and once on 5 GHz.
        </p>
      </section>

      <section className="settings__section" aria-label="Background fetch test">
        <h2 className="settings__h2">Background fetch test</h2>
        <div className="settings__group">
          <button type="button" className="settings__row settings__row--button" onClick={() => void startBg()} disabled={bgRunning}>
            <span className="settings__label">{bgRunning ? 'Testing (up to 20 s)...' : 'Run background fetch test (1 MB)'}</span>
          </button>
          {bg ? (
            <div className="settings__row diag__row">
              <span className={`diag__badge diag__badge--${bg.outcome === 'success' ? 'pass' : bg.outcome === 'unsupported' ? 'warn' : 'fail'}`}>{bg.outcome === 'success' ? 'PASS' : bg.outcome === 'unsupported' ? 'N/A' : 'FAIL'}</span>
              <span className="diag__text">
                <strong>{bg.detail}</strong>
                {bg.mixedContentLikely ? <span className="diag__detail">Your Jellyfin address is plain http while the app is https. Browsers commonly block background fetches across that boundary; serving Jellyfin over HTTPS fixes it.</span> : null}
                <span className="diag__detail">{bg.outcome === 'success' ? 'Large downloads now use Background Fetch automatically, which keeps going with the screen off.' : 'Downloads keep using the in-page downloader with keep-alive.'}</span>
              </span>
            </div>
          ) : null}
        </div>
      </section>

      <section className="settings__section" aria-label="Keep-alive">
        <h2 className="settings__h2">Keep-alive and screen-off</h2>
        <div className="settings__group">
          <button type="button" className="settings__row settings__row--button" onClick={() => void probeAudio()}>
            <span className="settings__label">Test silent audio playback</span>
          </button>
          <button type="button" className="settings__row settings__row--button" onClick={() => setKaTick((n) => n + 1)}>
            <span className="settings__label">Refresh status</span>
          </button>
          <div className="settings__row settings__row--wrap diag__row" data-tick={kaTick}>
            <span className="diag__text">
              {kaProbe ? <strong>{kaProbe}</strong> : null}
              <span className="diag__detail" style={{ whiteSpace: 'pre-wrap' }}>
                {keepAliveLines(25).join('\n')}
              </span>
            </span>
          </div>
        </div>
        <p className="settings__footer">Start a download, switch the screen off for a minute, come back, press Refresh status: the counters and log show what happened while the page was hidden.</p>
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
