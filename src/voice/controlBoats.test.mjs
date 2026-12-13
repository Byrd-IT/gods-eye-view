import test from 'node:test';
import assert from 'node:assert/strict';
import { createGevActionRunner } from './gevActions.js';
import { GEV_REALTIME_TOOLS } from '../../server/providers/openai/tools.js';
import { realtimeInstructions } from '../../server/providers/openai/instructions.js';

globalThis.window = globalThis.window || {
  clearTimeout,
  setTimeout,
  requestIdleCallback: null,
};

const VIEWER = {
  clock: { onTick: { addEventListener: () => () => {} } },
  scene: { canvas: { addEventListener() {}, removeEventListener() {} } },
  get canvas() {
    return this.scene.canvas;
  },
  camera: { moveEnd: { addEventListener() {} } },
};

// What a failing adapter might carry: a header, a credential pair in a URL.
const SECRET = 'Bearer SYNTH-abc123SECRETXYZ https://user:pw@es.example';

function harness(boats) {
  const runner = createGevActionRunner({
    viewer: VIEWER,
    styleManager: {},
    dataManager: { layers: new Map(), getAll: () => [] },
    boats,
  });
  return runner;
}

test('the boat history tool is published right before the appended run_workflow tool', () => {
  const names = GEV_REALTIME_TOOLS.map((tool) => tool.name);
  // Upstream's run_workflow is appended after the fork's tools.
  assert.equal(names.at(-1), 'run_workflow');
  assert.equal(names.at(-2), 'control_boats');
  assert.match(realtimeInstructions(), /control_boats/);
});

test('control_boats routes every action to the boat adapter and wraps the action', async () => {
  const calls = [];
  const adapter = {};
  for (const action of ['find', 'list', 'add', 'tick', 'spots', 'fly', 'open'])
    adapter[action] = (args) => {
      calls.push({ action, args });
      return { ok: true, handled: action };
    };
  const runner = harness(() => adapter);
  for (const action of [
    'find',
    'list',
    'add',
    'tick',
    'spots',
    'fly',
    'open',
  ]) {
    const result = await runner('control_boats', { action, query: 'Annie' });
    assert.equal(result.ok, true, action);
    assert.equal(result.action, 'control_boats', action);
    assert.equal(result.handled, action);
  }
  assert.deepEqual(
    calls.map((call) => call.action),
    ['find', 'list', 'add', 'tick', 'spots', 'fly', 'open'],
  );
  assert.deepEqual(calls[0].args, { action: 'find', query: 'Annie' });
});

test('control_boats accepts the adapter itself, not only a function', async () => {
  const runner = harness({ list: () => ({ ok: true, boats: [] }) });
  const result = await runner('control_boats', { action: 'list' });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'control_boats');
  assert.deepEqual(result.boats, []);
});

test('control_boats reports boat history as unavailable without an adapter', async () => {
  for (const boats of [null, undefined, () => null]) {
    const result = await harness(boats)('control_boats', { action: 'list' });
    assert.equal(result.ok, false);
    assert.equal(result.unavailable, true);
    assert.match(result.error, /boat history is not available/i);
    assert.equal(result.action, 'control_boats');
  }
});

test('control_boats refuses an action the adapter does not have', async () => {
  const runner = harness(() => ({ status: () => ({ ok: true }) }));
  const unknown = await runner('control_boats', { action: 'teleport' });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown boat action/i);
  const missing = await runner('control_boats', {});
  assert.equal(missing.ok, false);
  assert.match(missing.error, /unknown boat action/i);
});

test('control_boats contains adapter exceptions without leaking the reason', async () => {
  const providers = [
    () => {
      throw new Error(SECRET);
    },
    () => ({
      find: () => {
        throw new Error(SECRET);
      },
    }),
  ];
  for (const provider of providers) {
    const result = await harness(provider)('control_boats', { action: 'find' });
    assert.equal(result.ok, false);
    assert.equal(result.action, 'control_boats');
    const reply = JSON.stringify(result);
    assert.equal(reply.includes('SYNTH'), false);
    assert.equal(reply.includes('abc123'), false);
    assert.equal(reply.includes('user:pw'), false);
  }
});

test('control_boats reports an adapter that answers with no object', async () => {
  for (const value of [undefined, null, 'ok', 7]) {
    const runner = harness(() => ({ spots: () => value }));
    const result = await runner('control_boats', { action: 'spots' });
    assert.equal(result.ok, false);
    assert.match(result.error, /did not answer/i);
    assert.equal(result.action, 'control_boats');
  }
});

test('control_boats passes a refusal back as a refusal', async () => {
  const runner = harness(() => ({
    add: () => ({
      ok: false,
      code: 'NOT_FOUND',
      error: 'No boat in the directory matches that name.',
      candidates: [{ name: 'Annie Girl II', mmsi: '123456789' }],
    }),
  }));
  const result = await runner('control_boats', {
    action: 'add',
    query: 'Annie',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NOT_FOUND');
  assert.equal(result.action, 'control_boats');
  assert.deepEqual(result.candidates, [
    { name: 'Annie Girl II', mmsi: '123456789' },
  ]);
});
