import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_POINTS_PER_CALL,
  TERRAIN_HEIGHTS_URL,
  createGroundLookup,
  groundKey,
} from './ground.js';

/** A Cesium stand-in with a real-looking terrain provider. */
function fakeCesium({ heightOf = () => 120, fail = false } = {}) {
  class EllipsoidTerrainProvider {}
  return {
    EllipsoidTerrainProvider,
    Cartographic: {
      fromDegrees: (lon, lat) => ({ lon, lat, height: 0 }),
    },
    sampleTerrainMostDetailed: async (_provider, cartos) => {
      if (fail) throw new Error('tiles not loaded');
      return cartos.map((c) => ({ ...c, height: heightOf(c) }));
    },
  };
}

const provider = { requestTileGeometry() {} };
const points = (n) =>
  Array.from({ length: n }, (_, i) => ({ lon: -97.8 + i * 1e-4, lat: 30.2 }));

function fakeFetch(body = {}) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url) => {
      calls.push(url);
      const answer = typeof body === 'function' ? body(url) : body;
      if (answer instanceof Error) throw answer;
      return { ok: true, status: 200, json: async () => answer };
    },
  };
}

test('the key rounds to five decimals, so a drag near one spot asks once', () => {
  assert.equal(
    groundKey({ lon: -97.812345678, lat: 30.212345678 }),
    '-97.81235,30.21235',
  );
  assert.equal(
    groundKey({ lon: -97.8123401, lat: 30.2123401 }),
    groundKey({ lon: -97.8123449, lat: 30.2123449 }),
  );
  assert.equal(groundKey({ lon: NaN, lat: 30 }), null);
});

test('with no real terrain the proxy answers, 64 points per call', async () => {
  const { calls, fetchImpl } = fakeFetch({
    results: Array.from({ length: MAX_POINTS_PER_CALL }, () => ({
      ellipsoid: 130,
    })),
  });
  const lookup = createGroundLookup({
    viewer: { terrainProvider: {} },
    cesium: fakeCesium(),
    fetchImpl,
  });
  const heights = await lookup(points(70));
  assert.equal(heights.length, 70);
  assert.equal(heights[0], 130);
  assert.equal(heights[69], 130);
  assert.equal(calls.length, 2, '70 points is 64 + 6');
  assert.ok(calls[0].startsWith(`${TERRAIN_HEIGHTS_URL}?points=`));
  assert.equal(calls[0].split('points=')[1].split(';').length, 64);
  assert.equal(calls[1].split('points=')[1].split(';').length, 6);
  assert.match(calls[0], /points=-97\.80000,30\.20000;/);
});

test('a real terrain provider is asked first and no request is made', async () => {
  const { calls, fetchImpl } = fakeFetch({ results: [] });
  const lookup = createGroundLookup({
    viewer: { terrainProvider: provider },
    cesium: fakeCesium({ heightOf: (c) => 200 + c.lat }),
    fetchImpl,
  });
  const heights = await lookup(points(3));
  assert.deepEqual(heights, [230.2, 230.2, 230.2]);
  assert.equal(calls.length, 0);
});

test('a bare ellipsoid provider is not real terrain: the proxy is used', async () => {
  const cesium = fakeCesium();
  const { calls, fetchImpl } = fakeFetch({ results: [{ ellipsoid: 7 }] });
  const lookup = createGroundLookup({
    viewer: { terrainProvider: new cesium.EllipsoidTerrainProvider() },
    cesium,
    fetchImpl,
  });
  assert.deepEqual(await lookup([{ lon: -97.8, lat: 30.2 }]), [7]);
  assert.equal(calls.length, 1);
});

test('terrain that fails to load falls through to the proxy', async () => {
  const { calls, fetchImpl } = fakeFetch({ results: [{ ellipsoid: 44 }] });
  const lookup = createGroundLookup({
    viewer: { terrainProvider: provider },
    cesium: fakeCesium({ fail: true }),
    fetchImpl,
  });
  assert.deepEqual(await lookup([{ lon: -97.8, lat: 30.2 }]), [44]);
  assert.equal(calls.length, 1);
});

test('the lookup never rejects, and an unanswered point is null', async () => {
  const broken = createGroundLookup({
    viewer: { terrainProvider: provider },
    cesium: fakeCesium({ fail: true }),
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.deepEqual(await broken([{ lon: -97.8, lat: 30.2 }]), [null]);

  const noCesium = createGroundLookup({
    viewer: null,
    cesium: null,
    fetchImpl: null,
  });
  assert.deepEqual(await noCesium([{ lon: -97.8, lat: 30.2 }]), [null]);
  assert.deepEqual(await noCesium([]), []);
  // A missing height in an otherwise good answer is null, not 0.
  const partial = createGroundLookup({
    viewer: null,
    cesium: null,
    fetchImpl: fakeFetch({ results: [{ ellipsoid: 3 }, {}] }).fetchImpl,
  });
  assert.deepEqual(await partial(points(2)), [3, null]);
});

test('a height already known is not asked for again', async () => {
  const { calls, fetchImpl } = fakeFetch({ results: [{ ellipsoid: 9 }] });
  const lookup = createGroundLookup({ viewer: null, cesium: null, fetchImpl });
  assert.deepEqual(await lookup([{ lon: -97.8, lat: 30.2 }]), [9]);
  assert.equal(calls.length, 1);
  assert.deepEqual(await lookup([{ lon: -97.800001, lat: 30.200001 }]), [9]);
  assert.equal(calls.length, 1, 'the rounded key was warm');
});
