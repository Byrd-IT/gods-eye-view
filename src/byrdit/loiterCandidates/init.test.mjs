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

/**
 * A layer whose enable() the test settles by hand. `visible` tracks what the
 * map would actually show, so a test can assert the real outcome rather than
 * only the number of calls: enable() draws on settle, disable() puts it down.
 */
function heldLayer() {
  const state = {
    enabled: 0,
    disabled: 0,
    destroyed: 0,
    visible: false,
    settle: null,
  };
  const pending = [];
  return {
    state,
    /** Settle the oldest held enable, drawing the layer like a real enable. */
    resolveEnable() {
      const next = pending.shift();
      if (!next) throw new Error('no held enable to settle');
      next.resolve();
      return next.done;
    },
    layer: {
      enable: () => {
        state.enabled += 1;
        if (state.settle === 'reject') {
          return Promise.reject(new Error('enable failed'));
        }
        if (state.settle === 'hold') {
          let resolve;
          const gate = new Promise((settle) => {
            resolve = settle;
          });
          const done = gate.then(() => {
            state.visible = true;
          });
          pending.push({ resolve, done });
          return done;
        }
        state.visible = true;
        return Promise.resolve();
      },
      disable: () => {
        state.disabled += 1;
        state.visible = false;
      },
      destroy: () => {
        state.destroyed += 1;
        state.visible = false;
      },
    },
  };
}

/** The mount's own enable() already ran; only the toggles are held. */
function mountEnabledLayer(fake) {
  const { enable } = fake.layer;
  return {
    ...fake.layer,
    enable: (viewer) => {
      if (fake.state.enabled === 0) {
        fake.state.enabled += 1;
        fake.state.visible = true;
        return Promise.resolve();
      }
      return enable(viewer);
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
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => mountEnabledLayer(fake),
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
  assert.equal(fake.state.visible, false, 'the map is not left drawn');
  assert.equal(fake.state.destroyed, 1);
});

test('a hide that lands while enable() is in flight wins over the late enable', async () => {
  const fake = heldLayer();
  fake.state.settle = 'hold';
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => mountEnabledLayer(fake),
  });
  const showing = result.setShow(true);
  assert.equal(await result.setShow(false), true);
  assert.equal(fake.state.visible, false, 'the hide takes the layer down');
  fake.resolveEnable();
  assert.equal(
    await showing,
    false,
    'a superseded show never claims the map is showing',
  );
  assert.equal(
    fake.state.visible,
    false,
    'the late enable is put back down, not left drawn behind a hide',
  );
  assert.equal(
    fake.state.disabled,
    2,
    'the hide, then the superseded enable, each put the layer down',
  );
});

test('show, hide, show: a newer show is not undone by an older enable', async () => {
  const fake = heldLayer();
  fake.state.settle = 'hold';
  const result = await initLoiterCandidates({
    viewer: fakeViewer(),
    services: fakeServices(),
    fetchImpl: fetchReturning(POINT_BODY),
    createLayer: () => mountEnabledLayer(fake),
  });
  const firstShow = result.setShow(true);
  assert.equal(await result.setShow(false), true);
  const secondShow = result.setShow(true);
  assert.equal(fake.state.enabled, 3, 'mount, first show, second show');
  // The first show settles after the hide and the newer show: its intent is
  // no longer the owner's, and the newest ask is "show", so it must NOT
  // disable the map the newer show is bringing up.
  fake.resolveEnable();
  assert.equal(await firstShow, false);
  assert.equal(
    fake.state.disabled,
    1,
    'only the hide ran; the newer show survives the stale enable',
  );
  fake.resolveEnable();
  assert.equal(await secondShow, true, 'the newest show owns the map');
  assert.equal(fake.state.visible, true, 'the map is left drawn');
});
