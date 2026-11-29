/**
 * Route and cache behaviour of the ocean plugin, driven entirely by the real
 * publisher samples in ./fixtures and a fake `fetch` keyed on URL host/path.
 *
 * Nothing here touches the network: every upstream answer is a fixture, the
 * clock is injected, paging delays are recorded instead of slept, and each test
 * gets its own disk cache directory under the OS temp dir.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { byrditOceanProxy } from './plugin.js';
import {
  ENC_BANDS,
  OCEAN_USER_AGENT,
  alabamaRange,
  encPageUrl,
} from './sources.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A Friday morning UTC; NDBC's fixture observations are minutes old at this. */
const T0 = Date.UTC(2026, 10, 29, 1, 25);

// ------------------------------------------------------------------ fixtures

const fixture = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const fixtureJson = (name) => JSON.parse(fixture(name));

const EMPTY_FC = { type: 'FeatureCollection', features: [] };

/** Real ENC samples, per band service and layer id. */
const ENC_FIXTURES = {
  'enc_coastal:33': 'enc-coastal-wreck.json',
  'enc_approach:39': 'enc-approach-wreck.json',
  'enc_coastal:30': 'enc-coastal-obstruction.json',
};

function encPage(href) {
  const match = /(enc_[a-z]+)\/MapServer\/(\d+)\/query/.exec(href);
  const name = match ? ENC_FIXTURES[`${match[1]}:${match[2]}`] : null;
  return name ? fixtureJson(name) : EMPTY_FC;
}

/**
 * A zip archive holding one deflated entry: how both BOEM platform downloads
 * are published. Only the local file header is written, which is all the
 * reader needs; the DOS date is the archive's "last modified".
 */
function zipOf(text, { name = 'entry.DAT', modified = [2026, 11, 20] } = {}) {
  const raw = Buffer.from(text, 'latin1');
  const deflated = deflateRawSync(raw);
  const [year, month, day] = modified;
  const header = Buffer.alloc(30 + Buffer.byteLength(name));
  header.writeUInt32LE(0x04034b50, 0); // local file header
  header.writeUInt16LE(20, 4); // version needed
  header.writeUInt16LE(0, 6); // flags
  header.writeUInt16LE(8, 8); // deflate
  header.writeUInt16LE(0, 10); // midnight
  header.writeUInt16LE(((year - 1980) << 9) | (month << 5) | day, 12);
  header.writeUInt32LE(0, 14); // crc32 (not verified by the reader)
  header.writeUInt32LE(deflated.length, 18);
  header.writeUInt32LE(raw.length, 22);
  header.writeUInt16LE(Buffer.byteLength(name), 26);
  header.writeUInt16LE(0, 28);
  header.write(name, 30);
  return Buffer.concat([header, deflated]);
}

/** Which source a request URL belongs to. */
function sourceOf(href) {
  if (href.includes('encdirect.noaa.gov')) return 'noaa-enc';
  if (href.includes('platlocfixed.zip') || href.includes('platstrufixed.zip'))
    return 'boem-platforms';
  if (href.includes('GOA_Layers')) return 'boem-pipelines';
  if (href.includes('adcnrweb')) return 'al-adcnr';
  if (href.includes('Artificial_Reef_Locations_in_Florida')) return 'fl-fwc';
  if (href.includes('data.dmr.ms.gov')) return 'ms-dmr';
  if (href.includes('LA_Artificial_Reefs')) return 'la-ldwf';
  if (href.includes('TPWD_ARViewer_Hosted')) return 'tx-tpwd';
  if (href.includes('latest_obs.txt')) return 'noaa-ndbc';
  if (href.includes('activestations.xml')) return 'noaa-ndbc-stations';
  return null;
}

/** Texas splits sites (layer 1) from their material rows (layer 2). */
function txMaterials() {
  const sites = fixtureJson('tx-reefs.json');
  return {
    type: 'FeatureCollection',
    features: (sites.features ?? []).map((feature) => ({
      type: 'Feature',
      properties: {
        Site_ID: feature.properties?.Site_ID,
        Str_Type: 'Concrete',
      },
    })),
  };
}

