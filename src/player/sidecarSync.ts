// OWNER: video player agent.
// Plays a SIDECAR audio track (../offline/sidecars.ts) in a hidden <audio> element in sync with the <video>, whose own
// (embedded) audio is muted meanwhile. The video stays the master clock: every transport action (play / pause / seek /
// rate / buffering / end) is mirrored on the audio element, and a 250 ms loop corrects drift:
//   |drift| > HARD_S          -> jump the audio to the video time
//   NUDGE_S < |drift| <= HARD -> nudge audio.playbackRate by up to +-3 % until it is back (no audible jump)
// The user's volume / mute are applied to whichever element is audible (see `setOutput`).
//
// Autoplay: `audio.play()` is called from the same task as the user's tap where possible (switching tracks, play
// button); if the browser still refuses it, the VIDEO is paused too (never picture without the chosen sound) and the
// caller is told so it can ask for a tap.

export interface SyncStats {
  /** Drift samples taken while both played (|audio - video|, seconds). */
  samples: number;
  maxAbsDrift: number;
  meanAbsDrift: number;
  lastDrift: number;
  hardSeeks: number;
  nudges: number;
}

export interface SidecarSyncOptions {
  /** Seconds to add to the video time to get the sidecar time (start-time difference). */
  offset?: number;
  /** Called when the audio cannot play (autoplay refusal, decode error): the caller shows a message. */
  onProblem?: (message: string, kind: 'autoplay' | 'error') => void;
}

const TICK_MS = 250;
const HARD_S = 0.3;
const NUDGE_S = 0.04;
const MAX_NUDGE = 0.03;

