// OWNER: music/offline agent.
// "Audio & subtitles for offline" picker: which extra audio tracks / text subtitles of a video to keep as sidecar files
// (./sidecars.ts). Used when a download starts (ItemActions) and later for a completed download (Downloads > Details >
// Add audio tracks), which fetches only the tracks - never the video again.
import { useEffect, useMemo, useState } from 'react';
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { GlassButton, GlassSheet } from '@/components/glass';
import type { DownloadVariant, SidecarInfo } from './downloads';
import { buildSidecars, preselect, readTrackPrefs, rememberTrackPrefs, trackOptions, type PlanRecord, type TrackOption } from './sidecars';
import { isSlowRoute, planLabel } from './sidecarStats';
import { useAudioCaps } from './useAudioCaps';
import './offline.css';

const fmt = (n: number) => (n >= 1e9 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const channels = (n?: number) => (!n ? '' : n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} ch`);

/** True when an item has something to choose: more than one audio track, or text subtitles. */
export function hasOfflineTrackChoice(item: BaseItemDto): boolean {
  const streams = item.MediaSources?.[0]?.MediaStreams ?? [];
  const t = trackOptions(item);
  return streams.filter((s) => s.Type === 'Audio').length > 1 || t.subtitles.some((s) => s.state !== 'unsupported');
}

/** Languages the user wants, best effort: tracks kept before (this device) + Jellyfin's user preference. */
function usePreferredLanguages(): { audio: string[]; subs: string[] } {
  const [langs, setLangs] = useState(() => {
    const p = readTrackPrefs();
    return { audio: p.audioLangs, subs: p.subLangs };
  });
  useEffect(() => {
    let off = false;
    if (navigator.onLine === false || !api.isAuthenticated) return;
    api
      .getCurrentUser()
      .then((u) => {
        const c = (u.Configuration ?? {}) as { AudioLanguagePreference?: string; SubtitleLanguagePreference?: string };
        if (off) return;
        setLangs((l) => ({
          audio: [...new Set([...l.audio, ...(c.AudioLanguagePreference ? [c.AudioLanguagePreference] : [])])],
          subs: [...new Set([...l.subs, ...(c.SubtitleLanguagePreference ? [c.SubtitleLanguagePreference] : [])])],
        }));
      })
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, []);
  return langs;
}

export interface TrackPickerProps {
  item: BaseItemDto;
  /** 'download': choosing together with the video; 'add': adding to a completed download. */
  mode: 'download' | 'add';
  variant?: DownloadVariant;
  embeddedAudioIndex?: number;
  sidecars?: SidecarInfo[];
  /** Video size (download mode), for the total. */
  videoBytes?: number;
  /** The stored download ('add' mode): decides whether tracks can come from the file. */
  rec?: PlanRecord | null;
  onConfirm: (sidecars: SidecarInfo[]) => void;
  onClose: () => void;
}

export function TrackPicker({ item, mode, variant, embeddedAudioIndex, sidecars, videoBytes, rec, onConfirm, onClose }: TrackPickerProps) {
  const caps = useAudioCaps();
  const tracks = useMemo(() => trackOptions(item, { variant, embeddedAudioIndex, sidecars, caps, rec }), [item, variant, embeddedAudioIndex, sidecars, caps, rec]);
  const langs = usePreferredLanguages();
  const [audioSel, setAudioSel] = useState<Set<number> | null>(null);
  const [subSel, setSubSel] = useState<Set<number> | null>(null);
  // Pre-selection: preferred languages (none known = nothing ticked). Recomputed until the user touches a box.
  const audioPicked = audioSel ?? preselect(tracks.audio, langs.audio);
  const subPicked = subSel ?? preselect(tracks.subtitles, langs.subs);
  const toggle = (kind: 'audio' | 'subtitle', index: number) => {
    const cur = new Set(kind === 'audio' ? audioPicked : subPicked);
    if (cur.has(index)) cur.delete(index);
    else cur.add(index);
    if (kind === 'audio') setAudioSel(cur);
    else setSubSel(cur);
  };
  const chosen = [...tracks.audio.filter((o) => audioPicked.has(o.index)), ...tracks.subtitles.filter((o) => subPicked.has(o.index))];
  const extraBytes = chosen.reduce((n, o) => n + o.estimatedBytes, 0);
  const confirm = () => {
    const wants = chosen.map((o) => ({ kind: o.kind, index: o.index }));
    rememberTrackPrefs(
      chosen.filter((o) => o.kind === 'audio').map((o) => o.language ?? ''),
      chosen.filter((o) => o.kind === 'subtitle').map((o) => o.language ?? ''),
    );
    const planRec: PlanRecord | null = rec ?? { variant: variant ?? 'original', kind: 'video', status: 'done', size: item.MediaSources?.[0]?.Size ?? 0, totalBytes: item.MediaSources?.[0]?.Size };
    onConfirm(buildSidecars(item, wants, undefined, caps ? { caps, rec: planRec } : undefined));
  };

  const row = (o: TrackOption) => {
    const selectable = o.state === 'missing' || o.state === 'error';
    const checked = o.state === 'embedded' || o.state === 'done' || o.state === 'queued' || o.state === 'downloading' || (selectable && (o.kind === 'audio' ? audioPicked : subPicked).has(o.index));
    const converted = o.state === 'embedded' && variant === 'compatible';
    const facts = converted ? 'converted to AAC stereo in the compatible copy' : [o.codec?.toUpperCase(), channels(o.channels), o.isDefault ? 'default' : ''].filter(Boolean).join(' · ');
    const status =
      o.state === 'embedded'
        ? mode === 'download'
          ? 'In the video file: always offline'
          : 'In the video file'
        : o.state === 'done'
          ? `Downloaded (${fmt(o.sidecar?.size ?? 0)})`
          : o.state === 'queued' || o.state === 'downloading'
            ? 'Downloading'
            : o.state === 'unsupported'
              ? 'Image subtitles cannot be kept offline'
              : `${o.state === 'error' ? 'Failed before · ' : ''}about ${fmt(o.estimatedBytes)}${o.plan ? ` · ${planLabel(o.plan)}` : ''}`;
    const slow = selectable && o.kind === 'audio' && isSlowRoute(o.plan?.route);
    const id = `tp-${o.kind}-${o.index}`;
    return (
      <li key={id} className={`dl-tracks__row${selectable ? '' : ' is-fixed'}`}>
        <input id={id} type="checkbox" checked={checked} disabled={!selectable} onChange={() => toggle(o.kind, o.index)} />
        <label htmlFor={id}>
          <span className="dl-tracks__name">{o.label}</span>
          <span className={`dl-tracks__facts${slow ? ' is-slow' : ''}`}>{[facts, status].filter(Boolean).join(' · ')}</span>
        </label>
      </li>
    );
  };

  const addable = [...tracks.audio, ...tracks.subtitles].some((o) => o.state === 'missing' || o.state === 'error');
  return (
    <GlassSheet open onClose={onClose} title={mode === 'download' ? 'Audio & subtitles offline' : 'Add audio tracks'} aria-label="Offline audio and subtitle tracks" className="dl-tracks">
      <div className="dl-tracks__scroll">
      <p className="dl-tracks__lead">
        {mode === 'download'
          ? 'Offline, the browser can only play the audio track inside the video file. Tick other tracks to download them as small separate files.'
          : 'Download more audio tracks or subtitles for this movie. The video is not downloaded again.'}
      </p>
      {tracks.audio.length ? (
        <>
          <h3 className="dl-tracks__h">Audio</h3>
          <ul className="dl-tracks__list">{tracks.audio.map(row)}</ul>
        </>
      ) : null}
      {tracks.subtitles.length ? (
        <>
          <h3 className="dl-tracks__h">Subtitles</h3>
          <ul className="dl-tracks__list">{tracks.subtitles.map(row)}</ul>
        </>
      ) : null}
      <p className="dl-tracks__note">
        {variant === 'compatible'
          ? 'A compatible copy holds only one audio track, so other tracks are made by the server, which has to decode the whole film: slow on a small server.'
          : `${mode === 'download' ? 'Extra audio tracks are copied out of the downloaded video on this phone right after it finishes: fast, no server work. ' : 'Tracks marked "from your download" are copied out of the stored video on this phone: fast, no server work, works offline. '}Tracks this device cannot decode (for example DTS) are made by the server instead, which has to decode the whole film: slow on a small server.`}
      </p>
      </div>
      <div className="dl-tracks__actions">
        {mode === 'download' ? (
          <GlassButton variant="primary" onClick={confirm}>
            {chosen.length ? `Download video + ${chosen.length} track${chosen.length === 1 ? '' : 's'}` : 'Download video'}
            {videoBytes ? ` (${fmt(videoBytes + extraBytes)})` : ''}
          </GlassButton>
        ) : (
          <GlassButton variant="primary" onClick={confirm} disabled={!chosen.length}>
            {chosen.length ? `Add ${chosen.length} track${chosen.length === 1 ? '' : 's'} (about ${fmt(extraBytes)})` : addable ? 'Choose tracks to add' : 'Nothing more to add'}
          </GlassButton>
        )}
        <GlassButton onClick={onClose}>Cancel</GlassButton>
      </div>
    </GlassSheet>
  );
}