/** The fixture answer for an upstream request. */
function defaultPayload(href) {
  if (href.includes('platlocfixed.zip'))
    return new Response(zipOf(fixture('platloc-sample.DAT')));
  if (href.includes('platstrufixed.zip'))
    return new Response(zipOf(fixture('platstru-sample.DAT')));
  if (href.includes('GOA_Layers'))
    return Response.json(fixtureJson('boem-pipelines.json'));
  if (href.includes('encdirect.noaa.gov')) return Response.json(encPage(href));
  if (href.includes('adcnrweb'))
    // Alabama has no paging: the two `where` halves split the FID range.
    return Response.json(
      href.includes('FID%3C1000') ? fixtureJson('al-reefs.json') : EMPTY_FC,
    );
  if (href.includes('Artificial_Reef_Locations_in_Florida'))
    return Response.json(fixtureJson('fl-reefs.json'));
  if (href.includes('MSOffshorereefReefdesc.gpx'))
    return new Response(fixture('ms-offshore.gpx'));
  if (href.includes('MSInshoreReef.gpx'))
    return new Response('<?xml version="1.0"?><gpx version="1.1"></gpx>');
  if (href.includes('LA_Artificial_Reefs'))
    return Response.json(fixtureJson('la-reefs.json'));
  if (href.includes('TPWD_ARViewer_Hosted'))
    return Response.json(
      href.includes('/2/query') ? txMaterials() : fixtureJson('tx-reefs.json'),
    );
  if (href.includes('latest_obs.txt'))
    return new Response(fixture('ndbc-latest_obs.txt'));
  if (href.includes('activestations.xml'))
    return new Response(fixture('ndbc-activestations.xml'));
  return new Response('not found', { status: 404 });
}

/**
 * Upstream fake. `states` sets a source's behaviour: 'ok' (its fixture),
 * 'down' (503), 'secret' (500 with a token in the body), 'throw' (a rejected
 * fetch whose message carries a credential and the token) or 'shrink' (a
 * one-segment pipeline answer). `gate` stalls every answer until it resolves.
 */
function makeWorld({
  states = {},
  payloadFor = defaultPayload,
  gate = null,
} = {}) {
  const calls = [];
  const state = { ...states };
  const fetchImpl = async (url) => {
    const href = String(url);
    calls.push(href);
    const source = sourceOf(href) ?? 'unknown';
    const mode = state[source] ?? 'ok';
    if (gate) await gate;
    if (mode === 'down')
      return new Response('publisher unavailable', { status: 503 });
    if (mode === 'secret')
      return new Response('SECRET-TOKEN-123', { status: 500 });
    if (mode === 'throw')
      throw new Error(
        'boom https://user:pass@example.invalid/x SECRET-TOKEN-123',
      );
    if (mode === 'shrink')
      return Response.json({
        type: 'FeatureCollection',
        features: (fixtureJson('boem-pipelines.json').features ?? []).slice(
          0,
          1,
        ),
      });
    return payloadFor(href, source);
  };
  return {
    fetchImpl,
    calls,
    state,
    callsTo: (source) =>
      calls.filter((href) => sourceOf(href) === source).length,
    callsMatching: (needle) =>
      calls.filter((href) => href.includes(needle)).length,
  };
}

// ------------------------------------------------------------- plugin plumbing

function tmpCache(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gev-ocean-'));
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

/** Collect console.warn lines for a test and restore the console afterwards. */
function captureWarnings(t) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  };
  t.after(() => {
    console.warn = original;
  });
  return lines;
}

let clientCounter = 0;

/**
 * Call the handler with fake req/res. Each request gets its own loopback-ish
 * peer address so the shared rate limiter never turns a test into a 429.
 */
function request(handler, { method = 'GET', url = '/' } = {}) {
  clientCounter += 1;
  const remoteAddress = `10.${(clientCounter >> 16) & 0xff}.${(clientCounter >> 8) & 0xff}.${(clientCounter & 0xfe) + 1}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no answer for ${url}`)),
      20_000,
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
        const raw = typeof body === 'string' ? body : String(body ?? '');
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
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
      { method, url, headers: {}, socket: { remoteAddress } },
      res,
    ).catch?.(reject);
  });
}

/** Build a plugin whose clock the test controls, on its own cache directory. */
function ocean(
  t,
  world,
  { clock = () => T0, sleeps = [], waitMs, coldWaitMs } = {},
) {
  return byrditOceanProxy({
    fetchImpl: world.fetchImpl,
    now: () => clock(),
    cacheDir: tmpCache(t),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...(waitMs === undefined ? {} : { waitMs }),
    ...(coldWaitMs === undefined ? {} : { coldWaitMs }),
  });
}

// --------------------------------------------------------------------- tests

test('the User-Agent carries no quote for BOEM to reject', () => {
  assert.equal(
    OCEAN_USER_AGENT,
    'Gods Eye View ocean layers (Byrd-IT fork; https://github.com/Byrd-IT/gods-eye-view)',
  );
  assert.ok(!OCEAN_USER_AGENT.includes("'"), 'no apostrophe');
  assert.ok(!OCEAN_USER_AGENT.includes('"'), 'no double quote');
});

