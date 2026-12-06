// OWNER: foundation (core). Ticks helpers. Jellyfin uses .NET ticks: 10,000,000 ticks = 1 second.

export const TICKS_PER_SECOND = 10_000_000;
export const TICKS_PER_MS = 10_000;

export function ticksToSeconds(ticks: number | null | undefined): number {
  return ticks ? ticks / TICKS_PER_SECOND : 0;
}

export function secondsToTicks(seconds: number): number {
  return Math.round(seconds * TICKS_PER_SECOND);
}

export function ticksToMs(ticks: number | null | undefined): number {
  return ticks ? ticks / TICKS_PER_MS : 0;
}

export function msToTicks(ms: number): number {
  return Math.round(ms * TICKS_PER_MS);
}

/** "1:02:03" / "2:03" clock format for a number of seconds. */
export function formatClock(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) totalSeconds = 0;
  const s = Math.floor(totalSeconds % 60);
  const m = Math.floor((totalSeconds / 60) % 60);
  const h = Math.floor(totalSeconds / 3600);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function formatTicksClock(ticks: number | null | undefined): string {
  return formatClock(ticksToSeconds(ticks));
}

/** Human runtime: "1h 42m", "48m", "35s". */
export function formatRuntime(ticks: number | null | undefined): string {
  const total = Math.round(ticksToSeconds(ticks));
  if (total <= 0) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${total}s`;
}

/** Remaining time, e.g. "23m left". */
export function formatRemaining(runtimeTicks?: number, positionTicks?: number): string {
  if (!runtimeTicks) return '';
  const left = Math.max(0, runtimeTicks - (positionTicks ?? 0));
  const r = formatRuntime(left);
  return r ? `${r} left` : '';
}

/** Progress 0..1 from ticks. */
export function progressFraction(positionTicks?: number, runtimeTicks?: number): number {
  if (!positionTicks || !runtimeTicks) return 0;
  return Math.min(1, Math.max(0, positionTicks / runtimeTicks));
}

/** Expected end-of-playback wall clock, e.g. "Ends at 10:42 PM". */
export function endsAt(runtimeTicks?: number, positionTicks = 0, now = new Date()): string {
  if (!runtimeTicks) return '';
  const end = new Date(now.getTime() + ticksToMs(runtimeTicks - positionTicks));
  return end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