export class SidecarSync {
  private readonly offset: number;
  private timer = 0;
  private offs: Array<() => void> = [];
  private baseRate = 1;
  private stats: SyncStats = { samples: 0, maxAbsDrift: 0, meanAbsDrift: 0, lastDrift: 0, hardSeeks: 0, nudges: 0 };
  private sumAbs = 0;
  private active = false;
  /** Ignore drift right after a seek / start until the audio has really moved. */
  private settleUntil = 0;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly audio: HTMLAudioElement,
    private readonly opts: SidecarSyncOptions = {},
  ) {
    this.offset = opts.offset ?? 0;
  }

  private target(): number {
    return Math.max(0, this.video.currentTime + this.offset);
  }

  private videoRunning(): boolean {
    const v = this.video;
    return !v.paused && !v.ended && !v.seeking && v.readyState >= 3;
  }

  /** Put the audio exactly at the video's time. */
  private align(): void {
    const t = this.target();
    const d = this.audio.duration;
    try {
      this.audio.currentTime = Number.isFinite(d) && d > 0 ? Math.min(t, d) : t;
    } catch {
      /* not seekable yet: the tick retries */
    }
    this.settleUntil = performance.now() + 400;
  }

  private playAudio(): void {
    const a = this.audio;
    if (!a.paused || a.ended) return;
    if (Number.isFinite(a.duration) && this.target() >= a.duration) return;
    const p = a.play();
    if (p)
      p.catch((err: unknown) => {
        if (!this.active) return;
        const name = err instanceof DOMException ? err.name : '';
        if (name === 'AbortError') return; // superseded by a pause/seek
        // Never leave the picture running without the chosen sound.
        this.video.pause();
        this.opts.onProblem?.(
          name === 'NotAllowedError' ? 'The browser blocked the audio track from starting. Tap play.' : `The audio track could not play (${name || 'error'}).`,
          name === 'NotAllowedError' ? 'autoplay' : 'error',
        );
      });
  }

  private pauseAudio(): void {
    if (!this.audio.paused) this.audio.pause();
  }

  private resetRate(): void {
    if (Math.abs(this.audio.playbackRate - this.baseRate) > 1e-6) this.audio.playbackRate = this.baseRate;
  }

  private tick = (): void => {
    if (!this.active) return;
    const a = this.audio;
    if (!this.videoRunning()) {
      this.pauseAudio();
      return;
    }
    if (a.readyState < 1) return; // metadata not loaded yet
    if (a.paused) {
      if (Math.abs(a.currentTime - this.target()) > 0.05) this.align();
      this.playAudio();
      return;
    }
    // A seek of the audio in progress reports the target time, not where it plays: measure after it lands.
    if (a.seeking || performance.now() < this.settleUntil) return;
    const drift = a.currentTime - this.target();
    this.stats.lastDrift = drift;
    const abs = Math.abs(drift);
    this.stats.samples++;
    this.sumAbs += abs;
    this.stats.meanAbsDrift = this.sumAbs / this.stats.samples;
    if (abs > this.stats.maxAbsDrift) this.stats.maxAbsDrift = abs;
    if (abs > HARD_S) {
      this.stats.hardSeeks++;
      this.resetRate();
      this.align();
    } else if (abs > NUDGE_S) {
      // Audio ahead (drift > 0): slow it down; behind: speed it up. Proportional, capped.
      const k = Math.max(-MAX_NUDGE, Math.min(MAX_NUDGE, drift * 0.5));
      const rate = this.baseRate * (1 - k);
      if (Math.abs(a.playbackRate - rate) > 0.002) {
        a.playbackRate = rate;
        this.stats.nudges++;
      }
    } else this.resetRate();
  };

  /** Start following the video. Call from the user's tap when possible (autoplay policy). */
  start(): void {
    if (this.active) return;
    this.active = true;
    const v = this.video;
    const a = this.audio;
    this.baseRate = v.playbackRate || 1;
    a.playbackRate = this.baseRate;
    a.defaultPlaybackRate = this.baseRate;
    (a as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
    const on = <K extends keyof HTMLMediaElementEventMap>(el: HTMLMediaElement | Document, name: K | string, fn: () => void) => {
      el.addEventListener(name, fn);
      this.offs.push(() => el.removeEventListener(name, fn));
    };
    on(v, 'play', () => {
      if (v.readyState >= 3 && !v.seeking) {
        this.align();
        this.playAudio();
      }
    });
    on(v, 'playing', () => {
      this.align();
      this.playAudio();
    });
    on(v, 'pause', () => {
      this.pauseAudio();
      this.align();
    });
    on(v, 'waiting', () => this.pauseAudio());
    on(v, 'stalled', () => {
      if (v.readyState < 3) this.pauseAudio();
    });
    on(v, 'seeking', () => {
      this.pauseAudio();
      this.align();
    });
    on(v, 'seeked', () => {
      this.align();
      if (this.videoRunning()) this.playAudio();
    });
    on(v, 'ratechange', () => {
      this.baseRate = v.playbackRate || 1;
      a.defaultPlaybackRate = this.baseRate;
      this.resetRate();
    });
    on(v, 'ended', () => this.pauseAudio());
    on(v, 'emptied', () => this.pauseAudio());
    on(a, 'error', () => {
      if (this.active) this.opts.onProblem?.(`The audio track could not be read (${a.error?.message || `error ${a.error?.code ?? '?'}`}).`, 'error');
    });
    on(document, 'visibilitychange', () => {
      // Back from the background (screen on, PiP closed...): re-align at once.
      if (document.visibilityState === 'visible') {
        this.align();
        if (this.videoRunning()) this.playAudio();
        else this.pauseAudio();
      }
    });
    this.timer = window.setInterval(this.tick, TICK_MS);
    this.align();
    if (this.videoRunning() || (!v.paused && v.readyState >= 2)) this.playAudio();
  }

  /** Stop following and silence the audio element (it keeps its src: the caller releases it). */
  stop(): void {
    if (!this.active) return;
    this.active = false;
    window.clearInterval(this.timer);
    for (const off of this.offs) off();
    this.offs = [];
    this.pauseAudio();
    this.resetRate();
  }

  getStats(): SyncStats {
    return { ...this.stats };
  }
}
