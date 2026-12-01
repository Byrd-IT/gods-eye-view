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

/** A layer whose enable() the test settles by hand. */
function heldLayer() {
  const state = { enabled: 0, disabled: 0, destroyed: 0, settle: null };
  let resolveEnable;
  const pending = new Promise((resolve) => {
    resolveEnable = resolve;
  });
  return {
    state,
    resolveEnable,
    layer: {
      enable: () => {
        state.enabled += 1;
        return state.settle === 'reject'
          ? Promise.reject(new Error('enable failed'))
          : state.settle === 'hold'
            ? pending
            : Promise.resolve();
      },
      disable: () => {
        state.disabled += 1;
      },
      destroy: () => {
        state.destroyed += 1;
      },
    },
  };
}

const POINT_BODY = { points: [{ id: 'a', lat: 1, lon: 1 }], caveats: [] };

test('no viewer, no services, or no createLayer function: returns null without calling fetch', async () => {
  let fetchCalled = false;
  const fetchImpl = async () => {
    fetchCalled = true;
    return { status: 200, json: async () => ({ points: [] }) };
  };
  assert.equal(
    await initLoiterCandidates({
      viewer: null,
      services: fakeServices(),
      fetchImpl,
      createLayer: () => ({}),
    }),
    null,
  );
  assert.equal(
    await initLoiterCandidates({
      viewer: fakeViewer(),
      services: null,
      fetchImpl,
      createLayer: () => ({}),
    }),
    null,
  );
  assert.equal(
    await initLoiterCandidates({
      viewer: fakeViewer(),
      services: fakeServices(),
      fetchImpl,
      createLayer: undefined,
    }),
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
    fetchImpl: fetchReturning({
      points: [{ id: 'a', lat: 1, lon: 1 }],
      caveats: [],
    }),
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
    fetchImpl: fetchReturning({
      points: [{ id: 'a', lat: 1, lon: 1 }],
      caveats: [],
    }),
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
    fetchImpl: fetchReturning({
      points: [{ id: 'a', lat: 1, lon: 1 }],
      caveats: [],
    }),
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
    fetchImpl: fetchReturning({
      points: [{ id: 'a', lat: 1, lon: 1 }],
      caveats: [],
    }),
    createLayer: () => ({
      enable: async () => {},
      destroy: () => {
        throw new Error('destroy failed');
      },
    }),
  });
  assert.doesNotThrow(() => result.destroy());
});

test('setShow answers the real outcome of the layer’s async enable and sync disable', async () => {
  const fake = heldLayer();
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => fake.layer,
  });
  fake.state.settle = 'resolve';
  assert.equal(await result.setShow(false), true);
  assert.equal(fake.state.disabled, 1);
  assert.equal(await result.setShow(true), true);
  assert.equal(
    fake.state.enabled,
    2,
    'the mount is re-enabled, never re-created',
  );
});

test('setShow answers false when a hide cannot run, and when enable rejects', async () => {
  const fake = heldLayer();
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => fake.layer,
  });
  fake.state.settle = 'reject';
  assert.equal(
    await result.setShow(true),
    false,
    'a rejected enable is not a success',
  );
  fake.state.settle = 'resolve';
  const refusing = {
    enable: async () => {},
    disable: () => {
      throw new Error('disable failed');
    },
    destroy: () => {},
  };
  const other = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => refusing,
  });
  assert.equal(
    await other.setShow(false),
    false,
    'a throwing disable is not a success',
  );
});

test('setShow answers false after destroy(), never a pretend success', async () => {
  const fake = heldLayer();
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => fake.layer,
  });
  result.destroy();
  assert.equal(await result.setShow(true), false);
  assert.equal(await result.setShow(false), false);
  assert.equal(fake.state.enabled, 1, 'a destroyed mount enables nothing');
});

test('a destroy landing while enable() is in flight is not resurrected', async () => {
  const fake = heldLayer();
  fake.state.settle = 'hold';
  const viewer = fakeViewer();
  const fake2 = fake;
  const result = await initLoiterCandidates({
    viewer,
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => {
      const layer = fake2.layer;
      return {
        ...layer,
        // The first enable (the mount's own) resolves immediately; the
        // toggle's enable is the one held.
        enable: (v) =>
          fake2.state.enabled++ === 0 ? Promise.resolve() : layer.enable(v),
      };
    },
  });
  const showing = result.setShow(true);
  result.destroy();
  fake.resolveEnable();
  assert.equal(await showing, false, 'the late settle must not report shown');
  assert.equal(
    fake.state.disabled,
    1,
    'it puts the layer back down after the teardown',
  );
  assert.equal(fake.state.destroyed, 1);
});

test('a hide that lands while enable() is in flight wins over the late enable', async () => {
  const fake = heldLayer();
  fake.state.settle = 'hold';
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => {
      const layer = fake.layer;
      return {
        ...layer,
        enable: (v) =>
          fake.state.enabled++ === 0 ? Promise.resolve() : layer.enable(v),
      };
    },
  });
  const showing = result.setShow(true);
  assert.equal(await result.setShow(false), true);
  fake.resolveEnable();
  assert.equal(
    await showing,
    false,
    'a superseded show never claims the map is showing',
  );
  assert.ok(fake.state.disabled >= 1);
});
