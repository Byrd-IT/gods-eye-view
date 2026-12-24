import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  loadAustinSourcesFromOpenData,
  resetAustinLastGoodForTests,
} from './sources.js';
import { DEFAULT_AUSTIN_ROWS_URL } from './constants.js';
import { extractAustinCoords } from './normalize.js';

/** Rows shaped like the live /resource/b4k4-adkb.json payload (saved 2026-12-24). */
const keyed = (id, name, lon, lat, status = 'TURNED_ON') => ({
  camera_id: String(id),
  location_name: name,
  camera_status: status,
  camera_mfg: 'Wisenet',
  atd_location_id: `LOC16-00${id}`,
  signal_eng_area: 'SOUTH',
  council_district: '5',
  jurisdiction_label: 'AUSTIN FULL PURPOSE',
  location_type: 'ROADWAY',
  screenshot_address: `https://cctv.austinmobility.io/image/${id}.jpg`,
  id: `582a419d5e304c982be5c4${id}`,
  location: { type: 'Point', coordinates: [lon, lat] },
  ':@computed_region_8spj_utxs': '5',
});
const SAMPLE = [
  keyed(229, ' BEN WHITE BLVD SVRD / LAMAR BLVD SVRD', -97.796661, 30.233683),
  keyed(232, ' DUVAL RD / JOLLYVILLE RD', -97.75, 30.4),
  keyed(300, ' PLANNED / NOT BUILT', -97.74, 30.27, 'DESIRED'),
  keyed(301, ' TAKEN DOWN', -97.74, 30.28, 'REMOVED'),
  keyed(302, ' FAR AWAY (DALLAS)', -96.8, 32.78),
];

const realFetch = globalThis.fetch;
const realWarn = console.warn;
const realLog = console.log;
const saved = {
  url: process.env.CCTV_AUSTIN_ROWS_URL,
  max: process.env.CCTV_AUSTIN_MAX_SOURCES,
};
let urls = [];
let warnings = [];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const gone = () =>
  json(
    {
      code: 'feature_deprecated',
      deprecatedAt: 1791331200,
      sunsetAt: 1797897600,
    },
    410,
  );

beforeEach(() => {
  resetAustinLastGoodForTests();
  delete process.env.CCTV_AUSTIN_ROWS_URL;
  delete process.env.CCTV_AUSTIN_MAX_SOURCES;
  urls = [];
  warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  console.log = () => {};
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  console.log = realLog;
  for (const [key, name] of [
    ['url', 'CCTV_AUSTIN_ROWS_URL'],
    ['max', 'CCTV_AUSTIN_MAX_SOURCES'],
  ]) {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }
});

test('the default Austin endpoint is the keyed /resource/ JSON, not rows.json', () => {
  assert.equal(
    DEFAULT_AUSTIN_ROWS_URL,
    'https://data.austintexas.gov/resource/b4k4-adkb.json',
  );
  assert.ok(!DEFAULT_AUSTIN_ROWS_URL.includes('rows.json'));
});

test('GeoJSON Point locations give lat/lon (coordinates are [lon, lat])', () => {
  assert.deepEqual(
    extractAustinCoords({
      location: { type: 'Point', coordinates: [-97.796661, 30.233683] },
    }),
    { lat: 30.233683, lon: -97.796661 },
  );
});

