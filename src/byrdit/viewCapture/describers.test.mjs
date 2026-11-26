import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPTURE_SOURCE,
  MAX_CAPTURE_ENTRIES,
  MAX_CAPTURE_TEXT,
  collectCaptureDescriptions,
  createDescriberRegistry,
  registerCaptureDescriber,
  sanitizeCaptureDescriptions,
} from './describers.js';

test('a describer answers one entry, an array, or nothing', () => {
  const registry = createDescriberRegistry();
  registry.register('one', () => ({ title: 'Ranch map', text: 'Nov 16 · 7 photos' }));
  registry.register('two', () => [
    { title: 'Selected photo', text: 'DJI_0123.JPG (overlay)' },
    { title: 'Selected cell', text: 'cell 12 · 4 photos see it' },
  ]);
  registry.register('three', () => null);
  registry.register('four', () => undefined);
  assert.deepEqual(registry.collect(), [
    { source: 'one', title: 'Ranch map', text: 'Nov 16 · 7 photos' },
    {
      source: 'two',
      title: 'Selected photo',
      text: 'DJI_0123.JPG (overlay)',
    },
    { source: 'two', title: 'Selected cell', text: 'cell 12 · 4 photos see it' },
  ]);
});

test('a throwing or slow describer is skipped and the others still answer', () => {
  const registry = createDescriberRegistry();
  registry.register('before', () => ({ title: 'Before', text: 'still here' }));
  registry.register('thrower', () => {
    throw new Error('boom');
  });
  registry.register('async', async () => ({ title: 'Later', text: 'not now' }));
  registry.register('thenable', () => ({ then: () => {} }));
  registry.register('after', () => ({ title: 'After', text: 'also here' }));
  assert.deepEqual(
    registry.collect().map((entry) => entry.source),
    ['before', 'after'],
  );
});

test('malformed entries are dropped, never an error', () => {
  const registry = createDescriberRegistry();
  registry.register('mixed', () => [
    null,
    42,
    'text',
    { title: 'No text' },
    { text: 'No title' },
    { title: 7, text: 'number title' },
    { title: 'Empty', text: '   ' },
    { title: '  Spaced\n\ttitle ', text: 'a\n b' },
  ]);
  assert.deepEqual(registry.collect(), [
    { source: 'mixed', title: 'Spaced title', text: 'a b' },
  ]);
});

test('a describer that answers something else entirely is dropped', () => {
  const registry = createDescriberRegistry();
  registry.register('odd', () => 'a string');
  registry.register('odd2', () => 12);
  assert.deepEqual(registry.collect(), []);
});

test('source and title cut at 60, text at 300, ellipsis included', () => {
  const registry = createDescriberRegistry();
  const long = 'x'.repeat(400);
  const unregister = registry.register(long, () => [
    { title: long, text: long },
  ]);
  const [entry] = registry.collect();
  assert.equal(entry.source.length, 60);
  assert.equal(entry.title.length, 60);
  assert.equal(entry.text.length, MAX_CAPTURE_TEXT);
  assert.ok(entry.source.endsWith('…'));
  assert.ok(entry.title.endsWith('…'));
  assert.ok(entry.text.endsWith('…'));
  unregister();
});

test('at most 20 entries travel, in registration order', () => {
  const registry = createDescriberRegistry();
  for (let i = 0; i < 30; i += 1)
    registry.register(`s${i}`, () => ({ title: `T${i}`, text: `X${i}` }));
  const shown = registry.collect();
  assert.equal(shown.length, MAX_CAPTURE_ENTRIES);
  assert.equal(shown[0].title, 'T0');
  assert.equal(shown[MAX_CAPTURE_ENTRIES - 1].title, 'T19');
});

test('a second registration under one source replaces the first, keeping its place', () => {
  const registry = createDescriberRegistry();
  registry.register('a', () => ({ title: 'A1', text: 'first' }));
  registry.register('b', () => ({ title: 'B', text: 'between' }));
  const stale = registry.register('a', () => ({ title: 'A2', text: 'second' }));
  assert.deepEqual(
    registry.collect().map((entry) => entry.title),
    ['A2', 'B'],
  );
  // The first registration's unregister (had it been kept) and this one both
  // go: unregistering is idempotent and only removes its own describer.
  stale();
  stale();
  assert.deepEqual(
    registry.collect().map((entry) => entry.title),
    ['B'],
  );
  // An unregister from before a re-registration leaves the newer one alone.
  const first = registry.register('c', () => ({ title: 'C1', text: 'one' }));
  registry.register('c', () => ({ title: 'C2', text: 'two' }));
  first();
  assert.deepEqual(
    registry.collect().map((entry) => entry.title),
    ['B', 'C2'],
  );
});

test('registering nothing usable is a no-op that still answers an unregister', () => {
  const registry = createDescriberRegistry();
  const offs = [
    registry.register('', () => ({ title: 'T', text: 'x' })),
    registry.register('   ', () => ({ title: 'T', text: 'x' })),
    registry.register('no-fn'),
    registry.register('not-a-fn', null),
  ];
  for (const off of offs) {
    assert.equal(typeof off, 'function');
    off();
  }
  assert.deepEqual(registry.collect(), []);
});

test('the page registry is separate from a factory registry', () => {
  const own = createDescriberRegistry();
  own.register('mine', () => ({ title: 'Mine', text: 'only here' }));
  assert.deepEqual(own.collect().length, 1);
  const before = collectCaptureDescriptions();
  assert.equal(
    before.some((entry) => entry.source === 'mine'),
    false,
    'a factory registry keeps to itself',
  );
  const unregister = registerCaptureDescriber('page-test', () => ({
    title: 'Page',
    text: 'from the page registry',
  }));
  const after = collectCaptureDescriptions();
  assert.equal(
    after.some((entry) => entry.source === 'page-test'),
    true,
  );
  unregister();
  assert.equal(
    collectCaptureDescriptions().some((entry) => entry.source === 'page-test'),
    false,
  );
});

test('sanitizeCaptureDescriptions enforces the same limits on any list', () => {
  assert.deepEqual(sanitizeCaptureDescriptions(null), []);
  assert.deepEqual(sanitizeCaptureDescriptions('x'), []);
  assert.deepEqual(sanitizeCaptureDescriptions([{ title: 'T' }]), []);
  const long = 'y'.repeat(500);
  const shown = sanitizeCaptureDescriptions([
    { source: ' s ', title: ' T ', text: long },
  ]);
  assert.deepEqual(shown, [
    { source: 's', title: 'T', text: `${'y'.repeat(299)}…` },
  ]);
});

test('the source names this build registers under', () => {
  assert.equal(CAPTURE_SOURCE.ranchMaps, 'ranch-maps');
  assert.equal(CAPTURE_SOURCE.photoCoverage, 'photo-coverage');
});
