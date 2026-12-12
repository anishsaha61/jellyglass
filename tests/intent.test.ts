// Unit tests for src/external/intent.ts. Run: npm test   (node --test, Node >= 22.18 strips the types natively).
//
// `parseIntentUri` below is a faithful TypeScript port of AOSP Intent.parseUriInternal (new "#Intent;" format) from
// frameworks/base/core/java/android/content/Intent.java, together with android.net.Uri.decode and the parts of
// Uri.parse the media URL needs (scheme, authority, path, query). It is NOT the real Android class (no SDK / robolectric
// available here); it follows the same control flow, including its failure modes (unknown extra type, missing "end",
// number parse errors), so a string the real parser would reject is rejected here too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIntentUrl, isValidPackage, packageFor, playStoreUrl, redactToken, redactWith, type PlayerId } from '../src/external/intent.ts';

type Extra = { type: string; value: string | boolean | number | bigint };
interface ParsedIntent {
  action?: string;
  type?: string;
  pkg?: string;
  data?: string;
  extras: Record<string, Extra>;
}

/** android.net.Uri.decode: %XX -> UTF-8 bytes; malformed escapes throw like Uri.decode does (IllegalArgumentException). */
function uriDecode(s: string): string {
  if (!s.includes('%')) return s;
  const bytes: number[] = [];
  const enc = new TextEncoder();
  for (let i = 0; i < s.length; ) {
    if (s[i] === '%') {
      const h = s.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(h)) throw new Error(`bad escape in ${s}`);
      bytes.push(parseInt(h, 16));
      i += 3;
    } else {
      const cp = s.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      bytes.push(...enc.encode(ch));
      i += ch.length;
    }
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}

class URISyntaxException extends Error {}

function parseIntentUri(uri: string): ParsedIntent {
  const intent: ParsedIntent = { extras: {} };
  let scheme: string | null = null;
  // Intent.URI_INTENT_SCHEME check: the string must start with "intent:".
  if (!uri.startsWith('intent:')) throw new URISyntaxException('not an intent: URI');
  let i = uri.lastIndexOf('#');
  if (i === -1) throw new URISyntaxException('no #Intent; fragment (would be a plain VIEW)');
  if (!uri.startsWith('#Intent;', i)) throw new URISyntaxException('old format intent URI');
  let data = uri.substring(0, i);
  i += 8;
  intent.action = 'android.intent.action.VIEW'; // new Intent(ACTION_VIEW)
  while (i >= 0 && !uri.startsWith('end', i)) {
    let eq = uri.indexOf('=', i);
    if (eq < 0) eq = i - 1;
    const semi = uri.indexOf(';', i);
    if (semi < 0) throw new URISyntaxException('uri end not found');
    const value = eq < semi ? uriDecode(uri.substring(eq + 1, semi)) : '';
    if (uri.startsWith('action=', i)) intent.action = value;
    else if (uri.startsWith('category=', i)) {
      /* not used */
    } else if (uri.startsWith('type=', i)) intent.type = value;
    else if (uri.startsWith('package=', i)) intent.pkg = value;
    else if (uri.startsWith('scheme=', i)) scheme = value;
    else {
      const key = uriDecode(uri.substring(i + 2, eq));
      const tag = uri.substring(i, i + 2);
      const put = (type: string, v: Extra['value']) => (intent.extras[key] = { type, value: v });
      if (tag === 'S.') put('String', value);
      else if (tag === 'B.') put('boolean', value.toLowerCase() === 'true'); // Boolean.parseBoolean
      else if (tag === 'b.') put('byte', Number(strictInt(value, -128, 127)));
      else if (tag === 'c.') put('char', value.charAt(0));
      else if (tag === 'd.') put('double', strictFloat(value));
      else if (tag === 'f.') put('float', strictFloat(value));
      else if (tag === 'i.') put('int', Number(strictInt(value, -2147483648, 2147483647)));
      else if (tag === 'l.') put('long', strictInt(value, -(2n ** 63n), 2n ** 63n - 1n));
      else if (tag === 's.') put('short', Number(strictInt(value, -32768, 32767)));
      else throw new URISyntaxException('unknown EXTRA type');
    }
    i = semi + 1;
  }
  if (data.startsWith('intent:')) {
    data = data.substring(7);
    if (scheme != null) data = scheme + ':' + data;
  }
  if (data.length > 0) intent.data = data; // Uri.parse(data)
  return intent;
}

/** Integer.parseInt / Long.parseLong: optional sign + digits only. */
function strictInt(v: string, min: number | bigint, max: number | bigint): bigint {
  if (!/^[+-]?\d+$/.test(v)) throw new Error(`NumberFormatException: ${v}`);
  const n = BigInt(v);
  if (n < BigInt(min) || n > BigInt(max)) throw new Error(`NumberFormatException (range): ${v}`);
  return n;
}
function strictFloat(v: string): number {
  const n = Number(v);
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v)) throw new Error(`NumberFormatException: ${v}`);
  return n;
}

