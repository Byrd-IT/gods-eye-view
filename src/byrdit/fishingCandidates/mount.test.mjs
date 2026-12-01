import test from 'node:test';
import assert from 'node:assert/strict';
import { attachFishingCandidatesLayer, ME_URL, POINTS_URL } from './mount.js';
import {
  ICON_SET,
  MARKER_ACCENT,
  MARKER_SIZE_PX,
  SOURCE_NAME,
} from './layer.js';
import { bindFakeDraw } from '../../testSupport/fakeDrawPort.mjs';

const POINTS = [
  {
    id: 'a1',
    lat: 10.5,
    lon: -20.3,
    boats: [
      { name: 'Test Boat Alpha', mmsi: '111111111', days_seen: 12 },
      { name: 'Test Boat Beta', mmsi: '222222222', days_seen: 28 },
    ],
    distance_to_nearest_feature_ft: 10018,
    nearest_feature: 'reef/platform',
    confidence_note: 'candidate only',
  },
];

const ok = (body) => ({ ok: true, json: async () => body });

/** An in-memory stand-in for the server's two routes, recording each call. */
function fakeFetch({
  me = { available: true },
  data = { enabled: true, points: POINTS },
  fail = null,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options]);
    if (fail === 'me' && url === ME_URL) throw new Error('network down');
    if (fail === 'data' && url === POINTS_URL) throw new Error('network down');
    if (url === ME_URL)
      return me === 'error' ? { ok: false, status: 500 } : ok(me);
    if (url === POINTS_URL)
      return data === 'error' ? { ok: false, status: 403 } : ok(data);
    throw new Error(`unexpected url ${url}`);
  };
  return { calls, fetchImpl };
}

/** Both routes answered only when the test says so, per route, in order. */
function heldFetch() {
  const pending = { [ME_URL]: [], [POINTS_URL]: [] };
  return {
    pending,
    fetchImpl: (url) =>
      new Promise((resolve) => {
        pending[url].push(resolve);
      }),
  };
}

/** The overlay host, recording the source ids and entries it is handed. */
function fakeServices() {
  const calls = [];
  return {
    calls,
    overlayHost: {
      setEntries(source, entries) {
        calls.push(['setEntries', source, entries]);
      },
      clearSource(source) {
        calls.push(['clearSource', source]);
      },
      setVisible(source, visible) {
        calls.push(['setVisible', source, visible]);
      },
    },
  };
}

const now = () => 1700000000000;
/** Let every microtask of an answered fetch run (the mount's next step). */
const settle = () => new Promise((done) => setImmediate(done));

/** Wait for a mount to ask its next route, then answer the newest ask. */
async function answer(pending, url, body) {
  for (let tries = 0; tries < 50; tries += 1) {
    const waiters = pending[url];
    if (waiters.length) {
      waiters[waiters.length - 1](ok(body));
      return;
    }
    await settle();
  }
  throw new Error(`the mount never asked for ${url}`);
}

test('available:false -> a no-op handle, one fetch, nothing drawn', async () => {
  const { calls, fetchImpl } = fakeFetch({ me: { available: false } });
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  assert.deepEqual(
    calls.map(([url]) => url),
    [ME_URL],
  );
  assert.equal(draw.sets.size, 0);
  assert.deepEqual(services.calls, []);
  assert.equal(typeof layer.destroy, 'function');
  assert.doesNotThrow(() => layer.destroy());
  assert.equal(typeof fetchImpl, 'function');
});

test('available:false on a non-200 /me -> a no-op handle, nothing drawn', async () => {
  const { fetchImpl } = fakeFetch({ me: 'error' });
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  assert.equal(draw.sets.size, 0);
  assert.deepEqual(services.calls, []);
  assert.equal(typeof layer.destroy, 'function');
});

test('available:true but enabled:false -> a no-op handle, nothing drawn', async () => {
  const { calls, fetchImpl } = fakeFetch({
    data: { enabled: false, points: POINTS },
  });
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  assert.deepEqual(
    calls.map(([url]) => url),
    [ME_URL, POINTS_URL],
  );
  assert.equal(draw.sets.size, 0);
  assert.deepEqual(services.calls, []);
  assert.equal(typeof layer.destroy, 'function');
});

test('available:true, enabled:true, no points -> a no-op handle, nothing drawn', async () => {
  const { fetchImpl } = fakeFetch({ data: { enabled: true, points: [] } });
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  assert.equal(draw.sets.size, 0);
  assert.deepEqual(services.calls, []);
  assert.equal(typeof layer.destroy, 'function');
});