test('an ENC page URL asks each layer only for the fields it publishes', () => {
  const coastal = ENC_BANDS.find((band) => band.service === 'enc_coastal');
  const wrecks = encPageUrl(coastal, 'wrecks', 2000);
  assert.match(wrecks, /\/enc_coastal\/MapServer\/33\/query\?/);
  assert.ok(
    wrecks.includes(
      'outFields=OBJECTID,CATWRK,OBJNAM,VALSOU,WATLEV,QUASOU,EXPSOU,INFORM,SORDAT,DSNM',
    ),
    wrecks,
  );
  assert.ok(!wrecks.includes('CATOBS'), 'a wreck layer has no CATOBS');
  assert.ok(wrecks.includes('resultOffset=2000'));
  assert.ok(wrecks.includes('resultRecordCount=1000'));

  const obstructions = encPageUrl(coastal, 'obstructions', 0);
  assert.match(obstructions, /\/enc_coastal\/MapServer\/30\/query\?/);
  assert.ok(
    obstructions.includes(
      'outFields=OBJECTID,CATOBS,OBJNAM,VALSOU,WATLEV,QUASOU,EXPSOU,INFORM,SORDAT,DSNM',
    ),
    obstructions,
  );
  assert.ok(
    !obstructions.includes('CATWRK'),
    'an obstruction layer has no CATWRK',
  );
  assert.throws(() => encPageUrl(coastal, 'wrecks2', 0), /unknown ENC kind/);

  // The approach band publishes no OBJECTID at all: it is asked for its own
  // FID field instead, or the query is answered 400 rather than a page.
  const approach = ENC_BANDS.find((band) => band.service === 'enc_approach');
  const approachWrecks = encPageUrl(approach, 'wrecks', 0);
  assert.ok(
    approachWrecks.includes('outFields=APPROACH.WRECKS_POINT.FID,CATWRK,'),
    approachWrecks,
  );
  assert.ok(approachWrecks.includes('orderByFields=APPROACH.WRECKS_POINT.FID'));
  assert.ok(!approachWrecks.includes('OBJECTID'));
  assert.ok(
    encPageUrl(approach, 'obstructions', 0).includes(
      'orderByFields=APPROACH.OBSTRN_POINT.FID',
    ),
  );
});

test('the wrecks layer answers in the contract shape', async (t) => {
  captureWarnings(t);
  const world = makeWorld();
  const sleeps = [];
  const handler = handlerOf(ocean(t, world, { sleeps }));

  const res = await request(handler, { url: '/layer/wrecks' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-Data-Stale'], undefined);

  const body = res.body;
  assert.equal(body.layer, 'wrecks');
  assert.equal(body.type, 'FeatureCollection');
  assert.equal(body.stale, false);
  assert.equal(body.fetchedAt, T0);
  assert.equal(body.dataAsOf, '2026-11-29');
  assert.equal(body.total, 18);
  assert.equal(body.truncated, false);
  assert.equal(body.features.length, 18);
  assert.deepEqual(body.sources, {
    'noaa-enc': {
      ok: true,
      count: 18,
      fetchedAt: T0,
      dataAsOf: '2026-11-29',
      error: null,
    },
  });

  const named = body.features.find(
    (feature) => feature.id === 'noaa-enc:wreck-3-607531',
  );
  assert.equal(named.type, 'Feature');
  assert.deepEqual(named.geometry, {
    type: 'Point',
    coordinates: [-88.133527, 29.907739],
  });
  assert.equal(named.properties.name, 'Charted wreck');
  assert.equal(named.properties.kind, 'Wreck');
  assert.equal(named.properties.category, 'dangerous wreck');
  assert.equal(named.properties.__gevKind, 'wreck');
  assert.equal(named.properties.__gevSource, 'noaa-enc');
  assert.equal(
    named.properties.dataFrom,
    'NOAA Office of Coast Survey, ENC Direct to GIS (charted wrecks and ' +
      'obstructions; not for navigation)',
  );
  assert.equal(
    named.properties.website,
    'https://nauticalcharts.noaa.gov/learn/encdirect/',
  );

  // Four bands x (wrecks, obstructions), one page each from the fixtures.
  assert.equal(world.callsTo('noaa-enc'), 8);
  // Politeness: every query after the first to the same host waits a second.
  assert.deepEqual(sleeps, Array(7).fill(1000));

  const again = await request(handler, { url: '/layer/wrecks' });
  assert.equal(again.body.total, 18);
  assert.equal(world.callsTo('noaa-enc'), 8, 'the second request is cached');
});

test('a bbox keeps only the features inside it', async (t) => {
  captureWarnings(t);
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world));

  const all = await request(handler, { url: '/layer/platforms' });
  assert.equal(all.body.total, 21);
  assert.equal(world.callsTo('boem-platforms'), 2, 'both archives');

  const box = await request(handler, {
    url: '/layer/platforms?bbox=-94.8,26.5,-94.6,27',
  });
  assert.equal(box.status, 200);
  assert.ok(box.body.total > 0, 'the box has platforms in it');
  assert.ok(box.body.total < 21, `filtered, got ${box.body.total}`);
  assert.equal(box.body.features.length, box.body.total);
  for (const feature of box.body.features) {
    const [lon, lat] = feature.geometry.coordinates;
    assert.ok(lon >= -94.8 && lon <= -94.6, `lon ${lon} in the box`);
    assert.ok(lat >= 26.5 && lat <= 27, `lat ${lat} in the box`);
  }
  assert.equal(box.body.sources['boem-platforms'].count, box.body.total);
  assert.equal(
    world.callsTo('boem-platforms'),
    2,
    'served from the copy in hand',
  );
});

