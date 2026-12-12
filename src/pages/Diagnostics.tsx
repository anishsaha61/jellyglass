// Diagnostics: probes why artwork fails to load (stale build, mixed content, Local Network Access, token rejected,
// service worker). Plain flat list in the same grouped style as Settings.
import { useRef, useState, useSyncExternalStore } from 'react';
import { navLensBudget, subscribeNavLensBudget, useGlass } from '@/lib/glass';
import { runDiagnostics, reportText, resetApp, maskUrl, type DiagnosticsReport, type Status } from '@/diagnostics/checks';
import { keepAliveLines } from '@/diagnostics/keepAliveDiag';
import {
  bgFetchLines,
  runBackgroundFetchTest,
  runSpeedTest,
  runStorageWriteTest,
  speedTestLines,
  stageDetail,
  stageLabel,
  storageTestLines,
  storageVerdict,
  type BgFetchResult,
  type SpeedProgress,
  type SpeedTestResult,
  type StorageTestResult,
} from '@/diagnostics/speedTest';
import { probeKeepAliveAudio } from '@/offline/keepAlive';
import { getDownloadStatsSnapshot, useDownloadStore } from '@/offline/downloads';
import { offlinePlayLines, runOfflinePlaybackTest, type OfflinePlayTestResult } from '@/diagnostics/offlinePlayTest';
import { statsLines } from '@/offline/downloadStats';
import { audioSpeedLines, runAudioSpeedTest, type AudioSpeedResult } from '@/diagnostics/audioSpeedTest';
import { audioCaps, capsLines, readServerPerf } from '@/offline/audioExtract';
import { sidecarRunnerState } from '@/offline/sidecars';
import { sidecarLines } from '@/offline/sidecarStats';
import { useImageErrors } from '@/store/imageErrors';
import { describeGesture, gestureLines, gestureLog, gestureVersion, getPagerState, subscribeGestures } from '@/lib/gestures/diag';
import { ExternalPlayerDiagSection, externalPlayerLines } from '@/external/ExternalDiag';
import './Settings.css';
import './Diagnostics.css';

const LABEL: Record<Status, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' };

const budgetSnapshot = () => JSON.stringify(navLensBudget());

/** Live glass state: applied mode, why, and the refraction lens budget (lib/glass/navLens.ts). */
function GlassSection() {
  const g = useGlass();
  const budget = JSON.parse(useSyncExternalStore(subscribeNavLensBudget, budgetSnapshot, budgetSnapshot)) as ReturnType<typeof navLensBudget>;
  const used = budget.active + budget.external;
  const mode = g.mode === 'liquid' ? 'Liquid (refraction)' : g.mode === 'frosted' ? 'Frosted (blur)' : 'Solid (opaque)';
  return (
    <section className="settings__section" aria-label="Glass">
      <h2 className="settings__h2">Glass</h2>
      <div className="settings__group">
        <div className="settings__row">
          <span className="settings__label">Mode</span>
          <span className="settings__value">
            {mode}
            {g.preference === 'auto' ? ' (auto)' : ''}
          </span>
        </div>
        <div className="settings__row">
          <span className="settings__label">Active lenses</span>
          <span className="settings__value" data-testid="glass-lens-count">
            {used} of {budget.max}
            {budget.over ? `, ${budget.over} over budget (frosted)` : ''}
          </span>
        </div>
        <div className="settings__row settings__row--wrap">
          <span className="settings__label">Lensed now</span>
          <span className="settings__value">{budget.surfaces.length ? budget.surfaces.join(', ') : g.mode === 'liquid' ? 'none' : 'none (not in liquid mode)'}</span>
        </div>
        <div className="settings__row">
          <span className="settings__label">Refraction support</span>
          <span className="settings__value">{g.supportsRefraction ? 'Yes (Chromium)' : 'No (frosted fallback)'}</span>
        </div>
        <div className="settings__row">
          <span className="settings__label">Reduced transparency</span>
          <span className="settings__value">{g.reducedTransparency ? 'On (solid materials)' : 'Off'}</span>
        </div>
        <div className="settings__row">
          <span className="settings__label">Reduced motion</span>
          <span className="settings__value">{g.reducedMotion ? 'On' : 'Off'}</span>
        </div>
      </div>
      <p className="settings__footer">At most {budget.max} refraction lenses run at once; the rest fall back to frosted glass. Updates live.</p>
    </section>
  );
}

