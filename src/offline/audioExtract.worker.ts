// OWNER: music/offline agent.
// Web Worker: LOCAL extraction of one audio track from a downloaded video file (./audioExtract.ts runs it).
//
// The downloaded file (IndexedDB segments or a legacy Cache API body, handed over as ONE disk-backed Blob, never copied)
// already contains every audio track; Chrome just cannot select them. This worker demuxes it with Mediabunny
// (MPL-2.0, https://github.com/Vanilagy/mediabunny) and writes ONLY the chosen track into a small audio-only file:
// - 'copy': the track's packets are remuxed unchanged (no decoding) into fragmented MP4 (AAC, MP3, Opus, FLAC, AC3/E-AC3
//   when the browser plays them) or WebM (Vorbis). Cost: one sequential read of the file at local-storage speed.
// - 'convert': decoded and re-encoded to stereo (Opus, or AAC when Opus encoding is unavailable). Used for codecs the
//   browser cannot play but can decode here: AC3 / E-AC3 through the @mediabunny/ac3 WASM decoder (loaded only then),
//   PCM, or multichannel AAC that failed the play test.
// Memory: Mediabunny reads the Blob in slices through a bounded cache (BlobSource maxCacheSize 16 MiB); the output is handed
// to the page in parts of at most `partBytes` (default 8 MiB), and the next part waits until the page has stored the
// previous one (backpressure), so the worker holds about two parts plus the read cache whatever the file size.
// Measured on a 2.4 GB MKV (headless Chrome, ~400 MB/s): JS heap <= 15 MB; the read chunks it has finished with are
// garbage ArrayBuffers that V8 frees on its own schedule (up to ~200 MB pending at that read speed, not retained).
// Timing: Mediabunny keeps packet timestamps (copy shift tolerance 0) relative to the trim start, which defaults to the
// track's first timestamp when it is positive. The page gets that value back and stores it as the sidecar offset.
import {
  ALL_FORMATS,
  BlobSource,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  WebMOutputFormat,
  canDecodeAudio,
  canEncodeAudio,
  type AudioCodec,
  type InputAudioTrack,
  type StreamTargetChunk,
} from 'mediabunny';

export interface ExtractStart {
  type: 'start';
  blob: Blob;
  /** 1-based position of the track among the file's audio tracks (= Jellyfin's internal audio streams in index order). */
  trackNumber: number;
  /** What Jellyfin says the stream is (sanity check of the mapping). */
  expectCodec?: string;
  expectChannels?: number;
  mode: 'copy' | 'convert';
  /** convert: preferred output codec (falls back to the other one when it cannot be encoded here). */
  convertCodec?: 'opus' | 'aac';
  convertBitrate?: number;
  partBytes?: number;
}

export type ExtractMsg =
  | { type: 'info'; codec: string; channels: number; sampleRate: number; firstTs: number; videoFirstTs: number | null; durationSec: number; tracks: number }
  | { type: 'part'; index: number; blob: Blob; position: number }
  | { type: 'patch'; position: number; data: Uint8Array }
  | { type: 'progress'; processedSec: number; durationSec: number }
  | {
      type: 'done';
      bytes: number;
      parts: number;
      outCodec: string;
      mime: string;
      channels: number;
      sampleRate: number;
      /** Input time (s) that became 0 in the output. */
      trimStart: number;
      firstTs: number;
      videoFirstTs: number | null;
      durationSec: number;
      converted: boolean;
      /** Peak bytes held in parts not yet acknowledged by the page (memory bound check). */
      peakHeld: number;
    }
  | { type: 'error'; message: string; code?: 'mapping' | 'unsupported' | 'failed' };

interface Ctx {
  postMessage(m: ExtractMsg, transfer?: Transferable[]): void;
  addEventListener(t: 'message', fn: (e: MessageEvent) => void): void;
}
const ctx = self as unknown as Ctx;