test('a malformed bbox is a 400', async (t) => {
  captureWarnings(t);
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world));
  for (const bbox of [
    '1,2,3',
    '10,0,-10,5',
    '-95,-91,-94,27',
    '0,0,1,91',
    'a,b,c,d',
  ]) {
    const res = await request(handler, {
      url: `/layer/platforms?bbox=${bbox}`,
    });
    assert.equal(res.status, 400, bbox);
    assert.deepEqual(res.body, { error: 'bad_bbox' });
  }
  assert.equal(world.calls.length, 0, 'a bad request downloads nothing');
});

test('an unknown layer is a 404', async (t) => {
  captureWarnings(t);
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world));
  const res = await request(handler, { url: '/layer/buoyz' });
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: 'unknown_layer' });
  assert.equal(world.calls.length, 0);
});

test('non-GET methods and unknown routes are refused', async (t) => {
  captureWarnings(t);
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world));
  const post = await request(handler, {
    method: 'POST',
    url: '/layer/platforms',
  });
  assert.equal(post.status, 405);
  assert.equal(post.body.error, 'method_not_allowed');
  const nowhere = await request(handler, { url: '/layers/platforms' });
  assert.equal(nowhere.status, 404);
  assert.equal(nowhere.body.error, 'unknown_route');
});

test('a layer whose only source fails on an empty cache is a 503', async (t) => {
  const warns = captureWarnings(t);
  const world = makeWorld({ states: { 'boem-platforms': 'down' } });
  const handler = handlerOf(ocean(t, world));

  const res = await request(handler, { url: '/layer/platforms' });
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, {
    error: 'source_unavailable',
    layer: 'platforms',
    sources: {
      'boem-platforms': {
        ok: false,
        count: 0,
        fetchedAt: null,
        dataAsOf: null,
        error: 'source_unavailable',
      },
    },
  });
  assert.equal(res.body.features, undefined, 'never an empty 200');
  assert.equal(
    world.calls.length,
    1,
    'the first archive failed, so it stopped',
  );
  assert.deepEqual(warns, [
    '[byrdit-ocean] boem-platforms refresh failed (http_503)',
  ]);
});

test('a failed refresh serves the last good copy as stale', async (t) => {
  captureWarnings(t);
  let clock = T0;
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world, { clock: () => clock }));

  const first = await request(handler, { url: '/layer/platforms' });
  assert.equal(first.body.stale, false);
  assert.equal(first.body.dataAsOf, '2026-11-20', 'the zip entry date');

  world.state['boem-platforms'] = 'down';
  clock = T0 + 8 * DAY;
  const stale = await request(handler, { url: '/layer/platforms' });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.stale, true);
  assert.equal(stale.headers['X-Data-Stale'], 'true');
  assert.equal(stale.body.features.length, 21, 'no platform is lost');
  assert.equal(stale.body.fetchedAt, T0);
  assert.deepEqual(stale.body.sources['boem-platforms'], {
    ok: true,
    count: 21,
    fetchedAt: T0,
    dataAsOf: '2026-11-20',
    error: null,
  });
});

