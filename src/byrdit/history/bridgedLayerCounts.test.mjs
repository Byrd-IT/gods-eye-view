import test from 'node:test';
import assert from 'node:assert/strict';
import { localProviderPlugins } from '../../../server/providers/local.js';
import { GP_CSV_HEADER } from '../gpCsv.js';
import {
  BRIDGED_COUNT_TTL_MS,
  createBridgedCountSource,
  readCollectorSnapshot,
} from './bridgedLayerCounts.js';

// t_918dddef: with the collector bridge on, /api/layer-counts reads the
// collector snapshot, not the provider cache the bridge made stale.

const GP_COLUMNS = `${GP_CSV_HEADER}MEAN_MOTION,ECCENTRICITY,INCLINATION,RA_OF_ASC_NODE,ARG_OF_PERICENTER,MEAN_ANOMALY,EPHEMERIS_TYPE,CLASSIFICATION_TYPE,NORAD_CAT_ID,ELEMENT_SET_NO,REV_AT_EPOCH,BSTAR,MEAN_MOTION_DOT,MEAN_MOTION_DDOT`;
const gpRow = (norad) =>
  `SAT ${norad},2026-001A,2026-01-01T00:00:00.000000,15.5,.0001234,51.64,0,0,0,0,U,${norad},999,1,0,0,0`;
const gpCsv = (...ids) => [GP_COLUMNS, ...ids.map(gpRow)].join('\r\n');
const NOW = 1_800_000_000_000;
const CORE = [
  'stations',
  'visual',
  'gps-ops',
  'glo-ops',
  'galileo',
  'geo',
  'resource',
  'weather',
  'planet',
  'sar',
  'science',
];

/** A fake collector: feed -> { status, body, headers }; records every URL asked. */
function fakeCollector(feeds, urlsAsked = []) {
  return async (url) => {
    urlsAsked.push(String(url));
    const m = /^http:\/\/([^/]+)\/v1\/latest\/(.+)$/.exec(String(url));
    const feed = m && feeds[m[1]]?.[m[2]];
    if (!feed)
      return new Response('{"error":"collector standby"}', { status: 503 });
    return new Response(feed.body, {
      status: feed.status ?? 200,
      headers: feed.headers ?? {},
    });
  };
}

/** Record any call the provider would make to OpenSky or CelesTrak (never allowed for a bridged layer). */
function watchUpstream(t) {
  const real = globalThis.fetch;
  const calls = [];
  t.mock.method(globalThis, 'fetch', (url, ...rest) => {
    if (/opensky-network\.org|celestrak\.org/.test(String(url))) {
      calls.push(String(url));
      // never reach the real upstream (it could also trip the CelesTrak halt latch)
      return Promise.resolve(new Response('', { status: 599 }));
    }
    return real(url, ...rest);
  });
  return calls;
}

const flightsBody = (...ids) =>
  JSON.stringify({
    time: 1,
    states: ids.map((id) => [id, '', '', null, null, -97.7, 30.2]),
  });

function countsHandler(env, fetchImpl, options = {}) {
  let handler;
  for (const plugin of localProviderPlugins({ env, fetchImpl, ...options }))
    if (plugin.name === 'layer-counts')
      plugin.configureServer({
        middlewares: { use: (_route, fn) => (handler = fn) },
      });
  return async () => {
    let status;
    let body = '';
    await handler(
      {
        method: 'GET',
        url: '/',
        headers: { host: '127.0.0.1:5173' },
        socket: {},
      },
      {
        statusCode: 200,
        setHeader() {},
        writeHead(s) {
          status = s;
        },
        end(b = '') {
          body = String(b);
        },
      },
      () => {},
    );
    assert.equal(status, 200);
    return JSON.parse(body);
  };
}

test('flights count follows the collector snapshot when GEV_BRIDGE_FLIGHTS=1, with the collector last-ok time', async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const asked = [];
  const read = countsHandler(
    {
      GEV_BRIDGE_FLIGHTS: '1',
      GEV_COLLECTOR_URLS: 'http://s4c:4180,http://s5c:4180',
    },
    fakeCollector(
      {
        // S4 is standby (503), S5 is the active collector
        's5c:4180': {
          'aircraft-opensky': {
            body: flightsBody('a1b2c3', 'a2b2c3', 'a2b2c3', 'a3b2c3'),
            headers: { 'x-feed-last-ok': String(NOW - 5_000) },
          },
        },
      },
      asked,
    ),
    { layerCountWarmup: false },
  );
  const answer = await read();
  assert.deepEqual(
    answer.counts.filter((row) => row.layerId === 'flights'),
    [{ layerId: 'flights', count: 3, at: NOW - 5_000 }],
  );
  assert.deepEqual(asked, [
    'http://s4c:4180/v1/latest/aircraft-opensky',
    'http://s5c:4180/v1/latest/aircraft-opensky',
  ]);
  assert.ok(
    asked.every((url) => !/\?|\/v1\/aircraft\/view/.test(url)),
    'no view lease, no query: reading the count creates no demand',
  );
});

