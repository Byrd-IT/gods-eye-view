import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initLoiterCandidates, LAYER_ID } from './init.js';

function fetchReturning(body, status = 200) {
  return async () => ({ status, json: async () => body });
}

function fakeViewer() {
  return { id: 'fake-viewer' };
}

function fakeServices() {
  return { id: 'fake-services' };
}

test('no viewer, no services, or no createLayer function: returns null without calling fetch', async () => {
  let fetchCalled = false;
  const fetchImpl = async () => {
    fetchCalled = true;
    return { status: 200, json: async () => ({ points: [] }) };
  };
  assert.equal(
    await initLoiterCandidates({ viewer: null, services: fakeServices(), fetchImpl, createLayer: () => ({}) }),
    null,
  );
  assert.equal(
    await initLoiterCandidates({ viewer: fakeViewer(), services: null, fetchImpl, createLayer: () => ({}) }),
    null,
  );
  assert.equal(
    await initLoiterCandidates({ viewer: fakeViewer(), services: fakeServices(), fetchImpl, createLayer: undefined }),
    null,
  );
  assert.equal(fetchCalled, false);
});

test('unauthorized/no-data caller (fetch answers null-shaped): no layer is created', async () => {
  let createCalled = false;
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning({ error: 'not-found' }, 404),
    createLayer: () => {
      createCalled = true;
      return { enable: async () => {} };
    },
  });
  assert.equal(result, null);
  assert.equal(createCalled, false);
});

test('zero points (allowed but no candidates loaded yet): no layer is created', async () => {
  let createCalled = false;
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning({ points: [], caveats: [] }),
    createLayer: () => {
      createCalled = true;
      return { enable: async () => {} };
    },
  });
  assert.equal(result, null);
  assert.equal(createCalled, false);
});

test('an authorized caller with points creates the layer with the right id/options and enables it on the real viewer', async () => {
  let capturedOptions = null;
  let capturedServices = null;
  let enabledWith = null;
  const viewer = fakeViewer();
  const services = fakeServices();
  const result = await initLoiterCandidates({
    viewer,
    services,
    fetchImpl: fetchReturning({
      points: [{ id: 'a', lat: 30.1, lon: -87.5, label: 'Lady D' }],
      caveats: ['c1'],
    }),
    createLayer: (options, svc) => {
      capturedOptions = options;
      capturedServices = svc;
      return {
        enable: async (v) => {
          enabledWith = v;
        },
        destroy: () => {},
      };
    },
  });
  assert.equal(capturedOptions.id, LAYER_ID);
  assert.equal(typeof capturedOptions.loadFeatures, 'function');
  const features = await capturedOptions.loadFeatures();
  assert.equal(features.length, 1);
  assert.equal(features[0].properties.name, 'Lady D');
  assert.equal(capturedServices, services);
  assert.equal(enabledWith, viewer);
  assert.ok(result.layer);
});

test('a layer whose enable() throws is destroyed and initLoiterCandidates returns null', async () => {
  let destroyed = false;
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning({ points: [{ id: 'a', lat: 1, lon: 1 }], caveats: [] }),
    createLayer: () => ({
      enable: async () => {
        throw new Error('enable failed');
      },
      destroy: () => {
        destroyed = true;
      },
    }),
  });
  assert.equal(result, null);
  assert.equal(destroyed, true);
});

test('a createLayer() that returns something with no enable() function returns null', async () => {
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning({ points: [{ id: 'a', lat: 1, lon: 1 }], caveats: [] }),
    createLayer: () => null,
  });
  assert.equal(result, null);
});

test('destroy() calls layer.destroy(viewer)', async () => {
  let destroyedWith = null;
  const viewer = fakeViewer();
  const result = await initLoiterCandidates({
    viewer,
    services: fakeServices(),
    fetchImpl: fetchReturning({ points: [{ id: 'a', lat: 1, lon: 1 }], caveats: [] }),
    createLayer: () => ({
      enable: async () => {},
      destroy: (v) => {
        destroyedWith = v;
      },
    }),
  });
  result.destroy();
  assert.equal(destroyedWith, viewer);
});

test('destroy() never throws even if layer.destroy() itself throws', async () => {
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning({ points: [{ id: 'a', lat: 1, lon: 1 }], caveats: [] }),
    createLayer: () => ({
      enable: async () => {},
      destroy: () => {
        throw new Error('destroy failed');
      },
    }),
  });
  assert.doesNotThrow(() => result.destroy());
});
