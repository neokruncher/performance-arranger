// K3 (2026-09-15): the bridge reads the open Set's file path (live_set
// file_path; the bridge probe read the canonical Set's exact path), so the
// runtime can read the saved Set's variation names. '' for a Set never saved.
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

test('getSetFilePath reads live_set file_path, and is empty for an unsaved Set', async () => {
  const saved = await loadBridge({ setFilePath: '/Shows/Tuesday Project/Tuesday.als' });
  saved.host.probe();
  await flush();
  assert.deepEqual(await saved.command('getSetFilePath', []), { ok: true, result: '/Shows/Tuesday Project/Tuesday.als' });
  const unsaved = await loadBridge();
  unsaved.host.probe();
  await flush();
  assert.deepEqual(await unsaved.command('getSetFilePath', []), { ok: true, result: '' });
});