/** Swipe pager state + the last gestures (lib/gestures/diag.ts), live. */
function GesturesSection() {
  useSyncExternalStore(subscribeGestures, gestureVersion, gestureVersion);
  const p = getPagerState();
  const last = gestureLog().slice(-5).reverse();
  return (
    <section className="settings__section" aria-label="Gestures">
      <h2 className="settings__h2">Gestures</h2>
      <div className="settings__group">
        <div className="settings__row">
          <span className="settings__label">Swipe between tabs</span>
          <span className="settings__value" data-testid="gesture-pager-enabled">
            {p.enabled ? 'On' : 'Off'}
          </span>
        </div>
        <div className="settings__row">
          <span className="settings__label">Current tab</span>
          <span className="settings__value">{p.tab ?? 'none (not a tab page)'}</span>
        </div>
        <div className="settings__row settings__row--wrap">
          <span className="settings__label">Kept in memory</span>
          <span className="settings__value">{p.mounted.length ? p.mounted.join(', ') : 'none'}</span>
        </div>
        <div className="settings__row settings__row--wrap">
          <span className="settings__label">Last gestures</span>
          <span className="settings__value settings__break" data-testid="gesture-last">
            {last.length ? last.map((g, i) => <span key={i} className="diag__gesture">{describeGesture(g)}</span>) : 'none yet'}
          </span>
        </div>
      </div>
      <p className="settings__footer">Swipe on a tab screen, then come back here. Copy report includes the last 10 gestures.</p>
    </section>
  );
}

