import test from 'node:test';
import assert from 'node:assert/strict';
import { httpsCandidates, sameServerId } from '../src/lib/serverAddress.ts';

test('https candidates for a saved http address', () => {
  assert.deepEqual(httpsCandidates('http://192.168.0.111:8096'), ['https://192.168.0.111:8096', 'https://192.168.0.111', 'https://192.168.0.111:8920']);
  assert.deepEqual(httpsCandidates('http://nas.local/jellyfin/'), ['https://nas.local/jellyfin', 'https://nas.local:8920/jellyfin']);
  assert.deepEqual(httpsCandidates('http://[fd00::1]:8096')[0], 'https://[fd00::1]:8096');
});
test('nothing to suggest for https, empty or invalid addresses', () => {
  for (const v of ['https://192.168.0.111:18096', '', null, undefined, 'nonsense']) assert.deepEqual(httpsCandidates(v), []);
});
test('server ids', () => {
  assert.ok(sameServerId('F00D-feed', 'f00dfeed'));
  assert.ok(!sameServerId('a', 'b'));
  assert.ok(!sameServerId(null, null));
});