/** Jellyfin codec name -> Mediabunny codec name (families only, for the mapping check). */
function family(c: string | undefined): string {
  const s = (c ?? '').toLowerCase();
  if (s === 'dca' || s.startsWith('dts')) return 'dts';
  if (s.startsWith('pcm')) return 'pcm';
  if (s === 'mp2' || s === 'mp3') return 'mp3';
  return s;
}

let acks: Map<number, () => void> = new Map();
ctx.addEventListener('message', (e: MessageEvent) => {
  const m = e.data as ExtractStart | { type: 'ack'; index: number };
  if (m.type === 'ack') {
    acks.get(m.index)?.();
    acks.delete(m.index);
    return;
  }
  if (m.type === 'start') void run(m);
});

async function run(m: ExtractStart): Promise<void> {
  const partBytes = m.partBytes ?? 8 * 1024 * 1024;
  let input: Input | null = null;
  try {
    input = new Input({ source: new BlobSource(m.blob, { maxCacheSize: 16 * 1024 * 1024 }), formats: ALL_FORMATS });
    const tracks = await input.getAudioTracks();
    const track: InputAudioTrack | undefined = tracks.find((t) => t.number === m.trackNumber) ?? tracks[m.trackNumber - 1];
    if (!track) {
      ctx.postMessage({ type: 'error', code: 'mapping', message: `The file has ${tracks.length} audio track(s); track ${m.trackNumber} is missing.` });
      return;
    }
    const codec = track.codec ?? 'unknown';
    const want = family(m.expectCodec);
    const got = family(codec.startsWith('pcm') ? 'pcm' : codec);
    if (want && got !== want && !(want === 'pcm' && got === 'pcm')) {
      ctx.postMessage({ type: 'error', code: 'mapping', message: `Track ${m.trackNumber} of the file is ${codec}, the server lists ${m.expectCodec}: not extracting the wrong track.` });
      return;
    }
    if (m.expectChannels && track.numberOfChannels && m.expectChannels !== track.numberOfChannels) {
      ctx.postMessage({ type: 'error', code: 'mapping', message: `Track ${m.trackNumber} of the file has ${track.numberOfChannels} channels, the server lists ${m.expectChannels}.` });
      return;
    }
    const firstTs = await track.getFirstTimestamp();
    const vt = (await input.getVideoTracks())[0];
    const videoFirstTs = vt ? await vt.getFirstTimestamp() : null;
    const durationSec = await input.computeDuration();
    ctx.postMessage({ type: 'info', codec, channels: track.numberOfChannels, sampleRate: track.sampleRate, firstTs, videoFirstTs, durationSec, tracks: tracks.length });

    let convertCodec: AudioCodec | null = null;
    if (m.mode === 'convert') {
      if (codec === 'ac3' || codec === 'eac3') {
        const ext = await import('@mediabunny/ac3');
        ext.registerAc3Decoder();
      }
      if (!(await canDecodeAudio(codec as AudioCodec))) {
        ctx.postMessage({ type: 'error', code: 'unsupported', message: `This device cannot decode ${codec}.` });
        return;
      }
      const order: AudioCodec[] = m.convertCodec === 'aac' ? ['aac', 'opus'] : ['opus', 'aac'];
      for (const c of order) {
        if (await canEncodeAudio(c, { numberOfChannels: 2, sampleRate: 48000, bitrate: m.convertBitrate ?? 128_000 })) {
          convertCodec = c;
          break;
        }
      }
      if (!convertCodec) {
        ctx.postMessage({ type: 'error', code: 'unsupported', message: 'This device cannot encode Opus or AAC (WebCodecs).' });
        return;
      }
    }
    const outCodec = convertCodec ?? codec;
    const webm = outCodec === 'vorbis';
    const mime = webm ? 'audio/webm' : 'audio/mp4';

    // Output sink: sequential parts of <= partBytes; writes behind the current part become patches for the page.
    let cur: Uint8Array[] = [];
    let curStart = 0;
    let curLen = 0;
    let index = 0;
    let total = 0;
    let held = 0;
    let peakHeld = 0;
    const flush = async () => {
      if (!curLen) return;
      const blob = new Blob(cur as BlobPart[]);
      const i = index++;
      const pos = curStart;
      curStart += curLen;
      cur = [];
      curLen = 0;
      held += blob.size;
      peakHeld = Math.max(peakHeld, held);
      const acked = new Promise<void>((res) => acks.set(i, res));
      ctx.postMessage({ type: 'part', index: i, blob, position: pos });
      // Backpressure: at most one part waiting for the page.
      await acked;
      held -= blob.size;
    };
    const writeAt = async (data: Uint8Array, position: number) => {
      const end = curStart + curLen;
      if (position === end) {
        cur.push(data.slice());
        curLen += data.byteLength;
        total = Math.max(total, curStart + curLen);
        if (curLen >= partBytes) await flush();
        return;
      }
      if (position > end) throw new Error(`gap in output at ${position} (written ${end})`);
      if (position + data.byteLength > end) throw new Error(`overlapping write at ${position}`);
      if (position >= curStart) {
        // Inside the part being built: patch it in memory.
        const flat = new Uint8Array(curLen);
        let o = 0;
        for (const c of cur) {
          flat.set(c, o);
          o += c.byteLength;
        }
        flat.set(data, position - curStart);
        cur = [flat];
        return;
      }
      if (position + data.byteLength > curStart) throw new Error(`write across a stored part boundary at ${position}`);
      ctx.postMessage({ type: 'patch', position, data: data.slice() });
    };
    const target = new StreamTarget(
      new WritableStream<StreamTargetChunk>({
        write: (c) => writeAt(c.data, c.position),
      }),
      { chunked: true, chunkSize: Math.min(partBytes, 4 * 1024 * 1024) },
    );
    const format = webm ? new WebMOutputFormat({ minimumClusterDuration: 2 }) : new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 4 });
    const output = new Output({ format, target });
    const conv = await Conversion.init({
      input,
      output,
      video: { discard: true },
      audio: (t) =>
        t.number === track.number
          ? convertCodec
            ? { codec: convertCodec, numberOfChannels: 2, sampleRate: 48000, bitrate: m.convertBitrate ?? 128_000, forceTranscode: true }
            : {}
          : { discard: true },
      copy: convertCodec ? false : { mode: 'forced' },
      tags: {},
      showWarnings: false,
    });
    if (!conv.isValid || !conv.utilizedTracks.length) {
      const why = conv.discardedTracks.find((d) => d.track.number === track.number && d.track.type === 'audio')?.reason ?? 'not valid';
      ctx.postMessage({ type: 'error', code: 'unsupported', message: `Cannot write ${codec} into ${webm ? 'WebM' : 'MP4'} here (${why}).` });
      return;
    }
    let lastSent = 0;
    conv.onProgress = (_p, processedSec) => {
      const now = Date.now();
      if (now - lastSent < 250) return;
      lastSent = now;
      ctx.postMessage({ type: 'progress', processedSec, durationSec });
    };
    await conv.execute();
    await flush();
    const trimStart = Math.max(0, firstTs);
    ctx.postMessage({
      type: 'done',
      bytes: total,
      parts: index,
      outCodec,
      mime,
      channels: convertCodec ? 2 : track.numberOfChannels,
      sampleRate: convertCodec ? 48000 : track.sampleRate,
      trimStart,
      firstTs,
      videoFirstTs,
      durationSec,
      converted: !!convertCodec,
      peakHeld,
    });
  } catch (err) {
    ctx.postMessage({ type: 'error', code: 'failed', message: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
  } finally {
    try {
      input?.dispose();
    } catch {
      /* ignore */
    }
    acks = new Map();
  }
}
