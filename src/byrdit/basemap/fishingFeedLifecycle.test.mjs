import test from 'node:test';
import assert from 'node:assert/strict';
import { openBasemap } from './index.js';

// The basemap attach is the phase that owns the fishing-candidates mount. Its
// promise can settle long after a detach, or after the page has remounted, so
// these tests drive that exact ordering through the real attach/detach pair.

const SERVED = {
  schema: 1,
  terrain: { available: true },
  imagery: { available: true },
  buildings: { available: false },
  switch: {},
};

const json = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  body: { cancel: async () => {} },
});

function controller() {
  return {
    getActiveId: () => 'byrdit-open',
    setStack: async () => ({}),
    getStacks: () => [],
    isStackAvailable: () => true,
    getStack: () => ({}),
    getState: () => ({}),
    subscribe: () => () => {},
    _emitChange() {},
  };
}

/** One page: the hub lives on the window both phases share. */
async function openPage(attachFishingCandidates) {
  const hook = {};
  const result = await openBasemap({
    Cesium: { UrlTemplateImageryProvider: class {} },
    viewer: {
      scene: { primitives: { add() {}, remove() {} } },
      container: { ownerDocument: { defaultView: hook } },
    },
    doc: { querySelector: () => ({ getAttribute: () => '1' }) },
    fetchImpl: async (url) => {
      if (url === '/basemap/config.json') return json(SERVED);
      return json({ state: 'ok', warnings: [] });
    },
    createHealthMonitor: () => ({ start() {}, stop() {}, onChange: null }),
    attachFishingCandidates,
  });
  return { hook, result };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A mount that counts EVERY destroy call. The layer itself is not idempotent on
 * purpose: exactly-once teardown is the claim's job (tearDownMount), so a second
 * call must show up as a second count instead of being swallowed here.
 */
const mountHandle = () => {
  const handle = { mountedAt: 1, destroyed: 0 };
  handle.destroy = () => {
    handle.destroyed += 1;
  };
  return handle;
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a fishing mount that settles after detach is let go, not published', async () => {
  const held = deferred();
  const { hook, result } = await openPage(() => held.promise);
  const detach = result.attach(controller());
  const hub = hook.__gevPrivateFeeds;
  assert.equal(
    hub.status('fishing-candidates'),
    null,
    'no row before the mount',
  );
  detach();
  const late = mountHandle();
  held.resolve(late);
  await tick();
  const status = hub.status('fishing-candidates');
  assert.equal(
    status?.available ?? false,
    false,
    'the row never appeared after detach',
  );
  assert.equal(
    late.destroyed,
    1,
    'the late layer was destroyed instead, exactly once',
  );
  // A second settle of the same teardown paths must not reach the layer again.
  await tick();
  assert.equal(
    late.destroyed,
    1,
    'the early release tore the late layer down exactly once',
  );
  result.destroy();
});

test('a release after the mount published destroys the layer exactly once', async () => {
  const held = deferred();
  const { hook, result } = await openPage(() => held.promise);
  const detach = result.attach(controller());
  const hub = hook.__gevPrivateFeeds;
  const layer = mountHandle();
  held.resolve(layer);
  await tick();
  assert.equal(
    hub.status('fishing-candidates').available,
    true,
    'the mount published its row',
  );

  // Late release: the claim published this handle, so release() and this
  // attach's own settle cleanup both point at the same layer.
  detach();
  assert.equal(
    hub.status('fishing-candidates').available,
    false,
    'the row cleared with the layer',
  );
  assert.equal(layer.destroyed, 1, 'the late release tore the layer down');
  await tick();
  assert.equal(
    layer.destroyed,
    1,
    'the late release tore the layer down exactly once',
  );
  result.destroy();
});

test('an older detach never clears the handle a remount published', async () => {
  const first = deferred();
  const newer = mountHandle();
  const mounts = [first.promise, Promise.resolve(newer)];
  const { hook, result } = await openPage(() => mounts.shift());
  const detachFirst = result.attach(controller());
  const hub = hook.__gevPrivateFeeds;
  const detachSecond = result.attach(controller());
  await tick();
  assert.equal(hub.status('fishing-candidates').available, true);

  // The first attach's teardown lands after the remount already settled.
  detachFirst();
  assert.equal(
    hub.status('fishing-candidates').available,
    true,
    'the new row stays',
  );
  assert.equal(
    newer.destroyed,
    0,
    'the older cleanup left the new handle alone',
  );

  detachSecond();
  assert.equal(hub.status('fishing-candidates').available, false);
  assert.equal(newer.destroyed, 1);
  result.destroy();
});

test('an older detach while the remount is still pending reads as pending', async () => {
  const firstMount = deferred();
  const secondMount = deferred();
  const mounts = [firstMount.promise, secondMount.promise];
  const { hook, result } = await openPage(() => mounts.shift());
  const detachFirst = result.attach(controller());
  const hub = hook.__gevPrivateFeeds;
  const firstHandle = mountHandle();
  firstMount.resolve(firstHandle);
  await tick();
  assert.equal(hub.status('fishing-candidates').available, true);

  // The remount claims the row before its own mount has answered.
  const detachSecond = result.attach(controller());
  detachFirst();
  const pending = hub.status('fishing-candidates');
  assert.equal(
    pending.available,
    false,
    'the row does not advertise the layer the first attach destroyed',
  );
  assert.equal(pending.pending, true, 'the row reads as pending');
  assert.equal(firstHandle.destroyed, 1);

  // The remount settles the handle it claimed: the row comes back on it.
  const secondHandle = mountHandle();
  secondMount.resolve(secondHandle);
  await tick();
  assert.equal(hub.status('fishing-candidates').available, true);
  assert.equal(
    secondHandle.destroyed,
    0,
    'the pending claim kept its own handle',
  );

  detachSecond();
  assert.equal(hub.status('fishing-candidates').available, false);
  assert.equal(secondHandle.destroyed, 1);
  result.destroy();
});

test('a refused fishing mount never produces a row', async () => {
  // noLayer(): a login the server turned away.
  const { hook, result } = await openPage(async () => ({ destroy() {} }));
  const detach = result.attach(controller());
  await tick();
  const hub = hook.__gevPrivateFeeds;
  assert.equal(hub.status('fishing-candidates')?.available ?? false, false);
  detach();
  result.destroy();
});
