// Human-readable lines for the download engine's live instrumentation (DownloadRecord.stats). Used by the Downloads
// page "Details" area and by Diagnostics > Copy report, so both say exactly the same thing.
import type { DownloadStats } from './downloads';

const mb = (bytes: number) => `${(bytes / 1e6).toFixed(bytes >= 100e6 ? 0 : 1)} MB`;
const rate = (bps: number) => `${(bps / 1e6).toFixed(1)} MB/s`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

const PATH_LABEL: Record<DownloadStats['path'], string> = {
  'in-page': 'In-page parallel ranged download',
  'background-fetch': 'Background Fetch (browser-managed)',
  'single-stream': 'Single streaming connection',
};

/** Share of the run the network readers spent blocked on storage, and the writer's busy share. */
export function storageShares(s: DownloadStats): { blocked: number; busy: number } {
  const run = Math.max(1, s.runMs);
  // idbBlockedMs is summed over all connections: express it as a share of connection-time.
  return { blocked: Math.min(1, s.idbBlockedMs / (run * Math.max(1, s.effective))), busy: Math.min(1, s.idbBusyMs / run) };
}

/** One plain-English sentence: what limits this download, from the measurements alone. */
export function statsVerdict(s: DownloadStats): string {
  if (s.runMs < 3000 || s.netBytes < 4e6) return 'Measuring...';
  const { blocked, busy } = storageShares(s);
  if (s.path === 'background-fetch') return 'The browser runs this download (Background Fetch, at most 2 requests at once); the app cannot add connections.';
  if (blocked > 0.1) {
    return `Storage-bound: the network had to wait ${Math.round(blocked * 100)}% of the time for the phone to save data (IndexedDB). More connections will not help; free up storage or run Diagnostics > Storage write speed test.`;
  }
  if (s.effective > 1 && s.maxActive < s.effective) {
    return `Only ${s.maxActive} of ${s.effective} connections ever ran at the same time: the browser or the server is holding requests back.`;
  }
  const held = blocked < 0.02 ? 'never held the network up' : `held the network up only ${Math.round(blocked * 100)}% of the time`;
  return `Network-bound: ${s.maxActive} connection${s.maxActive === 1 ? '' : 's'} ran in parallel; saving took ${Math.round(busy * 100)}% of the time and ${held}. The speed is what the Wi-Fi / server path delivers.`;
}

export function statsLines(s: DownloadStats): string[] {
  const { blocked, busy } = storageShares(s);
  const lines = [
    `Path: ${PATH_LABEL[s.path]}${s.pathNote ? ` (${s.pathNote})` : ''}`,
    `Range probe: ${s.probe}`,
    `Connections: setting ${s.requested}, effective ${s.effective || '-'}, streaming now ${s.active}, waiting for a response ${s.waiting}, most at once ${s.maxActive}`,
  ];
  if (s.clampNote) lines.push(`  limited because ${s.clampNote}`);
  if (s.memoryNote) lines.push(`  ${s.memoryNote}`);
  if (s.fallback) lines.push(`Fallback: ${s.fallback}`);
  lines.push(`Network: now ${rate(s.netBps)}, average ${rate(s.avgBps)} (${mb(s.netBytes)} received in ${secs(s.runMs)})`);
  lines.push(
    `Storage writes: ${s.idbWrites} segment${s.idbWrites === 1 ? '' : 's'}, ${mb(s.idbBytes)}, IndexedDB busy ${secs(s.idbBusyMs)} (${Math.round(busy * 100)}% of the run), connections waited for storage ${secs(s.idbBlockedMs)} in total (${Math.round(blocked * 100)}% of connection time), buffered ${mb(s.bufferedBytes)}`,
  );
  if (s.memoryBudget && s.segCount && s.path === 'in-page') {
    const m = (b: number) => `${(b / 1048576).toFixed(0)} MiB`;
    lines.push(`Memory: at most ${m(s.effective * s.segSize)} in flight (${s.effective} x ${m(s.segSize)}) + ${m(s.writeBufferLimit ?? 0)} write buffer, budget ${m(s.memoryBudget)}`);
  }
  if (s.segCount) lines.push(`Segments: ${s.storedSegments}/${s.segCount} stored, ${(s.segSize / 1048576).toFixed(0)} MiB each${s.partialBytesRestored ? `, ${mb(s.partialBytesRestored)} of interrupted segments reused` : ''}`);
  lines.push(`Verdict: ${statsVerdict(s)}`);
  return lines;
}
