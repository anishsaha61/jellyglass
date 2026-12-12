// OWNER: music/offline agent.
// Streaming rewrite of a FRAGMENTED MP4 (what Jellyfin sends for `/Videos/{id}/stream.mp4?Context=Streaming`) into an
// AUDIO-ONLY fragmented MP4, while it downloads. Pure byte work, no dependencies, bounded memory (one fragment).
//
// Why: Jellyfin honours `AudioStreamIndex` only on VIDEO requests, so an extra audio track arrives with a tiny picture
// track. Chrome's <audio> element still demuxes AND DECODES that picture track; its 1 frame/s stream has a keyframe only
// every few minutes, and after a seek Chrome fed it a non-key frame and failed the whole element with
// "PIPELINE_ERROR_DECODE: Failed to send video packet for decoding" (seen in headless Chrome 158). Keeping only the
// audio track avoids that, saves the bytes, and saves decoding a video nobody sees (battery).
//
// What it does, box by box (ISO/IEC 14496-12):
// - ftyp / styp / free / emsg / prft: copied.
// - moov: keeps mvhd, the first sound track (`trak` whose hdlr is 'soun'), `mvex` with that track's trex (+ mehd),
//   drops the other tracks. A moov without `mvex` is not fragmented: the rest of the file is copied unchanged
//   (`passthrough`), i.e. the old behaviour (file kept with its picture track).
// - moof + mdat: the audio `traf` is kept, its sample bytes are cut out of the mdat, `tfhd` becomes
//   default-base-is-moof (no absolute base_data_offset) and every `trun` gets a data_offset into the new mdat.
// - sidx / mfra: dropped (they index the original layout).
// - Box sizes of 0: ffmpeg writes moof / traf sizes by seeking back. On a pipe (and for a reader of a growing file that
//   reads before the fix-up, which is how Jellyfin serves a progressive transcode) they arrive as 0; their real size is
//   measured from their children (seen with the mock server, whose ffmpeg writes to a pipe).
// Anything unexpected throws: the caller then stores the stream unchanged instead.

const te = new TextDecoder('latin1');
const typeAt = (b: Uint8Array, o: number) => te.decode(b.subarray(o, o + 4));
const u32 = (b: Uint8Array, o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) * 4294967296 + u32(b, o + 4);
const i32 = (b: Uint8Array, o: number) => u32(b, o) | 0;
function put32(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}

interface Box {
  type: string;
  /** Offset of the box start inside `buf`. */
  start: number;
  /** Header size (8 or 16). */
  hdr: number;
  size: number;
}

/** Child boxes of the payload [from, to) of `buf`. */
function children(buf: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let o = from;
  while (o + 8 <= to) {
    let size = u32(buf, o);
    const type = typeAt(buf, o + 4);
    let hdr = 8;
    if (size === 1) {
      size = u64(buf, o + 8);
      hdr = 16;
    } else if (size === 0) size = to - o;
    if (size < hdr || o + size > to) throw new Error(`bad ${type} box`);
    out.push({ type, start: o, hdr, size });
    o += size;
  }
  return out;
}
const payload = (b: Box) => [b.start + b.hdr, b.start + b.size] as const;
const slice = (buf: Uint8Array, b: Box) => buf.subarray(b.start, b.start + b.size);

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const len = 8 + parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(len);
  put32(out, 0, len);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let o = 8;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

/** Track id of a trak (tkhd) and its handler type (mdia/hdlr). */
function trakInfo(buf: Uint8Array, trak: Box): { id: number; handler: string; timescale: number } {
  let id = -1;
  let handler = '';
  let timescale = 0;
  for (const c of children(buf, ...payload(trak))) {
    if (c.type === 'tkhd') {
      const p = c.start + c.hdr;
      id = buf[p] === 1 ? u32(buf, p + 4 + 16) : u32(buf, p + 4 + 8);
    } else if (c.type === 'mdia') {
      for (const m of children(buf, ...payload(c))) {
        if (m.type === 'hdlr') handler = typeAt(buf, m.start + m.hdr + 8);
        else if (m.type === 'mdhd') {
          const p = m.start + m.hdr;
          timescale = buf[p] === 1 ? u32(buf, p + 4 + 16) : u32(buf, p + 4 + 8);
        }
      }
    }
  }
  return { id, handler, timescale };
}

