import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyCaptureInputRoute,
  inputSubRoutingMatches,
  selectableCaptureInputRoutes,
  sourceBankDisplayLabel,
} from './source-routing.js';

test('external input read-back accepts legacy editor channel labels', () => {
  assert.equal(inputSubRoutingMatches('1', 'Input 1'), true);
  assert.equal(inputSubRoutingMatches('1/2', 'Input 1/2'), true);
  assert.equal(inputSubRoutingMatches('Input 1', 'Input 1'), true);
  assert.equal(inputSubRoutingMatches('2', 'Input 1'), false);
  assert.equal(inputSubRoutingMatches('Guitar', 'Input 1'), false);
});

test('capture route policy separates selectable routes from the known raw Push input', () => {
  const rawPushPort = 'Push2 Input (Ableton Push 2 (User Port))';
  const availableInputRoutings = ['No Input', 'All Ins', 'FromPush', 'Push2 Input', rawPushPort];
  assert.deepEqual(
    selectableCaptureInputRoutes(availableInputRoutings),
    ['All Ins', 'FromPush'],
  );
  assert.deepEqual(
    ['All Ins', 'FromPush', 'Push2 Input', rawPushPort].map((inputRouting) => (
      classifyCaptureInputRoute(inputRouting, { availableInputRoutings })
    )),
    [{
      inputRouting: 'All Ins', available: true, selectable: true, knownIncompatible: false,
    }, {
      inputRouting: 'FromPush', available: true, selectable: true, knownIncompatible: false,
    }, {
      inputRouting: 'Push2 Input', available: true, selectable: false, knownIncompatible: true,
    }, {
      inputRouting: rawPushPort, available: true, selectable: false, knownIncompatible: true,
    }],
  );
  assert.deepEqual(
    classifyCaptureInputRoute('Offline Interface', { availableInputRoutings }),
    {
      inputRouting: 'Offline Interface', available: false,
      selectable: true, knownIncompatible: false,
    },
  );
});

test('Source Bank display labels prefer sound, then capture route, then stable bank identity', () => {
  const bank = { id: 'source-midi-2', type: 'midi' };
  assert.equal(sourceBankDisplayLabel(bank), 'MIDI Source 2');
  assert.equal(sourceBankDisplayLabel({
    ...bank,
    captureInputRouting: 'All Ins',
    captureInputSubRouting: 'All Channels',
  }), 'All Ins / All Channels');
  assert.equal(sourceBankDisplayLabel({
    ...bank,
    captureInputRouting: 'All Ins',
    captureInputSubRouting: 'All Channels',
    preparedState: '  Stage Keys  ',
  }), 'Stage Keys');
});
