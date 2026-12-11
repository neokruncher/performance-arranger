import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  BRIDGE_FILE,
  CAPABILITIES_FILE,
  bridgeLomCalls,
  documentedLomSurface,
  loadBridge,
} from './bridge-vm.mjs';

// T5 (2026-09-10): PF2 called Song.begin_undo_step, which Live 12.4.5 does
// not have; the bridge VM stub accepted any call() and nothing offline said
// so until the maintainer read 112 error lines in Live's log. The bridge may call only
// the LOM methods the capability record lists, and the list may name only
// methods the bridge calls.
test('every LOM method the bridge calls is on the documented surface, and nothing stale is listed', async () => {
  const called = bridgeLomCalls(await readFile(BRIDGE_FILE, 'utf8'));
  const documented = documentedLomSurface(await readFile(CAPABILITIES_FILE, 'utf8'));
  assert.deepEqual(called.filter((method) => !documented.includes(method)), [], 'undocumented LOM calls');
  assert.deepEqual(documented.filter((method) => !called.includes(method)), [], 'listed but never called');
});

test('the scan catches the undo-step calls that passed offline in PF2', () => {
  const called = bridgeLomCalls("song().call('begin_undo_step');\napi.call(flag ? 'fire' : 'create_clip', 4);");
  assert.deepEqual(called, ['begin_undo_step', 'create_clip', 'fire']);
});

test('the bridge VM records every call it does not model, and a real command stays on the surface', async () => {
  const documented = documentedLomSurface(await readFile(CAPABILITIES_FILE, 'utf8'));
  const bridge = await loadBridge({ tracks: ['ARR-Voice'] });
  // The stub does not model the transport: the call is recorded, not
  // swallowed, whatever the read-back then says.
  await bridge.command('stop');
  assert.ok(bridge.unmodeledCalls.some(({ method }) => method === 'stop_playing'), JSON.stringify(bridge.unmodeledCalls));
  assert.deepEqual(
    bridge.unmodeledCalls.map(({ method }) => method).filter((method) => !documented.includes(method)),
    [],
  );
});