test('five concurrent requests share one refresh per source', async (t) => {
  captureWarnings(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const world = makeWorld({ gate });
  const handler = handlerOf(ocean(t, world));

  const pending = Array.from({ length: 5 }, () =>
    request(handler, { url: '/layer/platforms' }),
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  const answers = await Promise.all(pending);

  for (const answer of answers) {
    assert.equal(answer.status, 200);
    assert.equal(answer.body.features.length, 21);
  }
  assert.equal(world.callsMatching('platlocfixed'), 1);
  assert.equal(world.callsMatching('platstrufixed'), 1);
});

test('a failed source is not asked again before its retry time', async (t) => {
  captureWarnings(t);
  let clock = T0;
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world, { clock: () => clock }));

  await request(handler, { url: '/layer/platforms' });
  world.state['boem-platforms'] = 'down';
  clock = T0 + 8 * DAY;
  const stale = await request(handler, { url: '/layer/platforms' });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.stale, true);

  const asked = world.calls.length;
  for (let minute = 1; minute <= 5; minute += 1) {
    clock = T0 + 8 * DAY + minute * MINUTE;
    const res = await request(handler, { url: '/layer/platforms' });
    assert.equal(res.status, 200);
    assert.equal(res.body.stale, true);
  }
  assert.equal(world.calls.length, asked, 'no upstream call while backing off');

  clock = T0 + 8 * DAY + 16 * MINUTE;
  world.state['boem-platforms'] = 'ok';
  const back = await request(handler, { url: '/layer/platforms' });
  assert.equal(back.status, 200);
  assert.equal(back.body.stale, false);
  assert.equal(back.body.fetchedAt, clock);
  assert.equal(world.calls.length, asked + 2, 'both archives are asked again');
});

test('a refresh far smaller than the last good set is refused', async (t) => {
  const warns = captureWarnings(t);
  let clock = T0;
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world, { clock: () => clock }));

  const first = await request(handler, { url: '/layer/pipelines' });
  assert.equal(first.body.total, 3);

  world.state['boem-pipelines'] = 'shrink';
  clock = T0 + 8 * DAY;
  const refused = await request(handler, { url: '/layer/pipelines' });
  assert.equal(refused.status, 200);
  assert.equal(refused.body.total, 3, 'one segment is not three');
  assert.equal(refused.body.features.length, 3);
  assert.equal(refused.body.stale, true);
  assert.equal(refused.body.sources['boem-pipelines'].count, 3);
  assert.equal(world.callsTo('boem-pipelines'), 2, 'the refresh was attempted');
  assert.deepEqual(warns, [
    '[byrdit-ocean] boem-pipelines refresh failed (shrunk)',
  ]);
});

test('a second plugin instance serves from the disk cache without asking upstream', async (t) => {
  captureWarnings(t);
  const cacheDir = tmpCache(t);
  const world = makeWorld();
  const first = handlerOf(
    byrditOceanProxy({
      fetchImpl: world.fetchImpl,
      now: () => T0,
      cacheDir,
      sleep: async () => {},
    }),
  );
  const warm = await request(first, { url: '/layer/platforms' });
  assert.equal(warm.body.features.length, 21);
  assert.equal(world.calls.length, 2);

  const silent = [];
  const second = handlerOf(
    byrditOceanProxy({
      fetchImpl: async (url) => {
        silent.push(String(url));
        throw new Error('no upstream call allowed');
      },
      now: () => T0 + 1000,
      cacheDir,
      sleep: async () => {},
    }),
  );
  const res = await request(second, { url: '/layer/platforms' });
  assert.equal(res.status, 200);
  assert.equal(res.body.features.length, 21);
  assert.equal(res.body.stale, false);
  assert.equal(res.body.fetchedAt, T0);
  assert.deepEqual(silent, [], 'a restart does not re-download');
});

test('points: kinds filter, limit, sorted ids and the unavailable list', async (t) => {
  captureWarnings(t);
  const world = makeWorld({
    states: {
      'al-adcnr': 'down',
      'fl-fwc': 'down',
      'ms-dmr': 'down',
      'la-ldwf': 'down',
      'tx-tpwd': 'down',
    },
  });
  const handler = handlerOf(ocean(t, world));

  const res = await request(handler, {
    url: '/points?bbox=-180,-90,180,90&kinds=reef,platform&limit=2',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.unavailable,
    ['reef'],
    'the whole reef layer is out',
  );
  assert.equal(res.body.total, 21);
  assert.equal(res.body.truncated, true);
  assert.equal(res.body.points.length, 2);
  const ids = res.body.points.map((point) => point.id);
  assert.deepEqual(ids, [...ids].sort(), 'stable, sorted output');
  for (const point of res.body.points) {
    assert.equal(point.kind, 'platform');
    assert.equal(point.source, 'boem-platforms');
    assert.equal(point.depthM, null);
    assert.equal(point.dataAsOf, '2026-11-20');
    assert.ok(Number.isFinite(point.lat) && Number.isFinite(point.lon));
    assert.ok(typeof point.name === 'string' && point.name.length > 0);
  }
});

test('points: reef depth comes from published feet', async (t) => {
  captureWarnings(t);
  const world = makeWorld({
    states: {
      'fl-fwc': 'down',
      'ms-dmr': 'down',
      'la-ldwf': 'down',
      'tx-tpwd': 'down',
    },
  });
  const handler = handlerOf(ocean(t, world));

  const res = await request(handler, {
    url: '/points?bbox=-180,-90,180,90&kinds=reef',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.unavailable, []);
  assert.deepEqual(
    res.body.points.map((point) => point.id),
    ['al-adcnr:al-4', 'al-adcnr:al-5'],
  );
  const battles = res.body.points.find((point) => point.id === 'al-adcnr:al-4');
  assert.equal(battles.kind, 'reef');
  assert.equal(battles.source, 'al-adcnr');
  assert.equal(battles.name, 'Battles Wharf Reef');
  assert.equal(battles.depthM, 1.5, '5 ft published, one decimal in metres');
});

test('points: the bbox is required', async (t) => {
  captureWarnings(t);
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world));
  const res = await request(handler, { url: '/points?kinds=reef' });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'bad_bbox' });
  assert.equal(world.calls.length, 0);
});