test('flights keep the provider cache reader when the bridge flag is off', async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const asked = [];
  const read = countsHandler(
    { GEV_COLLECTOR_URLS: 'http://s4c:4180' },
    fakeCollector({}, asked),
    { layerCountWarmup: false },
  );
  const answer = await read();
  assert.equal(asked.length, 0, 'collector never read without the flag');
  assert.ok(
    Array.isArray(answer.counts),
    'provider-backed endpoint still answers',
  );
});

test('satellites count is the union of the core groups from the collector, oldest group time, complete only when all groups answered', async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const feeds = {};
  CORE.forEach((group, i) => {
    feeds[`celestrak-${group}`] = {
      // group 0 and 1 overlap on id 100: counted once
      body: gpCsv(i === 1 ? 100 : 100 + i, 1000 + i),
      headers: { 'x-feed-age-ms': String((i + 1) * 1000) },
    };
  });
  const answer = await countsHandler(
    { GEV_BRIDGE_CELESTRAK: '1', GEV_COLLECTOR_URLS: 'http://c:4180' },
    fakeCollector({ 'c:4180': feeds }),
    { layerCountWarmup: false },
  )();
  const row = answer.counts.find((r) => r.layerId === 'satellites');
  // ids: 100 (g0), 100 (g1, dup), 102..110, plus 1000..1010
  assert.equal(row.count, 1 + 9 + 11);
  assert.equal(row.at, NOW - CORE.length * 1000);
  assert.ok(!answer.warming.includes('satellites'));
});

test('a partial satellites answer is incomplete and asks the collector again through the 30-minute warm gate (best-effort guard: the provider warm-up never calls CelesTrak)', async (t) => {
  const upstream = watchUpstream(t);
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  const asked = [];
  const feeds = {
    'celestrak-stations': { body: gpCsv(1, 2), headers: {} },
  };
  const read = countsHandler(
    { GEV_BRIDGE_CELESTRAK: '1', GEV_COLLECTOR_URLS: 'http://c:4180' },
    fakeCollector({ 'c:4180': feeds }, asked),
  );
  const first = await read();
  assert.ok(first.warming.includes('satellites'));
  const afterFirst = asked.length;
  // 11 groups per read; the warm-up is one more collector read
  assert.equal(afterFirst, 2 * CORE.length);
  await new Promise((resolve) => setTimeout(resolve, 20)); // warm-up settles
  now += 31_000;
  await read();
  // inside the 30-minute cooldown: a read refreshes (TTL passed) but no warm start
  assert.equal(asked.length, afterFirst + CORE.length);
  now += 31 * 60_000;
  await read();
  assert.equal(asked.length, afterFirst + CORE.length + 2 * CORE.length);
  assert.deepEqual(upstream, [], 'warm-up never calls CelesTrak directly');
});

test('a collector that answers nothing leaves the layer out; the count source re-reads after its TTL only', async () => {
  let now = NOW;
  let calls = 0;
  const source = createBridgedCountSource({
    collectorFeeds: ['x'],
    urls: ['http://c:4180'],
    fetchImpl: async () => {
      calls++;
      return new Response('{}', { status: 503 });
    },
    now: () => now,
    count: () => ({ count: 9, at: null }),
  });
  assert.equal(await source.read(), null);
  assert.equal(await source.read(), null);
  assert.equal(calls, 1);
  now += BRIDGED_COUNT_TTL_MS;
  assert.equal(await source.read(), null);
  assert.equal(calls, 2);
});

test('readCollectorSnapshot never throws on network errors and skips non-200 answers', async () => {
  const snap = await readCollectorSnapshot('f', {
    urls: ['http://a:1', 'http://b:1', 'http://c:1'],
    now: () => NOW,
    fetchImpl: async (url) => {
      if (url.startsWith('http://a')) throw new Error('refused');
      if (url.startsWith('http://b')) return new Response('', { status: 503 });
      return new Response('body', {
        headers: { 'x-feed-age-ms': '2000' },
      });
    },
  });
  assert.deepEqual(snap, { body: 'body', at: NOW - 2000 });
});
