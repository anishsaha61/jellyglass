// Diagnostics > Offline playback test: takes the newest downloaded video (else a track) and checks, step by step, what
// the player does with it: the stored data (integrity), assembling the file without copying it, what the browser says
// about the format, a real 3-second play and a seek in a hidden muted element (Blob URL, then the service-worker
// byte-range route), with the MediaError if any. Plays nothing aloud and changes nothing except the "last checked" facts.
import { analyzeCompatAsync, deviceDecoderLines, videoCodecString } from '@/offline/compat';
import { lastOnlineMethod, onlineDirectPlay, onlineFactText } from '@/offline/onlineMirror';
import { getDownloadBlob, listDownloads, verifyDownload, type DownloadRecord } from '@/offline/downloads';
import { describeMediaError, silentProblems, swMediaUrl, swPlaybackAvailable } from '@/offline/playback';
import { embeddedAudioIndexOf, openSidecar, trackOptions } from '@/offline/sidecars';
import { SidecarSync } from '@/player/sidecarSync';

export type StepStatus = 'pass' | 'warn' | 'fail' | 'info';
export interface PlayStep {
  label: string;
  status: StepStatus;
  detail: string;
}
export interface OfflinePlayTestResult {
  item: string | null;
  steps: PlayStep[];
  /** One sentence: the most important finding. */
  summary: string;
}

const MiB = 1024 * 1024;
const mb = (n: number) => `${(n / MiB).toFixed(n >= 100 * MiB ? 0 : 1)} MiB`;

function waitEvent(el: HTMLMediaElement, ok: (keyof HTMLMediaElementEventMap)[], ms: number, until?: () => boolean): Promise<string> {
  return new Promise((resolve) => {
    const offs: Array<() => void> = [];
    const done = (why: string) => {
      clearTimeout(t);
      offs.forEach((f) => f());
      resolve(why);
    };
    const t = setTimeout(() => done('timeout'), ms);
    const onErr = () => done('error');
    el.addEventListener('error', onErr);
    offs.push(() => el.removeEventListener('error', onErr));
    for (const name of ok) {
      const h = () => {
        if (!until || until()) done(name);
      };
      el.addEventListener(name, h);
      offs.push(() => el.removeEventListener(name, h));
    }
  });
}

/** Load, play ~3 s, seek to the middle; report what happened. */
async function playProbe(label: string, src: string, rec: DownloadRecord): Promise<PlayStep[]> {
  const steps: PlayStep[] = [];
  const el = document.createElement(rec.kind === 'audio' ? 'audio' : 'video') as HTMLVideoElement;
  el.muted = true;
  el.preload = 'auto';
  el.setAttribute('playsinline', '');
  el.style.cssText = 'position:fixed;left:-10000px;top:0;width:160px;height:90px;opacity:0;pointer-events:none';
  document.body.appendChild(el);
  const t0 = performance.now();
  try {
    el.src = src;
    const meta = await waitEvent(el, ['loadedmetadata'], 20000);
    if (meta !== 'loadedmetadata') {
      steps.push({ label: `${label}: open`, status: 'fail', detail: meta === 'error' ? describeMediaError(el.error) : 'no metadata after 20 s (stalled)' });
      return steps;
    }
    const dur = el.duration;
    steps.push({
      label: `${label}: open`,
      status: 'pass',
      detail: `metadata after ${Math.round(performance.now() - t0)} ms; duration ${Number.isFinite(dur) ? `${dur.toFixed(1)} s` : String(dur)}${rec.kind !== 'audio' ? `; picture ${el.videoWidth}x${el.videoHeight}` : ''}`,
    });
    const start = el.currentTime;
    void el.play().catch(() => undefined);
    const played = await waitEvent(el, ['timeupdate'], 15000, () => el.currentTime >= start + 2.5);
    if (played !== 'timeupdate') {
      steps.push({ label: `${label}: play 3 s`, status: 'fail', detail: played === 'error' ? describeMediaError(el.error) : `stuck at ${el.currentTime.toFixed(2)} s (readyState ${el.readyState}, networkState ${el.networkState})` });
      return steps;
    }
    const silent = silentProblems(el, rec);
    steps.push({ label: `${label}: play 3 s`, status: silent.length ? 'warn' : 'pass', detail: silent.length ? silent.join(' ') : `played to ${el.currentTime.toFixed(1)} s` });
    const target = Number.isFinite(dur) && dur > 10 ? dur * 0.5 : start + 5;
    const ts = performance.now();
    el.currentTime = target;
    const seeked = await waitEvent(el, ['seeked'], 15000);
    if (seeked !== 'seeked') {
      steps.push({ label: `${label}: seek to middle`, status: 'fail', detail: seeked === 'error' ? describeMediaError(el.error) : 'no "seeked" after 15 s' });
      return steps;
    }
    const after = el.currentTime;
    const moved = await waitEvent(el, ['timeupdate'], 8000, () => el.currentTime > after + 0.5);
    steps.push({
      label: `${label}: seek to middle`,
      status: moved === 'timeupdate' ? 'pass' : 'warn',
      detail: `at ${after.toFixed(1)} s after ${Math.round(performance.now() - ts)} ms${moved === 'timeupdate' ? ', playing on' : moved === 'error' ? `, then ${describeMediaError(el.error)}` : ', but it did not continue playing'}`,
    });
  } finally {
    el.pause();
    el.removeAttribute('src');
    try {
      el.load();
    } catch {
      /* ignore */
    }
    el.remove();
  }
  return steps;
}