export default function Diagnostics() {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [speed, setSpeed] = useState<SpeedTestResult | null>(null);
  const [speedProgress, setSpeedProgress] = useState<SpeedProgress | null>(null);
  const [speedRunning, setSpeedRunning] = useState(false);
  const speedCtrl = useRef<AbortController | null>(null);
  const [bg, setBg] = useState<BgFetchResult | null>(null);
  const [store, setStore] = useState<StorageTestResult | null>(null);
  const [storeRunning, setStoreRunning] = useState(false);
  const [bgRunning, setBgRunning] = useState(false);
  const [kaTick, setKaTick] = useState(0);
  const [kaProbe, setKaProbe] = useState<string | null>(null);
  const [play, setPlay] = useState<OfflinePlayTestResult | null>(null);
  const [playRunning, setPlayRunning] = useState(false);
  const [aspeed, setAspeed] = useState<AudioSpeedResult | null>(null);
  const [aspeedLine, setAspeedLine] = useState<string | null>(null);
  const aspeedCtrl = useRef<AbortController | null>(null);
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

  const startStore = async () => {
    setStoreRunning(true);
    setStore(null);
    try {
      setStore(await runStorageWriteTest(new AbortController().signal));
    } finally {
      setStoreRunning(false);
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

  const startPlay = async () => {
    setPlayRunning(true);
    setPlay(null);
    try {
      setPlay(await runOfflinePlaybackTest());
    } catch (e) {
      setPlay({ item: null, steps: [], summary: `Test crashed: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setPlayRunning(false);
    }
  };

  const startAudioSpeed = async () => {
    if (aspeedCtrl.current) {
      aspeedCtrl.current.abort();
      return;
    }
    const ctrl = new AbortController();
    aspeedCtrl.current = ctrl;
    setAspeed(null);
    setAspeedLine('Starting...');
    try {
      setAspeed(await runAudioSpeedTest({ signal: ctrl.signal, onProgress: setAspeedLine }));
    } catch (e) {
      setAspeed({ item: null, runtimeSec: 0, fileBytes: 0, track: '', probes: [], summary: [], error: e instanceof Error ? e.message : String(e) });
    } finally {
      aspeedCtrl.current = null;
      setAspeedLine(null);
    }
  };

  const probeAudio = async () => {
    const r = await probeKeepAliveAudio();
    setKaProbe(r.ok ? 'Silent audio can play on this device.' : `Silent audio was blocked: ${r.error ?? 'unknown'}`);
    setKaTick((n) => n + 1);
  };

  const copy = async () => {
    if (!report) return;
    const caps = await audioCaps().catch(() => null);
    const runner = sidecarRunnerState();
    const perf = readServerPerf();
    const text = reportText(report, {
      imageErrors: errCount,
      firstFailingUrl: firstUrl,
      extraSections: [
        ['== Download speed test ==', ...(speed ? speedTestLines(speed) : ['not run'])],
        ['== Storage write speed test ==', ...(store ? storageTestLines(store, speed) : ['not run'])],
        [
          '== Download engine (measured, this session) ==',
          ...(() => {
            const snap = getDownloadStatsSnapshot();
            return snap.length ? snap.flatMap((d) => [`${d.name.slice(0, 40)} [${d.status}]`, ...statsLines(d.stats).map((l) => `  ${l}`)]) : ['no download ran in this session'];
          })(),
        ],
        ['== Background fetch test ==', ...(bg ? bgFetchLines(bg) : ['not run'])],
        ['== Offline playback test ==', ...(play ? offlinePlayLines(play) : ['not run'])],
        ['== Audio track speed test ==', ...(aspeed ? audioSpeedLines(aspeed) : ['not run'])],
        [
          '== Offline audio tracks (sidecars) ==',
          ...(caps ? capsLines(caps) : ['capabilities not measured']),
          `Runner: local ${runner.local ?? 'idle'}, server ${runner.server ?? 'idle'}`,
          `Server speed remembered: conversion ${perf.transcodeRtx ? `${perf.transcodeRtx.toFixed(2)}x real time (${perf.transcodeAt ?? '?'})` : 'not measured'}, copy ${perf.remuxBps ? `${(perf.remuxBps / 1e6).toFixed(1)} MB/s (${perf.remuxAt ?? '?'})` : 'not measured'}`,
          ...(() => {
            const recs = Object.values(useDownloadStore.getState().records).filter((r) => r.sidecars?.length);
            return recs.length ? recs.flatMap((r) => [`${(r.item.Name ?? r.itemId).slice(0, 40)} [${r.status}]`, ...(r.sidecars ?? []).flatMap((sc) => sidecarLines(sc).map((l) => `  ${l}`))]) : ['no extra tracks'];
          })(),
        ],
        [
          '== Downloads (offline playback facts) ==',
          ...(() => {
            const done = Object.values(useDownloadStore.getState().records).filter((r) => r.status === 'done');
            return done.length
              ? done.map(
                  (r) =>
                    `${(r.item.Name ?? r.itemId).slice(0, 40)} | ${r.kind ?? '?'} ${r.variant ?? 'original'} ${r.storage ?? 'cache'} ${r.size} B ${r.segCount ?? '-'}x${r.segSize ?? '-'} ${r.mimeType ?? '?'} | format: ${r.compat ? `${r.compat.verdict} (${r.compat.summary})` : 'not recorded'} | stored: ${r.verify ? (r.verify.ok ? 'ok' : `PROBLEM ${r.verify.problems.join(' ')}`) : 'not checked'} | last play: ${r.lastPlayback ? `${r.lastPlayback.ok ? 'ok' : 'FAILED'} via ${r.lastPlayback.via}: ${r.lastPlayback.message}${r.lastPlayback.warnings?.length ? ` [${r.lastPlayback.warnings.join(' ')}]` : ''}` : 'never'}`,
                )
              : ['no completed downloads'];
          })(),
        ],
        ['== Keep-alive / page lifecycle ==', ...keepAliveLines()],
        ['== Gestures (swipe pager) ==', ...gestureLines()],
        externalPlayerLines(),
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

      <GlassSection />

      <GesturesSection />

      <ExternalPlayerDiagSection />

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
                  {speedProgress.cached ? ' (re-read, server cache)' : ''}
                </strong>
                <progress max={speedProgress.stageBytes} value={speedProgress.bytes} style={{ width: '100%' }} />
                <span className="diag__detail">{speedProgress.mbps.toFixed(1)} MB/s so far</span>
              </span>
            </div>
          ) : null}
          {speed ? (
            <>
              {speed.stages.map((st) => (
                <div key={`${st.streams}-${st.cached ? 'c' : 'f'}`} className="settings__row diag__row">
                  <span className="diag__text">
                    <strong>
                      {stageLabel(st)}: {st.mbps.toFixed(1)} MB/s
                    </strong>
                    <span className="diag__detail">{stageDetail(st)}</span>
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
          Reads about 48 MB of your first large movie with 1, 4 and 8 parallel streams, then re-reads the first part with 4 streams (about 190 MB in total, never more than 200 MB) and
          shows MB/s for each. Only the network is measured: nothing is saved. If all stages are about the same, more connections cannot help; the re-read tells the server's disk apart
          from the Wi-Fi / network.
        </p>
      </section>

      <section className="settings__section" aria-label="Storage write speed test">
        <h2 className="settings__h2">Storage write speed test</h2>
        <div className="settings__group">
          <button type="button" className="settings__row settings__row--button" onClick={() => void startStore()} disabled={storeRunning}>
            <span className="settings__label">{storeRunning ? 'Writing 128 MB...' : 'Run storage write speed test'}</span>
          </button>
          {store ? (
            <>
              {store.error ? null : (
                <>
                  <div className="settings__row diag__row">
                    <span className="diag__text">
                      <strong>One segment per write: {store.oneByOneMBps.toFixed(1)} MB/s</strong>
                      <span className="diag__detail">
                        {store.blobs / 2} x 8 MiB, average {store.avgWriteMs.toFixed(0)} ms, slowest {store.maxWriteMs.toFixed(0)} ms per write
                      </span>
                    </span>
                  </div>
                  <div className="settings__row diag__row">
                    <span className="diag__text">
                      <strong>Four segments per write: {store.batchedMBps.toFixed(1)} MB/s</strong>
                      <span className="diag__detail">How the downloader writes when segments queue up</span>
                    </span>
                  </div>
                </>
              )}
              <div className="settings__row diag__row">
                <span className="diag__text">
                  <strong>{store.error ? 'Failed' : 'What this means'}</strong>
                  <span className="diag__detail">{storageVerdict(store, speed)}</span>
                </span>
              </div>
            </>
          ) : null}
        </div>
        <p className="settings__footer">
          Writes 16 blocks of 8 MiB random data into the app's offline storage (IndexedDB) the same way downloads are saved, measures MB/s, then deletes them. Compare with the download
          speed test: if storage is several times faster than the network, the phone's storage is not what slows downloads.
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

      <section className="settings__section" aria-label="Offline playback test">
        <h2 className="settings__h2">Offline playback test</h2>
        <div className="settings__group">
          <button type="button" className="settings__row settings__row--button" onClick={() => void startPlay()} disabled={playRunning}>
            <span className="settings__label">{playRunning ? 'Testing (up to a minute)...' : 'Run offline playback test'}</span>
          </button>
          {play ? (
            <>
              <div className="settings__row diag__row">
                <span className="diag__text">
                  <strong>{play.summary}</strong>
                </span>
              </div>
              {play.steps.map((st, i) => (
                <div key={`${st.label}-${i}`} className="settings__row diag__row">
                  <span className={`diag__badge diag__badge--${st.status === 'info' ? 'warn' : st.status}`}>{st.status === 'info' ? 'INFO' : LABEL[st.status]}</span>
                  <span className="diag__text">
                    <strong>{st.label}</strong>
                    <span className="diag__detail">{st.detail}</span>
                  </span>
                </div>
              ))}
            </>
          ) : null}
        </div>
        <p className="settings__footer">
          Takes your newest downloaded video and checks the stored data, opens it without copying, asks the browser about its format, then plays 3 seconds and
          seeks to the middle in a hidden, muted player (local file, then the service-worker route). It also reports whether this browser can switch the
          audio tracks inside a file, lists the downloaded extra audio tracks / subtitles, and plays one extra audio track for 3 seconds in sync with the
          video (drift measured). Works offline. Copy report includes the result.
        </p>
      </section>

      <section className="settings__section" aria-label="Audio track speed test">
        <h2 className="settings__h2">Audio track speed test</h2>
        <div className="settings__group">
          <button type="button" className="settings__row settings__row--button" onClick={() => void startAudioSpeed()}>
            <span className="settings__label">{aspeedLine ? 'Stop test' : 'Run audio track speed test'}</span>
          </button>
          {aspeedLine ? (
            <div className="settings__row diag__row">
              <span className="diag__text">
                <span className="diag__detail">{aspeedLine}</span>
              </span>
            </div>
          ) : null}
          {aspeed ? (
            <div className="settings__row settings__row--wrap diag__row" data-testid="audio-speed-result">
              <span className="diag__text">
                {aspeed.error ? <strong>{aspeed.error}</strong> : <strong>{aspeed.summary[0]}</strong>}
                <span className="diag__detail" style={{ whiteSpace: 'pre-wrap' }}>
                  {audioSpeedLines(aspeed).join('\n')}
                </span>
              </span>
            </div>
          ) : null}
        </div>
        <p className="settings__footer">
          Asks your server for the start of an extra audio track of your first downloaded film (about 90 s of audio, at most a minute), the same way the app
          does when a track cannot be taken from the download, and measures how fast the server makes it as a multiple of real time. A second short run
          measures the route where the server copies the video instead of decoding it. The app remembers the result for its time estimates.
        </p>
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
