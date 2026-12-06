// OWNER: video player agent.
// Mirrors <video> element state into React (paused, time, buffered ranges, volume, rate, buffering).
import { useEffect, useState, type RefObject } from 'react';

export interface VideoState {
  paused: boolean;
  ended: boolean;
  waiting: boolean;
  currentTime: number;
  duration: number;
  /** Buffered ranges in seconds. */
  buffered: Array<[number, number]>;
  volume: number;
  muted: boolean;
  rate: number;
  /** True once the first frame can be shown. */
  canPlay: boolean;
}

const initial: VideoState = {
  paused: true,
  ended: false,
  waiting: true,
  currentTime: 0,
  duration: 0,
  buffered: [],
  volume: 1,
  muted: false,
  rate: 1,
  canPlay: false,
};

function readBuffered(v: HTMLVideoElement): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  try {
    for (let i = 0; i < v.buffered.length; i++) out.push([v.buffered.start(i), v.buffered.end(i)]);
  } catch {
    /* ignore */
  }
  return out;
}

export function useVideoState(videoRef: RefObject<HTMLVideoElement>, fallbackDuration = 0): VideoState {
  const [state, setState] = useState<VideoState>(initial);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const duration = () => (Number.isFinite(v.duration) && v.duration > 0 ? v.duration : fallbackDuration);
    const sync = (patch?: Partial<VideoState>) =>
      setState((s) => ({
        ...s,
        paused: v.paused,
        ended: v.ended,
        currentTime: v.currentTime,
        duration: duration(),
        volume: v.volume,
        muted: v.muted,
        rate: v.playbackRate,
        ...patch,
      }));
    const onTime = () => sync({ buffered: readBuffered(v) });
    const onProgress = () => setState((s) => ({ ...s, buffered: readBuffered(v), duration: duration() }));
    const onWaiting = () => sync({ waiting: true });
    const onPlaying = () => sync({ waiting: false, canPlay: true });
    const onCanPlay = () => sync({ waiting: false, canPlay: true });
    const onSeeking = () => sync({ waiting: true });
    const onSeeked = () => sync({ waiting: false, buffered: readBuffered(v) });
    const onEmptied = () => sync({ waiting: true, canPlay: false, buffered: [] });
    const events: Array<[string, () => void]> = [
      ['timeupdate', onTime],
      ['play', onTime],
      ['pause', onTime],
      ['ended', onTime],
      ['durationchange', onTime],
      ['loadedmetadata', onTime],
      ['volumechange', onTime],
      ['ratechange', onTime],
      ['progress', onProgress],
      ['waiting', onWaiting],
      ['stalled', onTime],
      ['playing', onPlaying],
      ['canplay', onCanPlay],
      ['seeking', onSeeking],
      ['seeked', onSeeked],
      ['emptied', onEmptied],
    ];
    for (const [e, h] of events) v.addEventListener(e, h);
    sync();
    return () => {
      for (const [e, h] of events) v.removeEventListener(e, h);
    };
  }, [videoRef, fallbackDuration]);

  return state;
}
