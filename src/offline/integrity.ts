// OWNER: music/offline agent.
// Integrity check of a stored download: every segment present, the right size, the sizes adding up to the file size,
// and a file header that matches the container (an MP4 starts with a box such as `ftyp`, an MKV with the EBML magic).
// Run when a download completes (a failure marks the download as an error instead of "done") and from
// Downloads > Details > Verify. Reads only Blob sizes and the first 16 bytes: cheap even for a 4 GB file.
import { dbGetSegmentRows } from './db';

/** How the segments of a download are laid out. 'ranged': fixed `segSize` pieces (last one shorter).
 *  'stream': one connection cut into pieces of at least `segSize` (sizes vary; old single-stream and compatible copies). */
export type SegmentLayout = 'ranged' | 'stream';

export interface VerifyResult {
  ok: boolean;
  /** ISO time of the check. */
  at: string;
  /** Bytes found / expected. */
  bytes: number;
  expected: number;
  segments: number;
  expectedSegments: number;
  /** What the first bytes look like ("mp4", "mkv", ...), or "unknown". */
  header: string;
  /** Human readable problems (empty when ok): missing / short / wrong-size data. */
  problems: string[];
  /** Suspicious but not proof of damage (e.g. the header does not look like the container): shown, does not fail. */
  warnings: string[];
  /** Ranged layout only: indices of segments with the wrong size (deleted by the caller so a resume fetches them again). */
  badSegments: number[];
  missingSegments: number[];
}

export interface VerifyInput {
  itemId: string;
  storage?: 'idb' | 'cache';
  segSize?: number;
  segCount?: number;
  totalBytes?: number;
  size: number;
  container?: string;
  layout?: SegmentLayout;
}

/** Container family from a file's first bytes. */
export function sniffContainer(b: Uint8Array): string {
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'mkv'; // EBML (MKV / WebM)
  if (b.length >= 8) {
    const box = String.fromCharCode(b[4]!, b[5]!, b[6]!, b[7]!);
    if (['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot', 'styp', 'sidx', 'moof'].includes(box)) return 'mp4';
  }
  if (b.length >= 12 && String.fromCharCode(b[0]!, b[1]!, b[2]!, b[3]!) === 'RIFF') {
    const t = String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!);
    return t === 'AVI ' ? 'avi' : t === 'WAVE' ? 'wav' : 'riff';
  }
  if (b[0] === 0x47) return 'ts';
  if (b.length >= 5 && b[4] === 0x47) return 'ts'; // M2TS (4-byte timestamp prefix)
  if (b.length >= 4 && String.fromCharCode(b[0]!, b[1]!, b[2]!, b[3]!) === 'fLaC') return 'flac';
  if (b.length >= 4 && String.fromCharCode(b[0]!, b[1]!, b[2]!, b[3]!) === 'OggS') return 'ogg';
  if (b.length >= 3 && String.fromCharCode(b[0]!, b[1]!, b[2]!) === 'ID3') return 'mp3';
  if (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) return 'mp3'; // MPEG audio frame sync (also ADTS AAC)
  if (b.length >= 16 && b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75) return 'asf';
  if (b.length >= 3 && String.fromCharCode(b[0]!, b[1]!, b[2]!) === 'FLV') return 'flv';
  return 'unknown';
}

/** Expected header family for a stored container, or null when we do not check it. */
function expectedFamily(container: string | undefined): string[] | null {
  const c = (container ?? '').toLowerCase().split(',')[0]?.trim() ?? '';
  if (['mp4', 'm4v', 'mov', 'm4a', '3gp', 'mj2', 'm4b'].includes(c)) return ['mp4'];
  if (['mkv', 'webm', 'mka', 'matroska'].includes(c)) return ['mkv'];
  if (['ts', 'm2ts', 'mts'].includes(c)) return ['ts'];
  if (c === 'avi') return ['avi'];
  if (c === 'flac') return ['flac'];
  if (c === 'ogg' || c === 'oga' || c === 'opus') return ['ogg'];
  if (c === 'wav') return ['wav'];
  if (c === 'mp3') return ['mp3'];
  return null;
}

