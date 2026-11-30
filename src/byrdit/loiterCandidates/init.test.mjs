import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initLoiterCandidates } from './init.js';

class FakeFile {
  constructor(parts, name, options) {
    this.parts = parts;
    this.name = name;
    this.options = options;
  }
}

function fetchReturning(body, status = 200) {
  return async () => ({ status, json: async () => body });
}

test('unauthorized/no-data caller (fetch answers null-shaped): nothing is drawn', async () => {
  let drawCalled = false;
  const result = await initLoiterCandidates({
    draw: () => {
      drawCalled = true;
      return { id: 'x' };
    },
    fetchImpl: fetchReturning({ error: 'not-found' }, 404),
    FileCtor: FakeFile,
  });
  assert.equal(result, null);
  assert.equal(drawCalled, false);
});

test('an authorized caller with points draws exactly one file and returns its id', async () => {
  let drawnFile = null;
  const result = await initLoiterCandidates({
    draw: (file) => {
      drawnFile = file;
      return { id: 'layer-42', ok: true };
    },
    fetchImpl: fetchReturning({
      points: [{ id: 'a', lat: 30.1, lon: -87.5, label: 'Lady D' }],
      caveats: ['c1'],
    }),
    FileCtor: FakeFile,
  });
  assert.ok(drawnFile instanceof FakeFile);
  assert.equal(drawnFile.name, 'AIS loiter candidates (private).geojson');
  const geo = JSON.parse(drawnFile.parts[0]);
  assert.equal(geo.features.length, 1);
  assert.equal(result.drawnId, 'layer-42');
});

test('zero points (allowed but no candidates loaded yet) draws nothing', async () => {
  let drawCalled = false;
  const result = await initLoiterCandidates({
    draw: () => {
      drawCalled = true;
      return { id: 'x' };
    },
    fetchImpl: fetchReturning({ points: [], caveats: [] }),
    FileCtor: FakeFile,
  });
  assert.equal(result, null);
  assert.equal(drawCalled, false);
});

test('a failed draw() returns null rather than throwing', async () => {
  const result = await initLoiterCandidates({
    draw: () => {
      throw new Error('import failed');
    },
    fetchImpl: fetchReturning({ points: [{ id: 'a', lat: 1, lon: 1 }], caveats: [] }),
    FileCtor: FakeFile,
  });
  assert.equal(result, null);
});

test('destroy() calls removeLayer with the drawn id', async () => {
  let removedId = null;
  const result = await initLoiterCandidates({
    draw: () => ({ id: 'layer-7', ok: true }),
    removeLayer: (id) => {
      removedId = id;
    },
    fetchImpl: fetchReturning({ points: [{ id: 'a', lat: 1, lon: 1 }], caveats: [] }),
    FileCtor: FakeFile,
  });
  result.destroy();
  assert.equal(removedId, 'layer-7');
});

test('no draw function or no File constructor: returns null without calling fetch', async () => {
  let fetchCalled = false;
  const result = await initLoiterCandidates({
    draw: null,
    fetchImpl: async () => {
      fetchCalled = true;
      return { status: 200, json: async () => ({ points: [] }) };
    },
    FileCtor: FakeFile,
  });
  assert.equal(result, null);
  assert.equal(fetchCalled, false);
});
