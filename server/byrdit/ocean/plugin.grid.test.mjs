/**
 * The five map layers of deploy 2 (depth contours from ETOPO and from the ENC
 * charts, sea temperature, chlorophyll, currents) through the plugin's real
 * routes, with a fake `fetch` that answers from the fixtures. Nothing here
 * touches the network.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { byrditOceanProxy } from './plugin.js';
import { etopoTiles } from './sources.js';

const T0 = Date.UTC(2026, 10, 29, 1, 25);
const BBOX = '-88.6,28,-86,30.3';

const fixture = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

/** Which grid source a request URL belongs to. */
function sourceOf(href) {
  if (href.includes('ETOPO_2022')) return 'ncei-etopo-depth';
  if (
    href.includes('/MapServer/64/query') ||
    href.includes('/MapServer/82/query')
  )
    return 'noaa-enc-depth';
  if (href.includes('jplMURSST41')) return 'nasa-mur-sst';
  if (href.includes('erdMH1chla8day')) return 'nasa-modis-chl';
  if (href.includes('noaacwBLENDEDNRTcurrentsDaily')) return 'noaa-currents';
  return 'unknown';
}

function defaultPayload(href) {
  if (href.includes('ETOPO_2022'))
    return new Response(fixture('etopo-orange-beach.asc'));
  if (href.includes('/MapServer/82/query'))
    return Response.json(
      JSON.parse(fixture('enc-coastal-depth-contours.json')),
    );
  if (href.includes('/MapServer/64/query'))
    return Response.json({ type: 'FeatureCollection', features: [] });
  if (href.includes('jplMURSST41.csv0'))
    return new Response(fixture('mur-sst-time.csv'));
  if (href.includes('jplMURSST41'))
    return new Response(fixture('mur-sst-patch.asc'));
  if (href.includes('erdMH1chla8day') && href.includes('.csv0'))
    return new Response(fixture('modis-chl-time.csv'));
  if (href.includes('erdMH1chla8day'))
    return new Response(fixture('modis-chl-patch.asc'));
  if (href.includes('noaacwBLENDEDNRTcurrentsDaily'))
    return new Response(fixture('currents-gulf.csv'));
  return new Response('not found', { status: 404 });
}

function makeWorld({ states = {}, perCall = null } = {}) {
  const calls = [];
  const state = { ...states };
  const fetchImpl = async (url, options) => {
    const href = String(url);
    calls.push({ href, options });
    const source = sourceOf(href);
    const mode = state[source] ?? 'ok';
    if (perCall) {
      const answer = perCall(href, calls.length, source);
      if (answer) return answer;
    }
    if (mode === 'down')
      return new Response('publisher unavailable', { status: 503 });
    if (mode === 'throw')
      throw new Error(
        'boom https://user:pass@example.invalid/x SECRET-TOKEN-123',
      );
    return defaultPayload(href);
  };
  return {
    fetchImpl,
    calls,
    state,
    callsTo: (source) =>
      calls.filter((call) => sourceOf(call.href) === source).length,
  };
}

function tmpCache(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gev-ocean-grid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function handlerOf(plugin) {
  let handler;
  plugin.configureServer({
    middlewares: { use: (_path, fn) => (handler = fn) },
  });
  return handler;
}

let counter = 0;
function request(handler, url) {
  counter += 1;
  const remoteAddress = `10.9.${(counter >> 8) & 0xff}.${(counter & 0xfe) + 1}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no answer ${url}`)),
      20000,
    );
    const res = {
      destroyed: false,
      status: 0,
      headers: {},
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers ?? {};
      },
      end(body) {
        clearTimeout(timer);
        const raw = String(body ?? '');
        let parsed = raw;
        try {
          parsed = JSON.parse(raw);
        } catch {
          // keep the text
        }
        resolve({
          status: this.status,
          headers: this.headers,
          body: parsed,
          raw,
        });
      },
    };
    handler(
      { method: 'GET', url, headers: {}, socket: { remoteAddress } },
      res,
    ).catch?.(reject);
  });
}