async function headerOf(blob: Blob | undefined): Promise<string> {
  if (!blob || blob.size === 0) return 'empty';
  try {
    return sniffContainer(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
  } catch (e) {
    return `unreadable (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** Infer the layout of records written before `layout` was stored: equal-size pieces = ranged. */
export function inferLayout(sizes: number[], segSize: number | undefined): SegmentLayout {
  if (!segSize) return 'stream';
  return sizes.slice(0, -1).every((s) => s === segSize) ? 'ranged' : 'stream';
}

/** Check a COMPLETED download as stored. Never throws (storage errors become problems). */
export async function verifyStoredMedia(rec: VerifyInput, openLegacy?: () => Promise<Blob | null>): Promise<VerifyResult> {
  const at = new Date().toISOString();
  const expected = rec.totalBytes || rec.size || 0;
  const problems: string[] = [];
  const badSegments: number[] = [];
  const missingSegments: number[] = [];
  const warnings: string[] = [];
  const family = expectedFamily(rec.container);
  const checkHeader = (header: string) => {
    if (header === 'empty') problems.push('The stored file is empty.');
    else if (header.startsWith('unreadable')) problems.push(`The first bytes cannot be read: ${header}.`);
    else if (family && !family.includes(header))
      warnings.push(`The file does not start like a ${family[0]!.toUpperCase()} file (looks like: ${header}). It may be an error page or damaged data.`);
  };

  if (rec.storage !== 'idb') {
    let blob: Blob | null = null;
    try {
      blob = openLegacy ? await openLegacy() : null;
    } catch (e) {
      problems.push(`Could not open the stored file: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!blob) {
      if (!problems.length) problems.push('The stored file is missing (the browser may have cleared it).');
      return { ok: false, at, bytes: 0, expected, segments: 0, expectedSegments: 1, header: 'missing', problems, warnings, badSegments, missingSegments };
    }
    const header = await headerOf(blob);
    if (expected && blob.size !== expected) problems.push(`Size mismatch: ${blob.size} bytes stored, ${expected} expected.`);
    checkHeader(header);
    return { ok: !problems.length, at, bytes: blob.size, expected, segments: 1, expectedSegments: 1, header, problems, warnings, badSegments, missingSegments };
  }

  let rows: Array<{ index: number; blob: Blob }> = [];
  try {
    rows = await dbGetSegmentRows(rec.itemId);
  } catch (e) {
    problems.push(`Could not read the stored segments: ${e instanceof Error ? e.message : String(e)}`);
  }
  const sizes = rows.map((r) => r.blob.size);
  const bytes = sizes.reduce((a, b) => a + b, 0);
  const layout = rec.layout ?? inferLayout(sizes, rec.segSize);
  const expectedSegments = rec.segCount ?? rows.length;
  const have = new Set(rows.map((r) => r.index));
  for (let i = 0; i < expectedSegments; i++) if (!have.has(i)) missingSegments.push(i);
  if (missingSegments.length)
    problems.push(`${missingSegments.length} of ${expectedSegments} segments ${missingSegments.length === 1 ? 'is' : 'are'} missing (first: #${missingSegments[0]}).`);
  if (rows.length > expectedSegments) problems.push(`${rows.length - expectedSegments} unexpected extra segments are stored.`);
  if (layout === 'ranged' && rec.segSize && expected) {
    for (const r of rows) {
      const want = Math.max(0, Math.min(expected, (r.index + 1) * rec.segSize) - r.index * rec.segSize);
      if (r.blob.size !== want) badSegments.push(r.index);
    }
    if (badSegments.length) problems.push(`${badSegments.length} segment${badSegments.length === 1 ? ' has' : 's have'} the wrong size (first: #${badSegments[0]}).`);
  }
  if (expected && bytes !== expected) problems.push(`Size mismatch: ${bytes} bytes stored, ${expected} expected (${bytes < expected ? 'short' : 'too long'} by ${Math.abs(expected - bytes)}).`);
  const header = await headerOf(rows.find((r) => r.index === 0)?.blob);
  if (have.has(0)) checkHeader(header);
  return { ok: !problems.length, at, bytes, expected, segments: rows.length, expectedSegments, header, problems, warnings, badSegments, missingSegments };
}
