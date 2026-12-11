import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../core/adapter/fake-live.js';
import * as provisioning from '../core/setup/provision.js';
import { ShowEngine } from '../core/show/show.js';
import { TransitionCoordinator } from '../core/show/transition.js';
import { RuntimeLiveAdapter } from '../device/src/lom-bridge/runtime-live-adapter.mjs';

test('supported runtime surface is fixed-rig only', async () => {
  assert.equal('buildProvisioningPlan' in provisioning, false);
  assert.equal('provisionSong' in provisioning, false);
  assert.equal('provisionBuses' in ShowEngine.prototype, false);
  for (const Adapter of [FakeLive, RuntimeLiveAdapter]) {
    for (const method of [
      'createSongBus',
      'getSongBus',
      'registerSongTrack',
      'registerSongTracks',
      'setSongActive',
    ]) assert.equal(method in Adapter.prototype, false, `${Adapter.name}.${method}`);
  }
  assert.throws(
    () => new ShowEngine({ adapter: {}, show: { songs: [] } }),
    (error) => error.code === 'show.fixed_setup',
  );

  const transition = new TransitionCoordinator({
    adapter: {},
    hud: { emit() {} },
  });
  await assert.rejects(
    transition.execute({ incoming: { songId: 'legacy' }, startIncoming() {} }),
    (error) => error.code === 'transition.binding_mode',
  );
});