interface TrexDefaults {
  size: number;
  duration: number;
}

const MOOF_KIDS = new Set(['mfhd', 'traf', 'pssh', 'meta', 'udta']);
const TRAF_KIDS = new Set(['tfhd', 'tfdt', 'trun', 'sdtp', 'sbgp', 'sgpd', 'subs', 'saiz', 'saio', 'senc', 'meta', 'udta', 'uuid']);

export interface AudioOnlyInfo {
  /** 'audio-only': picture track removed; 'passthrough': stored unchanged (not fragmented / no picture track). */
  mode: 'audio-only' | 'passthrough' | 'pending';
  audioTrackId: number;
  droppedTracks: number;
  fragments: number;
  /** End of the audio received so far, in media seconds (tfdt + sample durations of the last fragment; 0 = unknown). */
  mediaSec: number;
}

export class Mp4AudioOnly {
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  /** Absolute input offset of the first pending byte. */
  private pos = 0;
  private trackId = -1;
  private trexSize = new Map<number, TrexDefaults>();
  private moof: { abs: number; bytes: Uint8Array } | null = null;
  private passthrough = false;
  private seenMoov = false;
  readonly info: AudioOnlyInfo = { mode: 'pending', audioTrackId: -1, droppedTracks: 0, fragments: 0, mediaSec: 0 };
  /** Audio track timescale (mdhd), for `info.mediaSec`. */
  private timescale = 0;

  /** Feed input bytes; returns output bytes ready to store (possibly none). */
  push(chunk: Uint8Array): Uint8Array[] {
    if (this.passthrough) return [chunk];
    this.pending.push(chunk);
    this.pendingBytes += chunk.byteLength;
    const out: Uint8Array[] = [];
    for (;;) {
      if (this.passthrough) {
        // Switched while parsing: everything still pending goes out unchanged.
        if (this.pendingBytes) out.push(this.take(this.pendingBytes));
        return out;
      }
      const head = this.peek(16);
      if (!head || head.byteLength < 8) return out;
      let size = u32(head, 0);
      if (size === 1) {
        if (head.byteLength < 16) return out;
        size = u64(head, 8);
      }
      if (size === 0) {
        const type = typeAt(head, 4);
        if (type !== 'moof') return out; // box to end of file: handled in end()
        const m = this.measure(0, MOOF_KIDS);
        if (!m) return out; // need more bytes
        const abs = this.pos;
        const bytes = this.take(m.size);
        for (const [off, sz] of m.patches) put32(bytes, off, sz);
        out.push(...this.onBox('moof', abs, bytes));
        continue;
      }
      if (size < 8) throw new Error('bad box size');
      if (this.pendingBytes < size) return out;
      const abs = this.pos;
      const bytes = this.take(size);
      out.push(...this.onBox(typeAt(bytes, 4), abs, bytes));
    }
  }

  /** End of input: flush what is left. Throws if the stream ended inside a box (incomplete download). */
  end(): Uint8Array[] {
    if (this.passthrough) return [];
    if (this.pendingBytes) {
      const head = this.peek(8)!;
      if (u32(head, 0) === 0) {
        const abs = this.pos;
        const bytes = this.take(this.pendingBytes);
        put32(bytes, 0, bytes.byteLength);
        return this.onBox(typeAt(bytes, 4), abs, bytes);
      }
      throw new Error('stream ended inside a box');
    }
    if (this.moof) throw new Error('fragment without media data');
    return [];
  }