test('keyed /resource/ rows become Austin cameras; only TURNED_ON, in-area rows stay', async () => {
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return json(SAMPLE);
  };
  const cameras = await loadAustinSourcesFromOpenData();
  assert.deepEqual(cameras.map((c) => c.id).sort(), ['229', '232']);
  const c = cameras.find((x) => x.id === '229');
  assert.equal(c.name.trim(), 'BEN WHITE BLVD SVRD / LAMAR BLVD SVRD');
  assert.equal(c.lat, 30.233683);
  assert.equal(c.lon, -97.796661);
  assert.equal(c.cityId, 'austin');
  assert.equal(c.feedType, 'image');
  assert.equal(c.sourceKind, 'austin-open-data');
  assert.equal(c.url, 'https://cctv.austinmobility.io/image/229.jpg');
  assert.equal(c.snapshotUrl, c.url);
  // One request, against /resource/, with a page size and a stable order.
  assert.equal(urls.length, 1);
  const u = new URL(urls[0]);
  assert.equal(u.pathname, '/resource/b4k4-adkb.json');
  assert.equal(u.searchParams.get('$limit'), '5000');
  assert.equal(u.searchParams.get('$offset'), '0');
  assert.ok(u.searchParams.get('$order'));
});

test('a dataset larger than one page is read with $offset until a short page', async () => {
  process.env.CCTV_AUSTIN_ROWS_URL =
    'https://data.austintexas.gov/resource/b4k4-adkb.json?$limit=2';
  const all = [1, 2, 3, 4, 5].map((i) =>
    keyed(400 + i, ` ST ${i} / AVE ${i}`, -97.74 - i / 1000, 30.27),
  );
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const offset = Number(new URL(url).searchParams.get('$offset'));
    return json(all.slice(offset, offset + 2));
  };
  const cameras = await loadAustinSourcesFromOpenData();
  assert.equal(cameras.length, 5);
  assert.deepEqual(
    urls.map((u) => new URL(u).searchParams.get('$offset')),
    ['0', '2', '4'],
  );
});

test('CCTV_AUSTIN_MAX_SOURCES still caps the pack (nearest downtown first)', async () => {
  process.env.CCTV_AUSTIN_MAX_SOURCES = '8';
  const many = Array.from({ length: 20 }, (_, i) =>
    keyed(500 + i, ` ST ${i} / AVE ${i}`, -97.7431 - i / 1000, 30.2672),
  );
  globalThis.fetch = async () => json(many);
  const cameras = await loadAustinSourcesFromOpenData();
  assert.equal(cameras.length, 8);
  assert.equal(cameras[0].id, '500');
});

test('a 410 keeps the last good list', async () => {
  globalThis.fetch = async () => json(SAMPLE);
  const first = await loadAustinSourcesFromOpenData();
  assert.equal(first.length, 2);

  globalThis.fetch = async () => gone();
  const second = await loadAustinSourcesFromOpenData();
  assert.deepEqual(
    second.map((c) => c.id),
    first.map((c) => c.id),
  );
  assert.ok(
    warnings.some((w) => w.includes('download failed') && w.includes('410')),
  );
  assert.ok(warnings.some((w) => w.includes('last-good')));
});

test('a 410 with nothing loaded yet gives an empty list, never a throw', async () => {
  globalThis.fetch = async () => gone();
  assert.deepEqual(await loadAustinSourcesFromOpenData(), []);
});

test('a network error and a failed second page keep the last good list, not a partial one', async () => {
  globalThis.fetch = async () => json(SAMPLE);
  const first = await loadAustinSourcesFromOpenData();

  globalThis.fetch = async () => {
    throw new Error('connect ECONNREFUSED');
  };
  assert.equal((await loadAustinSourcesFromOpenData()).length, first.length);

  process.env.CCTV_AUSTIN_ROWS_URL =
    'https://data.austintexas.gov/resource/b4k4-adkb.json?$limit=2';
  globalThis.fetch = async (url) =>
    Number(new URL(url).searchParams.get('$offset')) === 0
      ? json([
          keyed(601, ' A / B', -97.74, 30.27),
          keyed(602, ' C / D', -97.75, 30.27),
        ])
      : gone();
  const afterPartial = await loadAustinSourcesFromOpenData();
  assert.deepEqual(
    afterPartial.map((c) => c.id),
    first.map((c) => c.id),
  );
});

test('an empty 200 does not wipe the last good list', async () => {
  globalThis.fetch = async () => json(SAMPLE);
  await loadAustinSourcesFromOpenData();
  globalThis.fetch = async () => json([]);
  assert.equal((await loadAustinSourcesFromOpenData()).length, 2);
});