function ocean(t, world, sleeps = []) {
  return byrditOceanProxy({
    fetchImpl: world.fetchImpl,
    now: () => T0,
    cacheDir: tmpCache(t),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
}

const LAYERS = [
  ['depth', 'Depth contour', '2022'],
  ['charted-depth', 'Charted depth contour', '2026-11-29'],
  ['sst', 'Sea temperature line', '2026-11-27'],
  ['chlorophyll', 'Water colour line', '2026-11-21'],
  ['currents', 'Surface current', '2026-11-27'],
];

for (const [layer, kind, dataAsOf] of LAYERS) {
  test(`${layer}: the route answers line features with a data date and attribution`, async (t) => {
    const world = makeWorld();
    const handler = handlerOf(ocean(t, world));
    const answer = await request(handler, `/layer/${layer}?bbox=${BBOX}`);
    assert.equal(answer.status, 200, answer.raw.slice(0, 200));
    assert.equal(answer.body.dataAsOf, dataAsOf);
    assert.ok(answer.body.features.length > 0, 'has features');
    for (const feature of answer.body.features) {
      // A contour is a line; its label is a point on the line's middle.
      assert.ok(
        ['LineString', 'MultiLineString', 'Point'].includes(
          feature.geometry.type,
        ),
      );
      assert.equal(feature.properties.kind, kind);
      assert.equal(feature.properties.dataAsOf, dataAsOf);
      assert.ok(feature.properties.dataFrom.length > 10);
      const keys = Object.keys(feature.properties);
      assert.ok(
        keys.indexOf('dataAsOf') < 8,
        'the data date is inside the eight card facts',
      );
    }
    const ids = answer.body.features.map((feature) => feature.id);
    assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  });
}

test('depth: the Gulf box is read as 2-degree tiles, a second apart', async (t) => {
  const world = makeWorld();
  const sleeps = [];
  const handler = handlerOf(ocean(t, world, sleeps));
  const answer = await request(handler, `/layer/depth?bbox=${BBOX}`);
  assert.equal(answer.status, 200);
  const tiles = etopoTiles();
  assert.equal(tiles.length, 36);
  assert.equal(world.callsTo('ncei-etopo-depth'), 36);
  assert.equal(sleeps.filter((ms) => ms === 1000).length, 35);
  // The southwest and northeast corners of the Gulf box are both asked for.
  const hrefs = world.calls.map((call) => decodeURIComponent(call.href));
  assert.ok(
    hrefs.some((href) => href.includes('[(24):1:(26)][(-98):1:(-96)]')),
  );
  assert.ok(
    hrefs.some((href) => href.includes('[(30):1:(32)][(-82):1:(-80)]')),
  );
});

test('depth: one failed tile is asked again once, a tile that fails twice fails the layer', async (t) => {
  let firstTileCalls = 0;
  const flaky = makeWorld({
    perCall: (href) => {
      if (href.includes('(24):1:(26)%5D%5B(-98)')) {
        firstTileCalls += 1;
        if (firstTileCalls === 1) return new Response('x', { status: 503 });
      }
      return null;
    },
  });
  const okHandler = handlerOf(ocean(t, flaky));
  const ok = await request(okHandler, `/layer/depth?bbox=${BBOX}`);
  assert.equal(ok.status, 200);
  assert.equal(firstTileCalls, 2);

  const dead = makeWorld({
    perCall: (href) =>
      href.includes('(24):1:(26)%5D%5B(-98)')
        ? new Response('x', { status: 503 })
        : null,
  });
  const failed = await request(
    handlerOf(ocean(t, dead)),
    `/layer/depth?bbox=${BBOX}`,
  );
  assert.equal(failed.status, 503);
  assert.equal(failed.body.error, 'source_unavailable');
});

test('currents: one csv request carries both components and the date, with the long timeout', async (t) => {
  const world = makeWorld();
  const answer = await request(
    handlerOf(ocean(t, world)),
    `/layer/currents?bbox=${BBOX}`,
  );
  assert.equal(answer.status, 200);
  assert.equal(world.callsTo('noaa-currents'), 1);
  const [first] = answer.body.features;
  assert.match(first.properties.speed, /kt \(/);
  assert.match(first.properties.direction, /^toward [NESW]+ \(\d+°\)$/);
  assert.ok(world.calls[0].options.signal, 'a timeout signal is attached');
});

test('a layer whose source is down is source_unavailable, the others are not affected', async (t) => {
  const world = makeWorld({ states: { 'noaa-currents': 'down' } });
  const handler = handlerOf(ocean(t, world));
  const currents = await request(handler, `/layer/currents?bbox=${BBOX}`);
  assert.equal(currents.status, 503);
  assert.equal(currents.body.error, 'source_unavailable');
  const sst = await request(handler, `/layer/sst?bbox=${BBOX}`);
  assert.equal(sst.status, 200);
});

test('a bad csv, a grid without a date and an unparsable grid are invalid payloads, not empty maps', async (t) => {
  const broken = makeWorld({
    perCall: (href) => {
      if (href.includes('noaacwBLENDEDNRTcurrentsDaily'))
        return new Response('time,latitude\n');
      if (href.includes('jplMURSST41.csv0')) return new Response('garbage\n');
      if (href.includes('erdMH1chla8day') && !href.includes('.csv0'))
        return new Response('not a grid');
      return null;
    },
  });
  const handler = handlerOf(ocean(t, broken));
  for (const layer of ['currents', 'sst', 'chlorophyll']) {
    const answer = await request(handler, `/layer/${layer}?bbox=${BBOX}`);
    assert.equal(answer.status, 503, layer);
    assert.equal(answer.body.error, 'source_unavailable', layer);
  }
});

test('failures of the grid sources leak no upstream text into answers or logs', async (t) => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => {
    console.warn = original;
  });
  const world = makeWorld({
    states: { 'noaa-currents': 'throw', 'nasa-mur-sst': 'throw' },
  });
  const handler = handlerOf(ocean(t, world));
  const answers = [
    await request(handler, `/layer/currents?bbox=${BBOX}`),
    await request(handler, `/layer/sst?bbox=${BBOX}`),
  ];
  const everything = JSON.stringify(answers) + warnings.join('\n');
  assert.ok(!everything.includes('SECRET-TOKEN-123'));
  assert.ok(!everything.includes('user:pass'));
  assert.ok(warnings.length >= 2);
});

test('the grid sources are not point kinds: /points never asks for them', async (t) => {
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world));
  const answer = await request(handler, `/points?bbox=${BBOX}&kinds=wreck`);
  assert.equal(answer.status, 200);
  for (const id of [
    'ncei-etopo-depth',
    'noaa-enc-depth',
    'nasa-mur-sst',
    'nasa-modis-chl',
    'noaa-currents',
  ])
    assert.equal(world.callsTo(id), 0, id);
});