test('buoys: live observations, the station names and the three-hour limit', async (t) => {
  captureWarnings(t);
  let clock = T0;
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world, { clock: () => clock }));

  const res = await request(handler, {
    url: '/layer/buoys?bbox=-88.5,29.5,-87,30.5',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.total, 1, 'only 42012 is in that box');
  assert.equal(res.body.dataAsOf, '2026-11-29');
  const buoy = res.body.features[0];
  assert.equal(buoy.id, 'noaa-ndbc:42012');
  assert.equal(buoy.properties.name, 'Orange Beach (42012)');
  assert.equal(buoy.properties.kind, 'Weather buoy');
  assert.equal(buoy.properties.wind, '170° at 8 kt, gusts 10 kt');
  assert.equal(buoy.properties.waterTemp, '70.5 °F (21.4 °C)');
  assert.equal(buoy.properties.observed, '2026-11-29 01:20 UTC');
  assert.equal(buoy.properties.__gevObservedMs, Date.UTC(2026, 10, 29, 1, 20));
  assert.equal(buoy.properties.__gevKind, 'buoy');
  assert.equal(
    world.callsMatching('activestations.xml'),
    1,
    'names fetched once',
  );

  clock = T0 + 5 * MINUTE;
  const cached = await request(handler, {
    url: '/layer/buoys?bbox=-88.5,29.5,-87,30.5',
  });
  assert.equal(cached.body.total, 1);
  assert.equal(cached.body.stale, false);
  assert.equal(
    world.callsMatching('latest_obs.txt'),
    1,
    'observations are cached',
  );

  // Past three hours the observations are no longer live weather.
  world.state['noaa-ndbc'] = 'down';
  clock = T0 + 4 * HOUR;
  const expired = await request(handler, { url: '/layer/buoys' });
  assert.equal(expired.status, 503);
  assert.equal(expired.body.error, 'source_unavailable');
});

test('the card facts come first, in order, with the data date inside the first eight', async (t) => {
  captureWarnings(t);
  const world = makeWorld();
  const handler = handlerOf(ocean(t, world));
  const expected = {
    wrecks: [
      'name',
      'kind',
      'depth',
      'category',
      'waterLevel',
      'dataAsOf',
      'dataFrom',
      'note',
      'sourceDate',
    ],
    platforms: [
      'name',
      'kind',
      'status',
      'structureType',
      'installed',
      'dataAsOf',
      'dataFrom',
      'block',
      'complexId',
    ],
    pipelines: [
      'name',
      'kind',
      'status',
      'product',
      'size',
      'dataAsOf',
      'dataFrom',
      'operator',
      'segment',
    ],
    reefs: [
      'name',
      'kind',
      'depth',
      'material',
      'deployed',
      'established',
      'dataAsOf',
      'dataFrom',
    ],
    buoys: [
      'name',
      'kind',
      'wind',
      'waves',
      'dominantPeriod',
      'waterTemp',
      'observed',
      'dataFrom',
      'waveDirection',
      'averagePeriod',
      'airTemp',
      'pressureHpa',
      'dataAsOf',
    ],
  };

  for (const [layer, order] of Object.entries(expected)) {
    const res = await request(handler, { url: `/layer/${layer}` });
    assert.equal(res.status, 200, layer);
    assert.ok(res.body.features.length > 0, `${layer} served features`);
    // The record carrying the most facts: the order every record keeps.
    const feature = res.body.features.reduce((best, next) =>
      Object.keys(next.properties).length > Object.keys(best.properties).length
        ? next
        : best,
    );
    const keys = Object.keys(feature.properties);
    const plain = keys.filter((key) => !key.startsWith('__gev'));
    const gev = keys.filter((key) => key.startsWith('__gev'));
    assert.deepEqual(
      keys.slice(0, plain.length),
      plain,
      `${layer}: __gev last`,
    );
    assert.equal(
      gev.length,
      keys.length - plain.length,
      `${layer}: __gev count`,
    );

    // The listed facts appear in the listed order, all before any other plain
    // key, and the data date is one of the eight the card can show.
    const facts = plain.filter((key) => order.includes(key));
    assert.deepEqual(
      facts,
      order.filter((key) => facts.includes(key)),
    );
    const extras = plain.filter((key) => !order.includes(key));
    assert.deepEqual(
      plain.slice(facts.length),
      extras,
      `${layer}: extras last`,
    );
    // The card shows the first eight facts of that order. The data date must be
    // one of them; buoys are the exception the brief keeps — they carry the
    // observation time inside the window and the data date after it.
    const shownFacts = facts.slice(0, 8);
    assert.ok(shownFacts.includes('dataFrom'), `${layer}: dataFrom is shown`);
    assert.ok(shownFacts.includes('name'), `${layer}: name is shown`);
    if (layer !== 'buoys')
      assert.ok(shownFacts.includes('dataAsOf'), `${layer}: dataAsOf is shown`);
    else assert.ok(facts.includes('dataAsOf'), 'buoys carry the data date too');

    if (layer === 'wrecks') {
      // A chart cell name is not a card fact: it moves to the hidden values.
      for (const served of res.body.features) {
        assert.equal(served.properties.chart, undefined, 'no plain chart fact');
      }
      assert.ok(
        res.body.features.some(
          (served) => served.properties.__gevChart !== undefined,
        ),
        'the chart cell is still carried, hidden',
      );
    }
  }
});