/** First 64 KiB: is it a well-formed MKV (EBML header + DocType + Segment) or MP4 (ftyp, where is moov)? */
async function headerStep(blob: Blob): Promise<PlayStep> {
  let b: Uint8Array;
  try {
    b = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
  } catch (e) {
    return { label: 'File header (first 64 KiB)', status: 'fail', detail: `cannot be read: ${e instanceof Error ? e.message : String(e)}` };
  }
  const hex = [...b.slice(0, 16)].map((x) => x.toString(16).padStart(2, '0')).join(' ');
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    // EBML: find DocType (0x4282) and the Segment element (0x18538067)
    let docType = '?';
    for (let i = 4; i < Math.min(b.length - 3, 64); i++) {
      if (b[i] === 0x42 && b[i + 1] === 0x82) {
        const len = b[i + 2]! & 0x7f;
        docType = String.fromCharCode(...b.slice(i + 3, i + 3 + len));
        break;
      }
    }
    let seg = -1;
    for (let i = 4; i < b.length - 4; i++) if (b[i] === 0x18 && b[i + 1] === 0x53 && b[i + 2] === 0x80 && b[i + 3] === 0x67) { seg = i; break; }
    const ok = (docType === 'matroska' || docType === 'webm') && seg > 0;
    return { label: 'File header (first 64 KiB)', status: ok ? 'pass' : 'fail', detail: `EBML header, DocType "${docType}", Segment ${seg > 0 ? `at byte ${seg}` : 'NOT found'} [${hex}]` };
  }
  const box = String.fromCharCode(b[4]!, b[5]!, b[6]!, b[7]!);
  if (box === 'ftyp') {
    const brand = String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!);
    let moov = -1;
    for (let i = 0; i < b.length - 4; i++) if (b[i] === 0x6d && b[i + 1] === 0x6f && b[i + 2] === 0x6f && b[i + 3] === 0x76) { moov = i - 4; break; }
    return { label: 'File header (first 64 KiB)', status: 'pass', detail: `MP4, brand "${brand}", moov ${moov >= 0 ? `at byte ${moov} (start)` : 'not in the first 64 KiB (at the end: needs a seek, fine with Range)'} [${hex}]` };
  }
  return { label: 'File header (first 64 KiB)', status: 'warn', detail: `not MKV or MP4: ${hex}` };
}

