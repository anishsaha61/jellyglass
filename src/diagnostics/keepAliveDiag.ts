// Diagnostics: keep-alive + page lifecycle report (what the silent-audio session and the downloader did around
// screen-off / background / freeze). Used by the Diagnostics page and its Copy report.
import { getKeepAliveStatus } from '@/offline/keepAlive';
import { getLifecycleLog, lifecycleCounters } from '@/offline/lifecycleLog';
import { useDownloadStore } from '@/offline/downloads';

export function keepAliveLines(maxLog = 60): string[] {
  const k = getKeepAliveStatus();
  const c = lifecycleCounters;
  const recs = Object.values(useDownloadStore.getState().records).filter((r) => r.status !== 'done');
  const lines = [
    `Keep-alive: setting ${k.enabled ? 'ON' : 'OFF'}, wanted now ${k.wanted}, silent audio ${k.running ? 'PLAYING' : 'not playing'}, MediaSession ${k.ownsMediaSession ? 'owned by downloads' : 'not ours'}${k.skippedForPlayback ? ', skipped (music/video is playing)' : ''}${k.blockedByGesture ? `, BLOCKED until a tap (${k.lastError ?? ''})` : ''}`,
    `Page: visibilityState=${document.visibilityState}, online=${navigator.onLine}, wakeLock API ${'wakeLock' in navigator ? 'present' : 'missing'}, BackgroundFetch ${'BackgroundFetchManager' in self ? 'present' : 'missing'}`,
    `Counters: segments aborted while hidden/offline ${c.abortedWhileHidden}, re-queued segments completed ${c.resumedSegments}, auto-pauses ${c.autoPauses}, auto-resumes ${c.autoResumes}, stall restarts ${c.stallRestarts}`,
    `Unfinished downloads: ${recs.length ? recs.map((r) => `${(r.item.Name ?? r.itemId).slice(0, 24)} ${r.status}${r.pauseReason ? `(${r.pauseReason})` : ''} ${Math.round((r.progress ?? 0) * 100)}%`).join('; ') : 'none'}`,
  ];
  const log = getLifecycleLog().slice(-maxLog);
  lines.push(log.length ? `Lifecycle log (last ${log.length}):` : 'Lifecycle log: empty');
  for (const l of log) lines.push(`  ${l}`);
  return lines;
}