const TOKEN = 'tok3n/with+special&chars=%#;é';
const stream = (host = '192.168.0.111:8096', path = '/Videos/abc123/stream.mkv', token = TOKEN) =>
  `http://${host}${path}?static=true&MediaSourceId=abc123&ApiKey=${encodeURIComponent(token)}`;

/** Parse the built URL and check the data URI is the original URL. */
function roundTrip(url: string, player: PlayerId, extra: Partial<Parameters<typeof buildIntentUrl>[0]> = {}) {
  const intentUrl = buildIntentUrl({ url, player, ...extra });
  const parsed = parseIntentUri(intentUrl);
  // WHATWG URL may re-escape a few query characters (e.g. ' -> %27); the media URL must be identical after normalising.
  assert.equal(new URL(parsed.data!).href, new URL(url).href, 'data URI must be the media URL');
  assert.equal(parsed.action, 'android.intent.action.VIEW');
  assert.equal(parsed.type, 'video/*');
  return { intentUrl, parsed };
}

test('system chooser: no package, title + int position, data URI intact', () => {
  const { intentUrl, parsed } = roundTrip(stream(), 'ask', { title: 'Glass Horizon', positionMs: 83_500 });
  assert.equal(parsed.pkg, undefined);
  assert.deepEqual(parsed.extras['title'], { type: 'String', value: 'Glass Horizon' });
  assert.deepEqual(parsed.extras['position'], { type: 'int', value: 83500 });
  assert.equal(parsed.extras['browser_fallback_url'], undefined, 'no package -> no store fallback');
  assert.ok(intentUrl.startsWith('intent://192.168.0.111:8096/Videos/abc123/stream.mkv?'));
  assert.ok(intentUrl.includes('#Intent;scheme=http;'));
  assert.ok(intentUrl.endsWith(';end'));
});

test('VLC: package, long position, title; store fallback', () => {
  const { parsed } = roundTrip(stream(), 'vlc', { title: 'Movie', positionMs: 1234 });
  assert.equal(parsed.pkg, 'org.videolan.vlc');
  assert.deepEqual(parsed.extras['position'], { type: 'long', value: 1234n });
  assert.deepEqual(parsed.extras['title'], { type: 'String', value: 'Movie' });
  assert.equal(parsed.extras['browser_fallback_url']?.value, 'https://play.google.com/store/apps/details?id=org.videolan.vlc');
});

test('MX Player free / pro: int position, secure_uri, package', () => {
  for (const [id, pkg] of [['mx', 'com.mxtech.videoplayer.ad'], ['mxpro', 'com.mxtech.videoplayer.pro']] as const) {
    const { parsed } = roundTrip(stream(), id, { title: 'T', positionMs: 5000 });
    assert.equal(parsed.pkg, pkg);
    assert.deepEqual(parsed.extras['position'], { type: 'int', value: 5000 });
    assert.deepEqual(parsed.extras['secure_uri'], { type: 'boolean', value: true });
    assert.equal(parsed.extras['return_result'], undefined, 'results cannot be received through Chrome');
  }
});

test('mpv: package, int position, title', () => {
  const { parsed } = roundTrip(stream(), 'mpv', { title: 'T', positionMs: 42 });
  assert.equal(parsed.pkg, 'is.xyz.mpv');
  assert.deepEqual(parsed.extras['position'], { type: 'int', value: 42 });
});

test('other package: only the package (no undocumented extras); invalid package -> chooser', () => {
  const { parsed } = roundTrip(stream(), 'other', { customPackage: 'com.example.player', title: 'T', positionMs: 10 });
  assert.equal(parsed.pkg, 'com.example.player');
  assert.deepEqual(Object.keys(parsed.extras), ['browser_fallback_url']);
  const bad = roundTrip(stream(), 'other', { customPackage: 'not a package; evil=1' });
  assert.equal(bad.parsed.pkg, undefined);
  assert.equal(packageFor('other', ' com.a.b '), 'com.a.b');
  assert.ok(isValidPackage('is.xyz.mpv') && !isValidPackage('vlc') && !isValidPackage('a.b;c'));
});

test('without position (or position 0 / negative / NaN) there is no position extra', () => {
  for (const positionMs of [undefined, 0, -5, NaN, 0.4]) {
    const { parsed } = roundTrip(stream(), 'vlc', { title: 'T', positionMs });
    assert.equal(parsed.extras['position'], undefined, String(positionMs));
  }
  assert.equal(roundTrip(stream(), 'vlc', { positionMs: 1999.9 }).parsed.extras['position']?.value, 1999n);
});

