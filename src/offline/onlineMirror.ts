// OWNER: music/offline agent.
// Offline must mirror what ONLINE playback does on this device. Online, the player sends Jellyfin a DeviceProfile built
// from browser probes (player/deviceProfile.ts) and Jellyfin answers: DirectPlay (the original file, the very bytes a
// download stores, played by the same <video> decoders) or a server conversion (remux / HLS / transcode).
//  - Online would direct-play -> the original download plays offline the same way (format-wise).
//  - Online would NOT direct-play -> the original file only "works online" because the server converts it; offline it
//    needs a compatible copy (the same kind of conversion, done once by the server at download time).
// `onlineDirectPlay` evaluates the same profile locally; `rememberOnlineMethod` stores what the server REALLY chose the
// last time the item was played online (PlayMethod + TranscodeReasons), shown in Details / Diagnostics.
import type { MediaSourceInfo } from '@/api/types';
import { buildDeviceProfile, detectCapabilities } from '@/player/deviceProfile';
import { normalizeContainer } from './compat';

export interface OnlineMirror {
  direct: boolean;
  text: string;
}

export function onlineDirectPlay(source: MediaSourceInfo | undefined): OnlineMirror | null {
  if (!source?.MediaStreams?.length) return null;
  const profile = buildDeviceProfile(detectCapabilities());
  const container = normalizeContainer(source.Container, source.Path);
  const v = source.MediaStreams.find((s) => s.Type === 'Video');
  const a = source.MediaStreams.find((s) => s.Index === source.DefaultAudioStreamIndex) ?? source.MediaStreams.find((s) => s.Type === 'Audio');
  const vc = (v?.Codec ?? '').toLowerCase();
  const ac = (a?.Codec ?? '').toLowerCase();
  const hit = (profile.DirectPlayProfiles ?? []).find(
    (p) =>
      p.Type === 'Video' &&
      (p.Container ?? '').split(',').includes(container === 'mov' ? 'mp4' : container) &&
      (!v || (p.VideoCodec ?? '').split(',').includes(vc)) &&
      (!a || (p.AudioCodec ?? '').split(',').includes(ac)),
  );
  const what = `${container.toUpperCase()} ${vc || '-'} / ${ac || '-'}`;
  return hit
    ? { direct: true, text: `Online, this device asks Jellyfin to DIRECT PLAY ${what}: the same file and decoders as a download.` }
    : { direct: false, text: `Online, this device does NOT direct-play ${what}: Jellyfin converts it while streaming. The original file will not play offline the same way.` };
}

const KEY = 'jellyglass.lastOnlinePlay';
export interface OnlinePlayFact {
  method: string;
  reasons?: string;
  at: string;
}

/** Called by the player after Jellyfin answered PlaybackInfo for an online stream. */
export function rememberOnlineMethod(itemId: string, method: string, transcodingUrl?: string | null): void {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, OnlinePlayFact>;
    const reasons = transcodingUrl ? new URLSearchParams(transcodingUrl.split('?')[1] ?? '').get('TranscodeReasons') ?? undefined : undefined;
    all[itemId] = { method, reasons, at: new Date().toISOString() };
    const ids = Object.keys(all);
    if (ids.length > 200) for (const id of ids.slice(0, ids.length - 200)) delete all[id];
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage full / private mode */
  }
}

export function lastOnlineMethod(itemId: string): OnlinePlayFact | null {
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, OnlinePlayFact>)[itemId] ?? null;
  } catch {
    return null;
  }
}

export function onlineFactText(f: OnlinePlayFact | null): string | null {
  if (!f) return null;
  return `Last online play: ${f.method}${f.reasons ? ` (Jellyfin: ${f.reasons})` : ''}, ${new Date(f.at).toLocaleString()}`;
}
