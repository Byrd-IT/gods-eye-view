import test from 'node:test';
import assert from 'node:assert/strict';
import { attachFishingCandidatesLayer, ME_URL, POINTS_URL } from './mount.js';
import { MARKER_ACCENT, MARKER_SIZE_PX, SOURCE_NAME } from './layer.js';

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
function fakeFetch({ me = { available: true }, data = { enabled: true, points: POINTS }, fail = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options]);
    if (fail === 'me' && url === ME_URL) throw new Error('network down');
    if (fail === 'data' && url === POINTS_URL) throw new Error('network down');
    if (url === ME_URL) return me === 'error' ? { ok: false, status: 500 } : ok(me);
    if (url === POINTS_URL) return data === 'error' ? { ok: false, status: 403 } : ok(data);
    throw new Error(`unexpected url ${url}`);
  };
  return { calls, fetchImpl };
}

/** A draw port with only what this layer asks for, recording what it is given. */
function fakeDraw() {
  const sets = [];
  return {
    sets,
    icons(spec) {
      const set = {
        spec,
        items: null,
        disposed: 0,
        set(items) {
          this.items = items;
        },
        shown: [],
        setShown(row, shown) {
          this.shown.push([row, shown]);
        },
        dispose() {
          this.disposed += 1;
        },
      };
      sets.push(set);
      return set;
    },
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

const viewer = { container: {} };
const now = () => 1700000000000;

test('available:false -> a no-op handle, one fetch, nothing drawn', async () => {
  const { calls, fetchImpl } = fakeFetch({ me: { available: false } });
  const draw = fakeDraw();
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    drawOf: () => draw,
    services,
    now,
  });
  assert.deepEqual(calls.map(([url]) => url), [ME_URL]);
  assert.equal(draw.sets.length, 0);
  assert.deepEqual(services.calls, []);
  assert.equal(typeof layer.destroy, 'function');
  assert.doesNotThrow(() => layer.destroy());
  assert.equal(typeof fetchImpl, 'function');
});

test('available:false on a non-200 /me -> a no-op handle, nothing drawn', async () => {
  const { fetchImpl } = fakeFetch({ me: 'error' });
  const draw = fakeDraw();
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    drawOf: () => draw,
    services,
    now,
  });
  assert.equal(draw.sets.length, 0);
  assert.deepEqual(services.calls, []);
  assert.equal(typeof layer.destroy, 'function');
});

test('available:true but enabled:false -> a no-op handle, nothing drawn', async () => {
  const { calls, fetchImpl } = fakeFetch({
    data: { enabled: false, points: POINTS },
  });
  const draw = fakeDraw();
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    drawOf: () => draw,
    services,
    now,
  });
  assert.deepEqual(calls.map(([url]) => url), [ME_URL, POINTS_URL]);
  assert.equal(draw.sets.length, 0);
  assert.deepEqual(services.calls, []);
  assert.equal(typeof layer.destroy, 'function');
});

test('available:true, enabled:true, no points -> a no-op handle, nothing drawn', async () => {
  const { fetchImpl } = fakeFetch({ data: { enabled: true, points: [] } });
  const draw = fakeDraw();
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    drawOf: () => draw,
    services,
    now,
  });
  assert.equal(draw.sets.length, 0);
  assert.deepEqual(services.calls, []);
  assert.equal(typeof layer.destroy, 'function');
});

test('available + enabled + points -> pins and cards, and destroy undoes both', async () => {
  const { fetchImpl } = fakeFetch();
  const draw = fakeDraw();
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    drawOf: () => draw,
    services,
    now,
  });

  assert.equal(draw.sets.length, 1);
  const [set] = draw.sets;
  assert.deepEqual(set.spec, { id: 'fishing-candidates:icons', show: true });
  assert.equal(set.items.length, 1);
  const [icon] = set.items;
  assert.equal(icon.id, 'fc:a1');
  assert.ok(Number.isFinite(icon.pos.x), 'position converted to ECEF');
  assert.ok(Number.isFinite(icon.pos.y));
  assert.ok(Number.isFinite(icon.pos.z));
  assert.deepEqual(icon.size, [MARKER_SIZE_PX, MARKER_SIZE_PX]);
  assert.equal(typeof icon.image.svg, 'string');
  assert.equal(icon.label, 'Test Boat Alpha, Test Boat Beta');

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

  assert.equal(set.disposed, 0);
  layer.destroy();
  assert.equal(set.disposed, 1);
  assert.deepEqual(services.calls.at(-1), ['clearSource', SOURCE_NAME]);
  layer.destroy();
  assert.equal(set.disposed, 1, 'destroy twice disposes once');
});

test('a rejected fetch never escapes: it resolves to a no-op handle', async () => {
  const { fetchImpl } = fakeFetch({ fail: 'me' });
  const draw = fakeDraw();
  const services = fakeServices();
  let layer;
  await assert.doesNotReject(async () => {
    layer = await attachFishingCandidatesLayer({
      viewer,
      fetchImpl,
      drawOf: () => draw,
      services,
      now,
    });
  });
  assert.equal(typeof layer.destroy, 'function');
  assert.equal(draw.sets.length, 0);
  assert.deepEqual(services.calls, []);
});

test('a rejected data fetch and a scene with no draw port are no-ops too', async () => {
  const failing = fakeFetch({ fail: 'data' });
  const draw = fakeDraw();
  const services = fakeServices();
  const one = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl: failing.fetchImpl,
    drawOf: () => draw,
    services,
    now,
  });
  assert.equal(typeof one.destroy, 'function');
  assert.equal(draw.sets.length, 0);
  assert.deepEqual(services.calls, []);

  const good = fakeFetch();
  const noDraw = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl: good.fetchImpl,
    drawOf: () => {
      throw new Error('This scene has no renderer to draw with');
    },
    services,
    now,
  });
  assert.equal(typeof noDraw.destroy, 'function');
  assert.deepEqual(services.calls, []);
});

test('the data route answering 403 is a no-op, not an error', async () => {
  const { fetchImpl } = fakeFetch({ data: 'error' });
  const draw = fakeDraw();
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    drawOf: () => draw,
    services,
    now,
  });
  assert.equal(typeof layer.destroy, 'function');
  assert.equal(draw.sets.length, 0);
  assert.deepEqual(services.calls, []);
});

test('setShow hides and shows the SAME mount without disposing or refetching', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const draw = fakeDraw();
  const services = fakeServices();
  const layer = await attachFishingCandidatesLayer({
    viewer,
    fetchImpl,
    drawOf: () => draw,
    services,
    now,
  });
  assert.equal(Number.isFinite(layer.mountedAt), true);
  const set = draw.sets[0];
  const fetches = calls.length;

  assert.equal(layer.setShow(false), true);
  assert.equal(layer.isShown(), false);
  assert.deepEqual(
    set.shown,
    set.items.map((_, row) => [row, false]),
    'every icon row is hidden, not removed',
  );
  assert.equal(set.disposed, 0, 'hiding never disposes the set');
  assert.deepEqual(services.calls.at(-1), ['setVisible', SOURCE_NAME, false]);
  assert.equal(set.items.length, 1, 'the data is still loaded');

  assert.equal(layer.setShow(true), true);
  assert.equal(layer.isShown(), true);
  assert.deepEqual(services.calls.at(-1), ['setVisible', SOURCE_NAME, true]);
  assert.equal(calls.length, fetches, 'no refetch on hide or show');
  assert.equal(set.disposed, 0);

  layer.destroy();
  assert.equal(set.disposed, 1);
  assert.equal(layer.setShow(true), false, 'a destroyed mount stays down');
});