test('no upstream body, URL or exception text reaches a response or the log', async (t) => {
  const warns = captureWarnings(t);

  const secret = makeWorld({ states: { 'boem-platforms': 'secret' } });
  const secretHandler = handlerOf(ocean(t, secret));
  const answered = await request(secretHandler, { url: '/layer/platforms' });
  assert.equal(answered.status, 503);
  assert.ok(answered.raw.length > 0);
  assert.ok(!answered.raw.includes('SECRET-TOKEN-123'), 'no upstream body');
  assert.ok(!answered.raw.includes('user:pass@'), 'no upstream URL');

  const thrown = makeWorld({ states: { 'boem-platforms': 'throw' } });
  const thrownHandler = handlerOf(ocean(t, thrown));
  const failed = await request(thrownHandler, { url: '/layer/platforms' });
  assert.equal(failed.status, 503);
  assert.ok(!failed.raw.includes('SECRET-TOKEN-123'));
  assert.ok(!failed.raw.includes('user:pass@'));

  for (const line of warns) {
    assert.ok(!line.includes('SECRET-TOKEN-123'), line);
    assert.ok(!line.includes('user:pass@'), line);
    assert.match(
      line,
      /^\[byrdit-ocean\] [a-z0-9-]+ refresh failed \((http_\d{3}|timeout|network|invalid_payload|shrunk)\)$/,
    );
  }
  assert.deepEqual(warns, [
    '[byrdit-ocean] boem-platforms refresh failed (http_500)',
    '[byrdit-ocean] boem-platforms refresh failed (network)',
  ]);
});

// ------------------------------------------------- paging guards and cold start

/** A full pipeline page of `size` segments whose ids start at `first`. */
function pipelinePage(first, size, flag) {
  const segment = fixtureJson('boem-pipelines.json').features[0];
  return {
    type: 'FeatureCollection',
    features: Array.from({ length: size }, (_, index) => ({
      ...segment,
      id: first + index,
      properties: { ...segment.properties, SEGMENT_NUM: first + index },
    })),
    ...(flag === undefined
      ? {}
      : { properties: { exceededTransferLimit: flag } }),
  };
}

test('a publisher that ignores the offset fails the refresh instead of paging for ever', async (t) => {
  const warns = captureWarnings(t);
  // Every page is the same full page: the second one repeats the first id.
  const world = makeWorld({
    payloadFor: (href, source) =>
      source === 'boem-pipelines'
        ? Response.json(pipelinePage(1, 2000))
        : defaultPayload(href),
  });
  const handler = handlerOf(ocean(t, world));
  const res = await request(handler, { url: '/layer/pipelines' });
  assert.equal(res.status, 503);
  assert.equal(world.callsTo('boem-pipelines'), 2, 'stopped at the repeat');
  assert.deepEqual(warns, [
    '[byrdit-ocean] boem-pipelines refresh failed (invalid_payload)',
  ]);
});

