// OWNER: video player agent.
// Volume / mute of what the user HEARS. Normally the <video>; while a downloaded sidecar audio track plays (offline
// track switching) the <video> is kept muted and the hidden <audio> carries the sound, so the controls act on it.
import { useCallback, useEffect, useState, type RefObject } from 'react';

export function useAudioOutput(videoRef: RefObject<HTMLVideoElement>, audioRef: RefObject<HTMLAudioElement>, sidecar: boolean) {
  const [st, setSt] = useState({ volume: 1, muted: false });
  const element = useCallback((): HTMLMediaElement | null => (sidecar ? audioRef.current : videoRef.current), [sidecar, audioRef, videoRef]);
  useEffect(() => {
    const el = element();
    if (!el) return;
    const sync = () => setSt({ volume: el.volume, muted: el.muted });
    sync();
    el.addEventListener('volumechange', sync);
    return () => el.removeEventListener('volumechange', sync);
  }, [element]);
  const setVolume = useCallback(
    (vol: number) => {
      const el = element();
      if (!el) return;
      el.volume = Math.min(1, Math.max(0, vol));
      if (el.volume > 0) el.muted = false;
    },
    [element],
  );
  const toggleMute = useCallback(() => {
    const el = element();
    if (el) el.muted = !el.muted;
  }, [element]);
  return { volume: st.volume, muted: st.muted, setVolume, toggleMute, element };
}