  /** `n` pending bytes starting at `rel` (relative to the first pending byte), or null if not received yet. */
  private readAt(rel: number, n: number): Uint8Array | null {
    if (rel + n > this.pendingBytes) return null;
    const out = new Uint8Array(n);
    let skip = rel;
    let o = 0;
    for (const c of this.pending) {
      if (skip >= c.byteLength) {
        skip -= c.byteLength;
        continue;
      }
      const k = Math.min(c.byteLength - skip, n - o);
      out.set(c.subarray(skip, skip + k), o);
      o += k;
      skip = 0;
      if (o >= n) break;
    }
    return out;
  }

  /**
   * Real size of a container box at pending offset `rel` whose size field is 0: its children up to the first box type
   * that cannot be one of them. Nested zero-size `traf`s are measured the same way. Patches are [pending offset, size]
   * (the moof starts at pending offset 0, so they are offsets inside the moof). null = more bytes needed.
   */
  private measure(rel: number, kids: Set<string>): { size: number; patches: Array<[number, number]> } | null {
    const patches: Array<[number, number]> = [];
    let o = rel + 8;
    for (;;) {
      const h = this.readAt(o, 8);
      if (!h) return null;
      const t = typeAt(h, 4);
      if (!kids.has(t)) break;
      let sz = u32(h, 0);
      if (sz === 1) {
        const l = this.readAt(o + 8, 8);
        if (!l) return null;
        sz = u64(l, 0);
      } else if (sz === 0) {
        if (t === 'traf') {
          const inner = this.measure(o, TRAF_KIDS);
          if (!inner) return null;
          sz = inner.size;
          patches.push(...inner.patches);
        } else if (t === 'trun') {
          // A trun's size follows from its flags and sample count.
          const f = this.readAt(o + 8, 8);
          if (!f) return null;
          const flags = u32(f, 0) & 0xffffff;
          const per = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
          sz = 16 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0) + u32(f, 4) * per;
          patches.push([o, sz]);
        } else throw new Error(`zero-size ${t}`);
      }
      if (sz < 8) throw new Error('bad child size');
      o += sz;
    }
    patches.push([rel, o - rel]);
    return { size: o - rel, patches };
  }

  /** The first `n` pending bytes (fewer if not received yet), copying at most `n` bytes. */
  private peek(n: number): Uint8Array | null {
    if (!this.pendingBytes) return null;
    const first = this.pending[0]!;
    const want = Math.min(n, this.pendingBytes);
    if (first.byteLength >= want) return first.subarray(0, want);
    const out = new Uint8Array(want);
    let o = 0;
    for (const c of this.pending) {
      const k = Math.min(c.byteLength, want - o);
      out.set(c.subarray(0, k), o);
      o += k;
      if (o >= want) break;
    }
    return out;
  }

  private take(n: number): Uint8Array {
    const parts: Uint8Array[] = [];
    let need = n;
    let i = 0;
    while (need > 0) {
      const c = this.pending[i]!;
      if (c.byteLength <= need) {
        parts.push(c);
        i++;
        need -= c.byteLength;
      } else {
        parts.push(c.subarray(0, need));
        this.pending[i] = c.subarray(need);
        need = 0;
      }
    }
    this.pending.splice(0, i); // one O(n) splice per box, not one shift per chunk
    this.pendingBytes -= n;
    this.pos += n;
    return parts.length === 1 ? parts[0]! : concat(parts);
  }

  private onBox(type: string, abs: number, bytes: Uint8Array): Uint8Array[] {
    switch (type) {
      case 'moov':
        return [this.rewriteMoov(bytes)];
      case 'moof':
        if (!this.seenMoov) throw new Error('moof before moov');
        this.moof = { abs, bytes };
        return [];
      case 'mdat': {
        if (!this.moof) return this.seenMoov ? [] : [bytes]; // media data without a fragment header: nothing of ours
        const out = this.rewriteFragment(this.moof.abs, this.moof.bytes, abs, bytes);
        this.moof = null;
        this.info.fragments++;
        return out;
      }
      case 'sidx':
      case 'mfra':
        return [];
      default:
        return [bytes];
    }
  }

  private rewriteMoov(buf: Uint8Array): Uint8Array {
    this.seenMoov = true;
    const kids = children(buf, 8, buf.byteLength);
    const traks = kids.filter((k) => k.type === 'trak').map((k) => ({ k, ...trakInfo(buf, k) }));
    const audio = traks.find((t) => t.handler === 'soun');
    const mvex = kids.find((k) => k.type === 'mvex');
    if (!audio) throw new Error('no audio track');
    if (!mvex || traks.length === 1) {
      // Not fragmented (sample tables in moov) or nothing to remove: keep the file as it is.
      this.passthrough = true;
      this.info.mode = 'passthrough';
      this.info.audioTrackId = audio.id;
      return buf;
    }
    this.trackId = audio.id;
    this.timescale = audio.timescale;
    this.info.audioTrackId = audio.id;
    this.info.droppedTracks = traks.length - 1;
    this.info.mode = 'audio-only';
    const parts: Uint8Array[] = [];
    for (const k of kids) {
      if (k.type === 'trak') {
        if (k === audio.k) parts.push(slice(buf, k));
      } else if (k.type === 'mvex') {
        const sub: Uint8Array[] = [];
        for (const m of children(buf, ...payload(k))) {
          if (m.type === 'trex') {
            const p = m.start + m.hdr;
            const id = u32(buf, p + 4);
            this.trexSize.set(id, { size: u32(buf, p + 16), duration: u32(buf, p + 12) });
            if (id === this.trackId) sub.push(slice(buf, m));
          } else sub.push(slice(buf, m));
        }
        parts.push(box('mvex', ...sub));
      } else parts.push(slice(buf, k));
    }
    return box('moov', ...parts);
  }

  private rewriteFragment(moofAbs: number, moof: Uint8Array, mdatAbs: number, mdat: Uint8Array): Uint8Array[] {
    const kids = children(moof, 8, moof.byteLength);
    let prevTrafEnd = moofAbs;
    let trafIndex = 0;
    const ranges: Array<[number, number]> = [];
    let newTraf: { pieces: Uint8Array[]; truns: Array<{ piece: number; offsetAt: number; bytes: number }> } | null = null;
    for (const k of kids) {
      if (k.type !== 'traf') continue;
      const tk = children(moof, ...payload(k));
      const tfhd = tk.find((c) => c.type === 'tfhd');
      if (!tfhd) throw new Error('traf without tfhd');
      const tp = tfhd.start + tfhd.hdr;
      const tflags = u32(moof, tp) & 0xffffff;
      const id = u32(moof, tp + 4);
      let o = tp + 8;
      let base: number;
      if (tflags & 0x1) {
        base = u64(moof, o);
        o += 8;
      } else base = tflags & 0x020000 ? moofAbs : trafIndex === 0 ? moofAbs : prevTrafEnd;
      if (tflags & 0x2) o += 4;
      let defDur = this.trexSize.get(id)?.duration ?? 0;
      if (tflags & 0x8) {
        defDur = u32(moof, o);
        o += 4;
      }
      const defSize = tflags & 0x10 ? u32(moof, o) : (this.trexSize.get(id)?.size ?? 0);
      let decodeTime = -1;
      let durSum = 0;
      trafIndex++;
      const mine = id === this.trackId;
      const truns: Array<{ piece: number; offsetAt: number; bytes: number }> = [];
      const pieces: Uint8Array[] = [];
      let next = base;
      for (const c of tk) {
        if (c.type === 'tfhd') {
          if (!mine) continue;
          // Same tfhd without base_data_offset, as default-base-is-moof.
          const nb = new Uint8Array(tfhd.size - (tflags & 0x1 ? 8 : 0));
          nb.set(moof.subarray(tfhd.start, tp + 8), 0);
          put32(nb, 0, nb.byteLength);
          put32(nb, tfhd.hdr, (u32(moof, tp) & 0xff000000) | ((tflags & ~0x1) | 0x020000));
          nb.set(moof.subarray(tp + 8 + (tflags & 0x1 ? 8 : 0), tfhd.start + tfhd.size), tfhd.hdr + 8);
          if (tfhd.hdr !== 8) throw new Error('large tfhd');
          pieces.push(nb);
        } else if (c.type === 'trun') {
          const p = c.start + c.hdr;
          const vf = u32(moof, p);
          const flags = vf & 0xffffff;
          const count = u32(moof, p + 4);
          let q = p + 8;
          let start = next;
          if (flags & 0x1) {
            start = base + i32(moof, q);
            q += 4;
          }
          const afterOffset = q;
          if (flags & 0x4) q += 4;
          let bytes = 0;
          const per = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
          for (let i = 0; i < count; i++) {
            let s = q + i * per;
            if (mine) durSum += flags & 0x100 ? u32(moof, s) : defDur;
            if (flags & 0x100) s += 4;
            bytes += flags & 0x200 ? u32(moof, s) : defSize;
          }
          next = start + bytes;
          if (!mine) continue;
          ranges.push([start, bytes]);
          // trun with a data_offset field (value filled in once the new moof size is known).
          const rest = moof.subarray(afterOffset, c.start + c.size);
          const nb = new Uint8Array(8 + 8 + 4 + rest.byteLength);
          put32(nb, 0, nb.byteLength);
          nb.set([0x74, 0x72, 0x75, 0x6e], 4); // 'trun'
          put32(nb, 8, (vf & 0xff000000) | flags | 0x1);
          put32(nb, 12, count);
          nb.set(rest, 20);
          truns.push({ piece: pieces.length, offsetAt: 16, bytes });
          pieces.push(nb);
          if (c.hdr !== 8) throw new Error('large trun');
        } else if (mine) {
          if (c.type === 'tfdt') {
            const p = c.start + c.hdr;
            decodeTime = moof[p] === 1 ? u64(moof, p + 4) : u32(moof, p + 4);
          }
          if (c.type === 'saio' || c.type === 'senc' || c.type === 'saiz') throw new Error('encrypted fragment');
          pieces.push(slice(moof, c));
        }
      }
      prevTrafEnd = next;
      if (mine) {
        newTraf = { pieces, truns };
        if (decodeTime >= 0 && this.timescale > 0) this.info.mediaSec = (decodeTime + durSum) / this.timescale;
      }
    }
    if (!newTraf) return []; // a fragment without audio samples
    const mfhd = kids.find((k) => k.type === 'mfhd');
    const trafBox = box('traf', ...newTraf.pieces);
    const moofOut = box('moof', ...(mfhd ? [slice(moof, mfhd)] : []), trafBox);
    // Patch the data offsets: relative to the new moof start, samples follow the 8-byte mdat header in trun order.
    const trafStart = 8 + (mfhd ? mfhd.size : 0);
    let pieceOff = trafStart + 8;
    const pieceStarts = newTraf.pieces.map((p) => {
      const s = pieceOff;
      pieceOff += p.byteLength;
      return s;
    });
    let dataOff = moofOut.byteLength + 8;
    for (const t of newTraf.truns) {
      put32(moofOut, pieceStarts[t.piece]! + t.offsetAt, dataOff);
      dataOff += t.bytes;
    }
    const mdatHdr = mdat[0] === 0 && mdat[1] === 0 && mdat[2] === 0 && mdat[3] === 1 ? 16 : 8;
    const media: Uint8Array[] = [];
    for (const [start, len] of ranges) {
      const rel = start - mdatAbs;
      if (rel < mdatHdr || rel + len > mdat.byteLength) throw new Error('samples outside the media data box');
      media.push(mdat.subarray(rel, rel + len));
    }
    return [moofOut, box('mdat', ...media)];
  }
}
