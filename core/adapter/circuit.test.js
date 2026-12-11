import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError } from './adapter.js';
import { createBridgeCircuit } from './circuit.js';

const timeoutError = () => new AdapterError('adapter.timeout', 'Live adapter command timed out');

function harness({ tripAfter = 2, probe } = {}) {
  const calls = [];
  let behavior = async () => 'ok';
  const circuit = createBridgeCircuit({
    tripAfter,
    send: async (command, options) => {
      calls.push({ command, options });
      return behavior(command, options);
    },
    probe: probe ?? (async () => behavior({ method: 'getTransport', args: [] }, {})),
  });
  return {
    circuit,
    calls,
    setBehavior(next) { behavior = next; },
  };
}

test('closed circuit passes commands and results through', async () => {
  const { circuit, calls } = harness();
  const result = await circuit.send({ method: 'getTransport', args: [] }, { timeoutMs: 10_000 });
  assert.equal(result, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(circuit.state, 'closed');
});

test('slow-but-succeeding commands never trip the circuit', async () => {
  const { circuit, setBehavior } = harness();
  setBehavior(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return 'slow-ok';
  });
  for (let index = 0; index < 5; index += 1) {
    assert.equal(await circuit.send({ method: 'getSlot', args: [] }), 'slow-ok');
  }
  assert.equal(circuit.state, 'closed');
  assert.equal(circuit.consecutiveTimeouts, 0);
});

test('non-timeout adapter errors never trip the circuit', async () => {
  const { circuit, setBehavior } = harness();
  setBehavior(async () => { throw new AdapterError('slot.stop_button', 'reserved'); });
  for (let index = 0; index < 4; index += 1) {
    await assert.rejects(
      circuit.send({ method: 'fireSlot', args: [] }),
      (error) => error.code === 'slot.stop_button',
    );
  }
  assert.equal(circuit.state, 'closed');
});

test('two consecutive timeouts trip the circuit open and later commands fail fast', async () => {
  const { circuit, calls, setBehavior } = harness();
  setBehavior(async () => { throw timeoutError(); });
  await assert.rejects(circuit.send({ method: 'stop', args: [] }), (error) => (
    error.code === 'adapter.timeout'
  ));
  assert.equal(circuit.state, 'closed');
  await assert.rejects(circuit.send({ method: 'stop', args: [] }), (error) => (
    error.code === 'adapter.timeout'
  ));
  assert.equal(circuit.state, 'open');
  const sendsBefore = calls.length;
  await assert.rejects(circuit.send({ method: 'arm', args: [] }), (error) => (
    error.code === 'adapter.unhealthy'
  ));
  assert.equal(calls.length, sendsBefore, 'open circuit must not forward commands');
});

test('a success between timeouts resets the consecutive counter', async () => {
  const { circuit, setBehavior } = harness();
  setBehavior(async () => { throw timeoutError(); });
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  setBehavior(async () => 'ok');
  await circuit.send({ method: 'getTransport', args: [] });
  assert.equal(circuit.consecutiveTimeouts, 0);
  setBehavior(async () => { throw timeoutError(); });
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  assert.equal(circuit.state, 'closed');
});

test('a successful probe closes an open circuit', async () => {
  const { circuit, setBehavior } = harness();
  setBehavior(async () => { throw timeoutError(); });
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  assert.equal(circuit.state, 'open');
  await assert.rejects(circuit.probeNow(), (error) => error.code === 'adapter.timeout');
  assert.equal(circuit.state, 'open');
  setBehavior(async () => 'ok');
  await circuit.probeNow();
  assert.equal(circuit.state, 'closed');
  assert.equal(await circuit.send({ method: 'getTransport', args: [] }), 'ok');
});

test('onOpen fires exactly once per trip with the tripping error', async () => {
  const opened = [];
  const { circuit, setBehavior } = harness();
  circuit.onOpen((error) => opened.push(error.code));
  setBehavior(async () => { throw timeoutError(); });
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  assert.deepEqual(opened, ['adapter.timeout']);
  setBehavior(async () => 'ok');
  await circuit.probeNow();
  setBehavior(async () => { throw timeoutError(); });
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  await assert.rejects(circuit.send({ method: 'stop', args: [] }));
  assert.deepEqual(opened, ['adapter.timeout', 'adapter.timeout']);
});