test('a publisher that never says it is done stops at the page cap', async (t) => {
  const warns = captureWarnings(t);
  let next = 0;
  const world = makeWorld({
    payloadFor: (href, source) => {
      if (source !== 'boem-pipelines') return defaultPayload(href);
      next += 2000;
      return Response.json(pipelinePage(next, 2000, true));
    },
  });
  const handler = handlerOf(ocean(t, world));
  const res = await request(handler, { url: '/layer/pipelines' });
  assert.equal(res.status, 503);
  assert.equal(world.callsTo('boem-pipelines'), 40, 'the pipeline page cap');
  assert.deepEqual(warns, [
    '[byrdit-ocean] boem-pipelines refresh failed (invalid_payload)',
  ]);
});

test('a full GeoJSON page flagged as the last one ends the paging', async (t) => {
  captureWarnings(t);
  const world = makeWorld({
    payloadFor: (href, source) =>
      source === 'boem-pipelines'
        ? Response.json(pipelinePage(1, 2000, false))
        : defaultPayload(href),
  });
  const handler = handlerOf(ocean(t, world));
  const res = await request(handler, { url: '/layer/pipelines' });
  assert.equal(res.status, 200);
  assert.equal(world.callsTo('boem-pipelines'), 1);
  assert.equal(res.body.total, 2000);
});

test('Alabama is read in 1000-id ranges until a range is empty', async (t) => {
  captureWarnings(t);
  const reefs = fixtureJson('al-reefs.json');
  const world = makeWorld({
    payloadFor: (href, source) => {
      if (source !== 'al-adcnr') return defaultPayload(href);
      // Rows in the first two ranges, nothing from the third on.
      if (href.includes(encodeURIComponent(alabamaRange(0))))
        return Response.json(reefs);
      if (href.includes(encodeURIComponent(alabamaRange(1))))
        return Response.json(reefs);
      return Response.json(EMPTY_FC);
    },
  });
  const handler = handlerOf(ocean(t, world));
  const res = await request(handler, { url: '/layer/reefs' });
  assert.equal(res.status, 200);
  assert.equal(world.callsTo('al-adcnr'), 3, 'two ranges with rows, one empty');
  assert.equal(alabamaRange(0), 'FID<1000');
  assert.equal(alabamaRange(2), 'FID>=2000 AND FID<3000');
});

test('a cold request waits longer, then says the source is still loading', async (t) => {
  captureWarnings(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const world = makeWorld({ gate });
  const handler = handlerOf(ocean(t, world, { waitMs: 10, coldWaitMs: 200 }));
  const started = Date.now();
  const cold = await request(handler, { url: '/layer/platforms' });
  const waited = Date.now() - started;
  assert.ok(
    waited >= 150,
    `waited the cold cap (${waited} ms), not the short one`,
  );
  assert.equal(cold.status, 503);
  assert.equal(cold.body.error, 'source_warming');
  assert.equal(cold.body.sources['boem-platforms'].error, 'source_warming');
  assert.equal(cold.headers['Retry-After'], '30');
  release();
  // The same refresh lands; the next request is served from it.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const warm = await request(handler, { url: '/layer/platforms' });
  assert.equal(warm.status, 200);
  assert.equal(warm.body.total, 21);
  assert.equal(world.callsTo('boem-platforms'), 2, 'one refresh, two archives');
});

test('a BOEM archive that inflates past the cap is an invalid payload', async (t) => {
  const warns = captureWarnings(t);
  const huge = '0'.repeat(65 * 1024 * 1024);
  const bomb = zipOf(huge);
  const world = makeWorld({
    payloadFor: (href) =>
      href.includes('platlocfixed.zip')
        ? new Response(bomb)
        : defaultPayload(href),
  });
  const handler = handlerOf(ocean(t, world));
  const res = await request(handler, { url: '/layer/platforms' });
  assert.equal(res.status, 503);
  assert.deepEqual(warns, [
    '[byrdit-ocean] boem-platforms refresh failed (invalid_payload)',
  ]);
});

test('the plugin fills its cache shortly after start only when asked to', async (t) => {
  captureWarnings(t);
  const quiet = makeWorld();
  handlerOf(ocean(t, quiet));
  const busy = makeWorld();
  const plugin = byrditOceanProxy({
    fetchImpl: busy.fetchImpl,
    now: () => T0,
    cacheDir: tmpCache(t),
    sleep: async () => {},
    prewarm: true,
    prewarmDelayMs: 0,
  });
  handlerOf(plugin);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(quiet.calls.length, 0, 'no prewarm unless asked');
  assert.ok(busy.callsTo('boem-platforms') >= 1, 'prewarm asked BOEM');
  assert.ok(busy.callsTo('noaa-ndbc') >= 1, 'prewarm asked NDBC');
});