export async function runOfflinePlaybackTest(itemId?: string): Promise<OfflinePlayTestResult> {
  const steps: PlayStep[] = [];
  steps.push({ label: 'Device decoders (canPlayType / MediaCapabilities)', status: 'info', detail: (await deviceDecoderLines()).join('; ') });
  const all = await listDownloads();
  const rec = itemId ? all.find((r) => r.itemId === itemId) : (all.find((r) => r.kind === 'video') ?? all[0]);
  if (!rec) return { item: null, steps: [...steps, { label: 'Download', status: 'info', detail: 'No completed download on this device. Download a movie first.' }], summary: 'Nothing to test.' };

  const name = rec.item.Name ?? rec.itemId;
  steps.push({
    label: 'Download',
    status: 'info',
    detail: `"${name}" (${rec.kind ?? '?'}${rec.variant === 'compatible' ? ', compatible copy' : ''}), ${mb(rec.size)}, ${rec.storage === 'idb' ? `${rec.segCount ?? '?'} parts of ${mb(rec.segSize ?? 0)} in IndexedDB` : 'legacy Cache API entry'}, type ${rec.mimeType ?? '?'} / ${rec.container ?? '?'}`,
  });

  // 1. Format support (what the original file contains vs what this browser decodes)
  if (rec.kind === 'video' && rec.variant !== 'compatible') {
    const c = await analyzeCompatAsync(rec.item.MediaSources?.[0]);
    const mirror = onlineDirectPlay(rec.item.MediaSources?.[0]);
    steps.push({
      label: 'Online playback',
      status: mirror && !mirror.direct ? 'warn' : 'info',
      detail: `${mirror?.text ?? 'unknown (no stream information)'} ${onlineFactText(lastOnlineMethod(rec.itemId)) ?? 'Not played online on this device yet (play it online once, then rerun: the server\'s real decision is recorded).'}`,
    });
    const vs = rec.item.MediaSources?.[0]?.MediaStreams?.find((x) => x.Type === 'Video');
    if (vs) steps.push({ label: 'Video codec string', status: 'info', detail: String(videoCodecString(vs)) });
    steps.push({
      label: 'Format',
      status: c.verdict === 'ok' ? 'pass' : c.verdict === 'unknown' ? 'info' : 'fail',
      detail: `${c.summary}. ${c.verdict === 'ok' ? 'This browser reports it can decode every stream.' : c.verdict === 'unknown' ? 'No stream information.' : c.reasons.join(' ')}${c.probes.length ? ` [${c.probes.slice(0, 6).join('; ')}]` : ''}`,
    });
  }

  // 2. Stored data
  const v = await verifyDownload(rec.itemId);
  if (v) {
    steps.push({
      label: 'Stored data',
      status: v.ok ? (v.warnings.length ? 'warn' : 'pass') : 'fail',
      detail: v.ok
        ? `complete: ${v.segments} parts, ${v.bytes} bytes = expected; header looks like ${v.header}${v.warnings.length ? `. ${v.warnings.join(' ')}` : ''}`
        : v.problems.join(' '),
    });
  }

  // 3. Assemble without copying
  const ta = performance.now();
  const opened = await getDownloadBlob(rec.itemId);
  if (!opened.ok) {
    steps.push({ label: 'Open stored file', status: 'fail', detail: opened.reason });
    return { item: name, steps, summary: `The stored file cannot be opened: ${opened.reason}` };
  }
  steps.push({
    label: 'Open stored file',
    status: 'pass',
    detail: `one ${mb(opened.blob.size)} Blob from ${opened.parts} parts in ${Math.round(performance.now() - ta)} ms (no copy)`,
  });
  steps.push(await headerStep(opened.blob));
  const mime = opened.blob.type || rec.mimeType || '';
  if (mime) {
    const answer = document.createElement(rec.kind === 'audio' ? 'audio' : 'video').canPlayType(mime);
    steps.push({ label: 'canPlayType', status: answer ? 'pass' : 'warn', detail: `"${mime}" -> "${answer}"` });
  }

  // 4. Real playback through both paths
  const url = URL.createObjectURL(opened.blob);
  try {
    steps.push(...(await playProbe('Blob URL', url, rec)));
  } finally {
    URL.revokeObjectURL(url);
  }
  if (swPlaybackAvailable()) steps.push(...(await playProbe('Service worker route', swMediaUrl(rec.itemId), rec)));
  else steps.push({ label: 'Service worker route', status: 'info', detail: 'not tested: this page is not controlled by the service worker (open the app normally, not after a hard reload)' });

  // 5. Audio tracks offline: embedded switching support, stored sidecars, a short synced playback of one sidecar.
  if (rec.kind === 'video') steps.push(...(await audioTrackSteps(rec, opened.blob)));

  try {
    const est = await navigator.storage?.estimate?.();
    const persisted = await navigator.storage?.persisted?.();
    const dm = (navigator as { deviceMemory?: number }).deviceMemory;
    steps.push({
      label: 'Device',
      status: 'info',
      detail: `storage ${est ? `${mb(est.usage ?? 0)} used of ${mb(est.quota ?? 0)} quota` : 'unknown'}; persistent ${persisted ? 'yes' : 'no'}; RAM ${dm ? `${dm} GB` : 'unknown'}; ${navigator.userAgent}`,
    });
  } catch {
    /* ignore */
  }

  const firstFail = steps.find((s) => s.status === 'fail');
  const firstWarn = steps.find((s) => s.status === 'warn');
  const summary = firstFail
    ? `Problem: ${firstFail.label}: ${firstFail.detail}`
    : firstWarn
      ? `Plays, with a problem: ${firstWarn.label}: ${firstWarn.detail}`
      : `"${name}" opens, plays and seeks offline on this device.`;
  return { item: name, steps, summary };
}