test('available + enabled + points -> pins and cards, and destroy undoes both', async () => {
  const { fetchImpl } = fakeFetch();
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });

  assert.equal(draw.sets.size, 1);
  const set = draw.sets.get(ICON_SET);
  assert.deepEqual(set.spec, { id: ICON_SET, show: true });
  assert.equal(set.items.size, 1);
  const icon = set.items.get('fc:a1');
  assert.ok(icon, 'the pin is drawn under its card id');
  assert.ok(Number.isFinite(icon.pos.x), 'position converted to ECEF');
  assert.ok(Number.isFinite(icon.pos.y));
  assert.ok(Number.isFinite(icon.pos.z));
  assert.deepEqual(icon.size, [MARKER_SIZE_PX, MARKER_SIZE_PX]);
  assert.equal(typeof icon.image.svg, 'string');
  assert.equal(icon.label, 'Test Boat Alpha, Test Boat Beta');
  assert.equal(icon.meta.source, SOURCE_NAME);

  const published = services.calls.filter(([kind]) => kind === 'setEntries');
  assert.equal(published.length, 1);
  const [source, entries] = [published[0][1], published[0][2]];
  assert.equal(source, SOURCE_NAME);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.id, 'fc:a1');
  assert.equal(entry.source, SOURCE_NAME);
  assert.equal(entry.title, 'Test Boat Alpha, Test Boat Beta');
  assert.equal(entry.details.length, 2);
  assert.ok(entry.details[0].includes('Test Boat Alpha'));
  assert.ok(entry.details[0].includes('28d'));
  assert.ok(entry.details[1].includes('10,018 ft'));
  assert.ok(entry.details[1].includes('AIS'));
  assert.equal(entry.accent, MARKER_ACCENT);
  assert.ok(Number.isFinite(entry.position.x));

  assert.equal(set.disposed, false);
  layer.destroy();
  assert.equal(set.disposed, true);
  assert.deepEqual(services.calls.at(-1), ['clearSource', SOURCE_NAME]);
  layer.destroy();
  assert.equal(
    draw.sets.get(ICON_SET).disposed,
    true,
    'destroy twice disposes once',
  );
});

test('a rejected fetch never escapes: it resolves to a no-op handle', async () => {
  const { fetchImpl } = fakeFetch({ fail: 'me' });
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();
  let layer;
  await assert.doesNotReject(async () => {
    layer = await attachFishingCandidatesLayer({
      viewer,
      fetchImpl,
      services,
      now,
    });
  });
  assert.equal(typeof layer.destroy, 'function');
  assert.equal(draw.sets.size, 0);
  assert.deepEqual(services.calls, []);
});

test('a rejected data fetch and a scene with no draw port are no-ops too', async () => {
  const failing = fakeFetch({ fail: 'data' });
  const bare = {};
  const { draw } = bindFakeDraw(bare);
  const services = fakeServices();
  const one = await attachFishingCandidatesLayer({
    viewer: bare,
    fetchImpl: failing.fetchImpl,
    services,
    now,
  });
  assert.equal(typeof one.destroy, 'function');
  assert.equal(draw.sets.size, 0);
  assert.deepEqual(services.calls, []);

  const good = fakeFetch();
  // A viewer no renderer is bound to: the real `drawOf` throws, as it does in
  // production for code that holds a scene with no draw port.
  const noDraw = await attachFishingCandidatesLayer({
    viewer: {},
    fetchImpl: good.fetchImpl,
    services,
    now,
  });
  assert.equal(typeof noDraw.destroy, 'function');
  assert.deepEqual(services.calls, []);
});

test('the data route answering 403 is a no-op, not an error', async () => {
  const { fetchImpl } = fakeFetch({ data: 'error' });
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  assert.equal(typeof layer.destroy, 'function');
  assert.equal(draw.sets.size, 0);
  assert.deepEqual(services.calls, []);
});

test('setShow hides and shows the SAME mount through the renderer’s own switch', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  assert.equal(Number.isFinite(layer.mountedAt), true);
  const set = draw.sets.get(ICON_SET);
  const fetches = calls.length;

  assert.equal(layer.setShow(false), true);
  assert.equal(layer.isShown(), false);
  // The real DrawSet answers `show`; there is no per-row `setShown` to call,
  // and a toggle that only pretends would leave this true.
  assert.equal(set.show, false, 'the set itself is switched off');
  assert.equal(set.disposed, false, 'hiding never disposes the set');
  assert.equal(set.items.size, 1, 'the data is still loaded');
  assert.deepEqual(services.calls.at(-1), ['setVisible', SOURCE_NAME, false]);

  assert.equal(layer.setShow(true), true);
  assert.equal(layer.isShown(), true);
  assert.equal(set.show, true);
  assert.deepEqual(services.calls.at(-1), ['setVisible', SOURCE_NAME, true]);
  assert.equal(calls.length, fetches, 'no refetch on hide or show');
  assert.equal(set.disposed, false);

  layer.destroy();
  assert.equal(set.disposed, true);
  assert.equal(layer.setShow(true), false, 'a destroyed mount stays down');
});

test('setShow answers false when the renderer refuses the switch', async () => {
  const { fetchImpl } = fakeFetch();
  const viewer = {};
  const services = fakeServices();
  // A renderer whose set lost its scene: the switch throws instead of hiding.
  const draw = {
    icons: () => ({
      set() {},
      dispose() {},
      get show() {
        return true;
      },
      set show(_value) {
        throw new Error('this scene has been destroyed');
      },
    }),
  };
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    drawOf: () => draw,
    now,
  });
  assert.equal(layer.setShow(false), false, 'no pretend success');
  assert.equal(
    layer.isShown(),
    true,
    'the row must revert: the marks are still drawn',
  );
});

