// What this browser can play / decode / encode for offline audio tracks (measured once, see ./audioExtract.ts).
import { useEffect, useState } from 'react';
import { audioCaps, type AudioCaps } from './audioExtract';

export function useAudioCaps(): AudioCaps | null {
  const [caps, setCaps] = useState<AudioCaps | null>(null);
  useEffect(() => {
    let off = false;
    void audioCaps().then((c) => {
      if (!off) setCaps(c);
    });
    return () => {
      off = true;
    };
  }, []);
  return caps;
}