/** Offline audio tracks: can the browser switch embedded tracks, what is stored, and does a sidecar play in sync? */
async function audioTrackSteps(rec: DownloadRecord, video: Blob): Promise<PlayStep[]> {
  const steps: PlayStep[] = [];
  const has = typeof HTMLMediaElement !== 'undefined' && 'audioTracks' in HTMLMediaElement.prototype;
  steps.push({
    label: 'Embedded audio track switching (audioTracks)',
    status: 'info',
    detail: has
      ? 'available: this browser can switch the audio tracks inside the file itself.'
      : 'not available (Chrome ships HTMLMediaElement.audioTracks only behind an experimental flag): offline, only the first audio track of the file plays; other tracks need downloaded audio tracks (sidecars).',
  });
  const embedded = embeddedAudioIndexOf(rec);
  const t = trackOptions(rec.item, { variant: rec.variant, embeddedAudioIndex: embedded, sidecars: rec.sidecars });
  const lines = [...t.audio, ...t.subtitles].map((o) => `${o.kind === 'audio' ? 'audio' : 'subtitle'} #${o.index} ${o.label}: ${o.state}${o.sidecar ? ` (${o.sidecar.size} B, ${o.sidecar.codec ?? '?'}${o.sidecar.durationSec ? `, ${o.sidecar.durationSec.toFixed(1)} s` : ''}${o.sidecar.error ? `, ${o.sidecar.error}` : ''})` : ''}`);
  steps.push({ label: 'Audio tracks / subtitles of this download', status: 'info', detail: lines.length ? lines.join('; ') : 'no stream information' });
  const sc = (rec.sidecars ?? []).find((x) => x.kind === 'audio' && x.status === 'done');
  if (!sc) {
    steps.push({ label: 'Sidecar synced playback', status: 'info', detail: 'not tested: no downloaded extra audio track (Downloads > Details > Add audio tracks).' });
    return steps;
  }
  const opened = await openSidecar(rec.itemId, sc.key);
  if (!opened.ok) {
    steps.push({ label: `Sidecar synced playback (${sc.label})`, status: 'fail', detail: opened.reason });
    return steps;
  }
  const v = document.createElement('video');
  const a = document.createElement('audio');
  for (const el of [v, a] as HTMLMediaElement[]) {
    el.muted = true;
    el.preload = 'auto';
    el.style.cssText = 'position:fixed;left:-10000px;top:0;width:160px;height:90px;opacity:0;pointer-events:none';
    document.body.appendChild(el);
  }
  v.setAttribute('playsinline', '');
  const vu = URL.createObjectURL(video);
  const au = URL.createObjectURL(opened.blob);
  try {
    v.src = vu;
    a.src = au;
    const [mv, ma] = await Promise.all([waitEvent(v, ['loadedmetadata'], 15000), waitEvent(a, ['loadedmetadata'], 15000)]);
    if (mv !== 'loadedmetadata' || ma !== 'loadedmetadata') {
      steps.push({ label: `Sidecar synced playback (${sc.label})`, status: 'fail', detail: `could not open: video ${mv}${v.error ? ` ${describeMediaError(v.error)}` : ''}, audio ${ma}${a.error ? ` ${describeMediaError(a.error)}` : ''}` });
      return steps;
    }
    const start = Math.min(30, Math.max(0, (v.duration || 60) / 3));
    v.currentTime = start;
    await waitEvent(v, ['seeked'], 8000);
    const problems: string[] = [];
    const sync = new SidecarSync(v, a, { offset: sc.offsetSec ?? 0, onProblem: (m) => problems.push(m) });
    sync.start();
    await v.play().catch((e: unknown) => problems.push(`video play(): ${e instanceof Error ? e.message : String(e)}`));
    const t0 = v.currentTime;
    await new Promise((r) => setTimeout(r, 3000));
    const drift = a.currentTime - (v.currentTime + (sc.offsetSec ?? 0));
    const st = sync.getStats();
    const audioMoved = a.currentTime - start;
    sync.stop();
    v.pause();
    const ok = !problems.length && v.currentTime > t0 + 1 && audioMoved > 1 && Math.abs(drift) < 0.25;
    steps.push({
      label: `Sidecar synced playback 3 s (${sc.label})`,
      status: ok ? 'pass' : 'fail',
      detail: `video ${t0.toFixed(2)} -> ${v.currentTime.toFixed(2)} s, audio -> ${a.currentTime.toFixed(2)} s; drift now ${(drift * 1000).toFixed(0)} ms, max ${(st.maxAbsDrift * 1000).toFixed(0)} ms, mean ${(st.meanAbsDrift * 1000).toFixed(0)} ms over ${st.samples} samples, ${st.hardSeeks} re-syncs, ${st.nudges} rate nudges${problems.length ? `; problems: ${problems.join(' ')}` : ''}`,
    });
  } finally {
    for (const el of [v, a]) {
      el.pause();
      el.removeAttribute('src');
      try {
        el.load();
      } catch {
        /* ignore */
      }
      el.remove();
    }
    URL.revokeObjectURL(vu);
    URL.revokeObjectURL(au);
  }
  return steps;
}

export function offlinePlayLines(r: OfflinePlayTestResult): string[] {
  return [`Result: ${r.summary}`, ...r.steps.map((s) => `[${s.status.toUpperCase()}] ${s.label}: ${s.detail}`)];
}