test('a mount still in flight when a newer one draws never resurrects', async () => {
  const held = heldFetch();
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();

  const slow = attachFishingCandidatesLayer({
    viewer,
    fetchImpl: held.fetchImpl,
    services,
    now,
  });
  const fast = attachFishingCandidatesLayer({
    viewer,
    fetchImpl: held.fetchImpl,
    services,
    now,
  });

  // The newer mount answers both routes first and draws.
  held.pending[ME_URL][1](ok({ available: true }));
  await answer(held.pending, POINTS_URL, { enabled: true, points: POINTS });
  const newer = await fast;
  assert.equal(draw.sets.size, 1);
  const newerSet = draw.sets.get(ICON_SET);
  assert.equal(newerSet.disposed, false);
  const callsAfterNewer = services.calls.length;
  assert.equal(typeof newer.setShow, 'function');

  // The older mount's fetches settle late: it must draw nothing at all.
  held.pending[ME_URL][0](ok({ available: true }));
  await answer(held.pending, POINTS_URL, { enabled: true, points: POINTS });
  const older = await slow;

  assert.equal(
    draw.sets.size,
    1,
    'no second set, and no "a set is live" throw',
  );
  assert.equal(
    draw.sets.get(ICON_SET),
    newerSet,
    'the newer mount still owns the id',
  );
  assert.equal(newerSet.disposed, false);
  assert.equal(
    services.calls.length,
    callsAfterNewer,
    'the late mount wrote no cards',
  );
  assert.equal(typeof older.destroy, 'function');
  assert.doesNotThrow(() => older.destroy());
  assert.equal(
    draw.sets.get(ICON_SET),
    newerSet,
    'letting the refusal go clears nothing',
  );
});

test('a teardown while an older mount is still in flight leaves nothing drawn', async () => {
  const held = heldFetch();
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();

  const slow = attachFishingCandidatesLayer({
    viewer,
    fetchImpl: held.fetchImpl,
    services,
    now,
  });
  const fast = attachFishingCandidatesLayer({
    viewer,
    fetchImpl: held.fetchImpl,
    services,
    now,
  });
  held.pending[ME_URL][1](ok({ available: true }));
  await answer(held.pending, POINTS_URL, { enabled: true, points: POINTS });
  const newer = await fast;
  const newerSet = draw.sets.get(ICON_SET);

  newer.destroy();
  assert.equal(newerSet.disposed, true);

  held.pending[ME_URL][0](ok({ available: true }));
  await answer(held.pending, POINTS_URL, { enabled: true, points: POINTS });
  const older = await slow;
  assert.equal(draw.sets.size, 1, 'the torn-down scene stays empty');
  assert.equal(typeof older.destroy, 'function');
  assert.equal(older.setShow?.(true), undefined);
});

test('a mount let go LATE after a replacement does not clear the newer one', async () => {
  const { fetchImpl } = fakeFetch();
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();

  // 1. The first mount draws, and its owner holds the handle.
  const first = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  const firstSet = draw.sets.get(ICON_SET);
  assert.equal(firstSet.disposed, false);

  // 2. A replacement mounts and draws BEFORE the first is let go: the live
  //    id would make the renderer refuse it, so it must supersede the first.
  const second = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  assert.equal(firstSet.disposed, true, 'the superseded set is let go');
  assert.equal(draw.sets.size, 1, 'one live record, keyed by the shared id');
  const secondSet = draw.set(ICON_SET);
  assert.ok(secondSet, 'the newer mount owns the id now');
  assert.notEqual(secondSet, firstSet);
  const callsBeforeLateDestroy = services.calls.length;
  const clearSourcesBefore = services.calls.filter(
    ([kind]) => kind === 'clearSource',
  ).length;
  assert.equal(second.setShow(true), true);

  // 3. The first's owner tears it down late.
  first.destroy();
  assert.equal(secondSet.disposed, false, 'the newer mount is not cleared');
  assert.equal(secondSet.show, true);
  assert.equal(
    services.calls.filter(([kind]) => kind === 'clearSource').length,
    clearSourcesBefore,
    'no clearSource after the newer mount published its cards',
  );
  assert.equal(
    services.calls.length,
    callsBeforeLateDestroy + 1,
    'only the toggle was written',
  );
  assert.equal(second.setShow(false), true, 'the newer mount still toggles');
  assert.equal(secondSet.show, false);
});

test('a superseded mount answers false instead of a pretend success', async () => {
  const { fetchImpl } = fakeFetch();
  const viewer = {};
  const { draw } = bindFakeDraw(viewer);
  const services = fakeServices();

  const first = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  const second = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    services,
    now,
  });
  const secondSet = draw.set(ICON_SET);

  assert.equal(
    first.setShow(false),
    false,
    'a mount that no longer draws cannot report shown',
  );
  assert.equal(first.isShown(), false);
  assert.equal(secondSet.show, true, 'and it did not touch the newer set');
  assert.equal(second.setShow(false), true);
});