test('titles with ; = & # % + unicode, quotes and spaces survive the round trip', () => {
  const titles = [
    'A;B',
    'x=y&z=1',
    'Fish # Chips',
    '100% Wolf',
    'a+b c',
    'Amélie — 千と千尋の神隠し 🎬',
    `He said "hi" and 'bye' <b>`,
    'end;',
    ';end;',
    'S.evil=1;package=com.evil;',
    '#Intent;scheme=http;end',
    'back\\slash',
    'line\nbreak',
  ];
  for (const title of titles) {
    for (const player of ['ask', 'vlc', 'mx', 'mpv'] as const) {
      const { parsed, intentUrl } = roundTrip(stream(), player, { title, positionMs: 1000 });
      assert.equal(parsed.extras['title']?.value, title, `${player}: ${JSON.stringify(title)}`);
      assert.ok(!/package=com\.evil/.test(intentUrl), 'injection through the title must be impossible');
      assert.equal(Object.keys(parsed.extras).filter((k) => k === 'evil').length, 0);
      assert.equal(intentUrl.split('#').length, 2, 'exactly one # (lastIndexOf("#") must find "#Intent;")');
    }
  }
  assert.equal(roundTrip(stream(), 'vlc', { title: '   ' }).parsed.extras['title'], undefined);
});

test('token with special characters stays in the data URI, byte for byte', () => {
  for (const token of ['abc123', 'a b', 'a/b+c=d', '%41', 'é;#&', '?=&', "quo'te\"", '你好']) {
    const url = stream('192.168.0.111:8096', '/Videos/x/stream.mp4', token);
    const { parsed } = roundTrip(url, 'vlc', { title: 'T' });
    const q = new URL(parsed.data!).searchParams.get('ApiKey');
    assert.equal(q, token);
  }
});

test('hosts, ports, https and base paths', () => {
  const cases = [
    'http://192.168.0.111:8096/Videos/x/stream?static=true&ApiKey=t',
    'https://jf.example.com/Videos/x/stream.mkv?static=true&ApiKey=t',
    'https://jf.example.com:8920/jellyfin/Videos/x/stream.mkv?static=true&ApiKey=t',
    'http://nas.local/jellyfin/Videos/x/stream?ApiKey=t',
    'http://[fd00::1]:8096/Videos/x/stream?ApiKey=t',
    'http://host/with%20space/Videos/x/stream.mkv?ApiKey=t',
  ];
  for (const url of cases) {
    const { parsed, intentUrl } = roundTrip(url, 'ask', { title: 'T', positionMs: 1 });
    const scheme = url.startsWith('https') ? 'scheme=https;' : 'scheme=http;';
    assert.ok(intentUrl.includes(`#Intent;${scheme}`), intentUrl);
    assert.equal(new URL(parsed.data!).host, new URL(url).host);
  }
});

test('credentials in the URL authority are dropped, non-http(s) is refused', () => {
  const { parsed } = roundTrip('http://192.168.0.111:8096/a/b?ApiKey=t', 'ask');
  assert.ok(!/@/.test(parsed.data!));
  const withUser = buildIntentUrl({ url: 'http://user:pw@192.168.0.111:8096/a?ApiKey=t', player: 'ask' });
  assert.ok(!withUser.includes('user') && !withUser.includes('pw'));
  assert.throws(() => buildIntentUrl({ url: 'file:///etc/passwd', player: 'ask' }));
  assert.throws(() => buildIntentUrl({ url: 'javascript:alert(1)', player: 'ask' }));
});

test('grammar sanity: a broken string is rejected by the reference parser', () => {
  assert.throws(() => parseIntentUri('intent://h/p#Intent;scheme=http;end'.replace('end', 'S.x=1')), URISyntaxException); // no ";end"
  assert.throws(() => parseIntentUri('intent://h/p#Intent;scheme=http;X.k=v;end'), URISyntaxException);
  assert.throws(() => parseIntentUri('intent://h/p#Intent;scheme=http;i.k=notanumber;end'));
  assert.throws(() => parseIntentUri('intent://h/p#Intent;scheme=http;S.k=%zz;end'));
});

test('store fallback URL is an https Play page and survives encoding', () => {
  assert.equal(playStoreUrl('is.xyz.mpv'), 'https://play.google.com/store/apps/details?id=is.xyz.mpv');
  const { intentUrl } = roundTrip(stream(), 'mpv');
  assert.ok(intentUrl.includes('S.browser_fallback_url=https%3A%2F%2Fplay.google.com%2Fstore%2Fapps%2Fdetails%3Fid%3Dis.xyz.mpv'));
});

test('redaction: token never survives in URL or intent text', () => {
  const token = 'zq9+def/ghi=jkl';
  const url = stream('h:1', '/Videos/x/stream.mkv', token);
  const intentUrl = buildIntentUrl({ url, player: 'vlc', title: 'T', positionMs: 1 });
  for (const text of [url, intentUrl, `fail: ${intentUrl} (retry)`]) {
    const out = redactWith(text, token);
    assert.ok(!out.includes('zq9') && !out.includes('def'), out);
    assert.ok(!out.includes(encodeURIComponent(token)) && !out.includes(token));
    assert.match(out, /ApiKey=REDACTED/);
  }
  assert.ok(redactToken('http://h/x?api_key=SECRET&a=1').includes('api_key=REDACTED&a=1'));
  assert.ok(redactToken('...ApiKey=SECRET#Intent;scheme=http;end').includes('ApiKey=REDACTED#Intent;'));
  // the rest of the string is untouched
  assert.ok(redactToken(intentUrl).includes('S.title=T'));
});
