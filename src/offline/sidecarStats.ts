// Human-readable lines for sidecar track jobs (./sidecars.ts): route, live throughput, server speed as a multiple of
// real time, elapsed time and ETA. Used by Downloads > Details, the track picker and Diagnostics > Copy report, so all
// of them say the same thing.
import type { AudioRoute, RouteDecision } from './audioExtract';
import type { SidecarInfo, SidecarRunStats } from './downloads';

export const fmtDuration = (sec: number): string => {
  if (!Number.isFinite(sec) || sec <= 0) return '-';
  if (sec >= 3600) return `${Math.floor(sec / 3600)} h ${String(Math.round((sec % 3600) / 60)).padStart(2, '0')} min`;
  if (sec >= 60) return `${Math.round(sec / 60)} min`;
  return `${Math.max(1, Math.round(sec))} s`;
};
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(bytes >= 100e6 ? 0 : 1)} MB`;
const rate = (bps: number) => `${(bps / 1e6).toFixed(bps >= 10e6 ? 0 : 1)} MB/s`;

export const ROUTE_SHORT: Record<AudioRoute | 'subtitle', string> = {
  'local-copy': 'From your download',
  'local-convert': 'Converted on this device',
  'server-transcode': 'Converted on the server',
  'server-remux': 'Copied by the server',
  subtitle: 'Subtitles from the server',
};

/** Slow = the server has to decode the whole video, or the whole video crosses the network. */
export const isSlowRoute = (r: AudioRoute | undefined) => r === 'server-transcode' || r === 'server-remux';

/** Picker / Details label of a planned route: "From your download - fast" / "Converted on the server - slow, ~85 min". */
export function planLabel(p: RouteDecision): string {
  switch (p.route) {
    case 'local-copy':
      return 'from your download · fast, no server';
    case 'local-convert':
      return `converted on this device · no server, ~${fmtDuration(p.etaSec)}`;
    case 'server-remux':
      return `server copies the whole video · slow, ~${fmtDuration(p.etaSec)}`;
    default:
      return `needs server conversion · slow, ~${fmtDuration(p.etaSec)}`;
  }
}

/** One short live line: "Extracting 45% · 120 MB/s · 20 s left" / "Server 12% · 2.1x real time · 1 h 05 min left". */
export function liveLine(sc: SidecarInfo): string {
  const l = sc.live;
  const pct = `${Math.round((sc.progress ?? 0) * 100)}%`;
  if (!l) return `Starting${sc.route ? ` (${ROUTE_SHORT[sc.route].toLowerCase()})` : ''}`;
  const left = l.etaSec > 0 ? ` · ${fmtDuration(l.etaSec)} left` : '';
  if (l.route === 'local-copy' || l.route === 'local-convert') {
    return `${l.route === 'local-copy' ? 'Extracting from your download' : 'Converting on this device'} ${pct}${l.bps ? ` · ${rate(l.bps)}` : ''}${l.rtx ? ` · ${Math.round(l.rtx)}x real time` : ''}${left}`;
  }
  if (l.route === 'subtitle') return `Downloading subtitles ${mb(l.bytesIn)}`;
  const speed = l.rtx > 0 ? `${l.rtx.toFixed(1)}x real time` : l.elapsedMs > 15000 ? 'no audio yet (server still starting)' : 'measuring';
  return `${l.route === 'server-remux' ? 'Server copy' : 'Server conversion'} ${pct} · ${speed}${l.bps ? ` · ${rate(l.bps)}` : ''}${left}`;
}

/** Detailed instrumentation lines of a run (live or last). */
export function runLines(s: SidecarRunStats, label = 'Run'): string[] {
  const el = s.elapsedMs / 1000;
  const lines = [`${label}: ${ROUTE_SHORT[s.route]}${s.ok === false ? ' (failed)' : s.ok ? ' (done)' : ''}, elapsed ${fmtDuration(el)}`];
  if (s.request) lines.push(`  ${s.route === 'local-copy' || s.route === 'local-convert' ? 'Source' : 'Request'}: ${s.request}`);
  const local = s.route === 'local-copy' || s.route === 'local-convert';
  lines.push(
    `  ${local ? 'Read' : 'Received'} ${mb(s.bytesIn)} (${rate(s.bps)}), stored ${mb(s.bytesOut)}; media ${fmtDuration(s.mediaSec)} of ${fmtDuration(s.durationSec)}${s.rtx ? `, ${s.rtx >= 10 ? Math.round(s.rtx) : s.rtx.toFixed(2)}x real time` : ''}${!s.finishedAt && s.etaSec ? `, about ${fmtDuration(s.etaSec)} left` : ''}`,
  );
  if (!local && s.route !== 'subtitle' && s.rtx > 0) {
    lines.push(`  At this speed a 3 h film takes ${fmtDuration(10800 / s.rtx)} per track${s.route === 'server-transcode' ? ' (the server decodes the whole video)' : ''}.`);
  }
  if (s.peakHeld) lines.push(`  Worker memory: at most ${mb(s.peakHeld)} of output waiting to be stored`);
  if (s.note) lines.push(`  ${s.note}`);
  return lines;
}

/** Lines for one sidecar (Diagnostics report). */
export function sidecarLines(sc: SidecarInfo): string[] {
  const head = `${sc.kind === 'audio' ? 'audio' : 'subtitle'} ${sc.key} "${sc.label}": ${sc.status}${sc.held ? ' (paused)' : ''}${sc.route ? `, ${ROUTE_SHORT[sc.route]}` : ''}, ${mb(sc.size)}${sc.codec ? `, ${sc.codec}${sc.channels ? ` ${sc.channels} ch` : ''}` : ''}${sc.offsetSec ? `, offset ${sc.offsetSec.toFixed(3)} s` : ''}${sc.error ? `, error: ${sc.error}` : ''}`;
  const out = [head];
  if (sc.routeReason && sc.status !== 'done') out.push(`  Why: ${sc.routeReason}`);
  if (sc.fallbackNote) out.push(`  Fallback: ${sc.fallbackNote}`);
  if (sc.live) out.push(...runLines(sc.live, '  Now').map((l) => `  ${l}`));
  else if (sc.run) out.push(...runLines(sc.run, '  Last run').map((l) => `  ${l}`));
  return out;
}
