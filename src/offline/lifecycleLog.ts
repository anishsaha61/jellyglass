// In-memory ring buffer + counters describing how the download engine behaved around page lifecycle changes
// (screen off, background, freeze, offline). Shown in Diagnostics > Keep-alive and included in the Copy report.

export interface LifecycleCounters {
  /** Segment requests aborted/failed because the page was hidden, frozen or offline. */
  abortedWhileHidden: number;
  /** Segments that were re-queued after such an interruption and then completed. */
  resumedSegments: number;
  /** Times a job was paused automatically (background / offline). */
  autoPauses: number;
  /** Times a paused job was resumed automatically. */
  autoResumes: number;
  /** Times the stall watchdog restarted the connection pool. */
  stallRestarts: number;
}

const MAX = 200;
const lines: string[] = [];
export const lifecycleCounters: LifecycleCounters = { abortedWhileHidden: 0, resumedSegments: 0, autoPauses: 0, autoResumes: 0, stallRestarts: 0 };

export function lifecycleLog(msg: string): void {
  const t = new Date().toISOString().slice(11, 23);
  lines.push(`${t} ${msg}`);
  if (lines.length > MAX) lines.splice(0, lines.length - MAX);
}

export function getLifecycleLog(): string[] {
  return [...lines];
}