test('a custom URL still on the legacy rows.json shape keeps parsing', async () => {
  process.env.CCTV_AUSTIN_ROWS_URL = 'https://example.test/legacy/rows.json';
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return json({
      meta: {
        view: {
          columns: [
            { fieldName: 'camera_id' },
            { fieldName: 'camera_status' },
            { fieldName: 'location_name' },
            { fieldName: 'location' },
          ],
        },
      },
      data: [['700', 'TURNED_ON', 'LEGACY / ST', 'POINT (-97.74 30.27)']],
    });
  };
  const cameras = await loadAustinSourcesFromOpenData();
  assert.deepEqual(
    cameras.map((c) => c.id),
    ['700'],
  );
  assert.equal(urls.length, 1);
  assert.equal(urls[0], 'https://example.test/legacy/rows.json');
});

test('failure logs never carry URL userinfo, an api key or a bearer token', async () => {
  process.env.CCTV_AUSTIN_ROWS_URL =
    'https://user:SYNTHPASS9Zq@data.austintexas.gov/resource/x.json?api_key=SYNTHKEY7Wm';
  globalThis.fetch = async () =>
    new Response('{"err":"bad Bearer SYNTHBEARER5Tx"}', { status: 500 });
  await loadAustinSourcesFromOpenData();
  globalThis.fetch = async () => {
    throw new Error('boom https://user:SYNTHPASS9Zq@h/?api_key=SYNTHKEY7Wm');
  };
  await loadAustinSourcesFromOpenData();
  assert.ok(warnings.length >= 2);
  assert.ok(!warnings.join('\n').includes('SYNTH'));
});

test('every page shares ONE deadline, so a stalled refresh is bounded once', async () => {
  process.env.CCTV_AUSTIN_ROWS_URL =
    'https://data.austintexas.gov/resource/b4k4-adkb.json?$limit=2';
  const signals = [];
  globalThis.fetch = async (url, init) => {
    signals.push(init.signal);
    const offset = Number(new URL(url).searchParams.get('$offset'));
    return offset < 4
      ? json(
          [0, 1].map((i) =>
            keyed(800 + offset + i, ` S ${offset + i} / A`, -97.74, 30.27),
          ),
        )
      : json([]);
  };
  await loadAustinSourcesFromOpenData();
  assert.ok(signals.length >= 3);
  assert.ok(signals.every((signal) => signal === signals[0]));
  assert.ok(signals[0] instanceof AbortSignal);
});

test('a download that never reaches a short page is incomplete: last good list kept', async () => {
  globalThis.fetch = async () => json(SAMPLE);
  const first = await loadAustinSourcesFromOpenData();

  process.env.CCTV_AUSTIN_ROWS_URL =
    'https://data.austintexas.gov/resource/b4k4-adkb.json?$limit=1';
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return json([keyed(900 + calls, ` S ${calls} / A`, -97.74, 30.27)]);
  };
  const after = await loadAustinSourcesFromOpenData();
  assert.equal(calls, 20);
  assert.deepEqual(
    after.map((c) => c.id),
    first.map((c) => c.id),
  );
  assert.ok(warnings.some((w) => w.includes('incomplete')));
});

test('an empty answer with nothing to fall back to is still logged', async () => {
  globalThis.fetch = async () => json([]);
  assert.deepEqual(await loadAustinSourcesFromOpenData(), []);
  assert.ok(warnings.some((w) => w.includes('returned no records')));
});

test('the returned list is not the cached fallback (caller edits do not stick)', async () => {
  globalThis.fetch = async () => json(SAMPLE);
  const first = await loadAustinSourcesFromOpenData();
  first.length = 0;
  globalThis.fetch = async () => gone();
  assert.equal((await loadAustinSourcesFromOpenData()).length, 2);
});
