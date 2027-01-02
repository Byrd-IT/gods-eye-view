// A block that loaded is kept in memory (overlays and naip only) and served
// again while it is under 24 h old, so a cold manifest read on S1 - one that
// outlasts the compose budget - no longer takes the overlays (and their tile
// routes) away from a browser that already had them. The failing load also
// starts ONE slow reload in the background. Terrain, imagery and buildings
// keep their behaviour: a failed load is simply unavailable.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  basemapPlugins,
  basemapSettingsFromEnv,
  createBasemapHandler,
} from './proxy.js';
import { NAIP_PUBLISH } from './fixtures/naip.mjs';

const TERRAIN_CONFIG = {
  version: 'mh0.0.13-wm20261011',
  terrain: { minzoom: 0, maxzoom: 14 },
};
const OVERLAYS_MANIFEST = {
  schema: 1,
  layers: [
    {
      id: 'ranch-ortho-2026',
      name: 'Ranch ortho 2026',
      kind: 'overlay-raster',
      format: 'webp',
      archive: 'ranch/ortho-2026',
      minzoom: 10,
      maxzoom: 18,
      bounds: [-95.7, 32.6, -95.6, 32.7],
      status: 'live',
    },
  ],
};

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

const json = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A fake upstream: no test touches the network. `steps` is one behaviour per
 * manifest request (the last one repeats): 'ok', 'fail', a {delayMs} answer,
 * or 'hang' - a request that only ends when its own attempt times out, which
 * is what a real fetch does.
 */
function fakeUpstreams({ terrain = ['ok'], overlays = ['ok'], naip = ['ok'] }) {
  const state = {
    steps: { terrain: [...terrain], overlays: [...overlays], naip: [...naip] },
    calls: [],
  };
  const next = (kind) => {
    const steps = state.steps[kind];
    return steps.length > 1 ? steps.shift() : steps[0];
  };
  const answer = async (step, init, body) => {
    if (step === 'ok') return json(body);
    if (step === 'fail') return new Response('down', { status: 500 });
    if (step === 'hang')
      return new Promise((_, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error('aborted')),
          { once: true },
        );
      });
    if (step?.delayMs) {
      // A slow answer that still honours its attempt's timeout, like fetch.
      return Promise.race([
        sleep(step.delayMs).then(() => json(body)),
        new Promise((_, reject) =>
          init?.signal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          ),
        ),
      ]);
    }
    throw new Error(`unknown step ${step}`);
  };
  state.fetchImpl = async (url, init = {}) => {
    state.calls.push(url);
    if (url === 'http://edge/config.json')
      return answer(next('terrain'), init, TERRAIN_CONFIG);
    if (url === 'http://s1/m2/overlays.json')
      return answer(next('overlays'), init, OVERLAYS_MANIFEST);
    if (url === 'http://s1/naip/config.json')
      return answer(next('naip'), init, NAIP_PUBLISH);
    // Every tile server answers with a body.
    return new Response('TILE', {
      status: 200,
      headers: { 'content-type': 'image/webp' },
    });
  };
  return state;
}

/** Settings with only the block under test on offer. */
function settings(extra = {}) {
  return {
    timeoutMs: 2_000,
    configAttemptMs: 50,
    switch: basemapSettingsFromEnv({}).switch,
    terrainUrls: [],
    imageryUrls: [],
    imageryConfig: [],
    buildingsUrls: [],
    naip: false,
    naipConfig: [],
    naipUrls: [],
    hiresUrls: [],
    overlays: false,
    overlaysConfig: [],
    odm3dUrls: [],
    ...extra,
  };
}

const overlaysSettings = (extra = {}) =>
  settings({
    overlays: true,
    overlaysConfig: ['http://s1/m2/overlays.json'],
    hiresUrls: ['http://hires'],
    ...extra,
  });

const naipSettings = (extra = {}) =>
  settings({
    naip: true,
    naipConfig: ['http://s1/naip/config.json'],
    naipUrls: ['http://naip'],
    hiresUrls: ['http://hires'],
    ...extra,
  });

async function gev(conf, up, deps = {}) {
  const handler = createBasemapHandler(conf, {
    log: () => {},
    fetchImpl: up.fetchImpl,
    ...deps,
  });
  return listen((req, res) => handler(req, res, () => res.end('next')));
}

test('overlays: a failing load after the cache TTL still serves the block and its tile routes', async () => {
  const up = fakeUpstreams({ overlays: ['ok', 'fail'] });
  let clock = 1_000_000;
  const front = await gev(overlaysSettings(), up, { now: () => clock });
  const config = async () =>
    (await fetch(`${front.url}/basemap/config.json`)).json();
  const tile = () =>
    fetch(`${front.url}/basemap/overlay/ranch-ortho-2026/12/1/1.webp`);
  try {
    let body = await config();
    assert.equal(body.overlays.available, true, 'first load offers overlays');
    assert.equal((await tile()).status, 200);

    clock += 61_000; // past the 60 s block cache: the manifest is asked again
    body = await config();
    assert.equal(body.overlays.available, true, 'last good overlays served');
    assert.equal(body.overlays.layers[0].id, 'ranch-ortho-2026');
    const res = await tile();
    assert.equal(res.status, 200, 'the tile routes are still populated');
    assert.equal(await res.text(), 'TILE');
  } finally {
    await front.close();
  }
});

test('naip: the same last good value keeps the NAIP tile routes alive', async () => {
  const up = fakeUpstreams({ naip: ['ok', 'fail'] });
  let clock = 2_000_000;
  const front = await gev(naipSettings(), up, { now: () => clock });
  try {
    let body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.naip.available, true);
    const first = await fetch(`${front.url}/basemap/naip/2024/12/1/1.webp`);
    assert.equal(first.status, 200);
    clock += 61_000;
    body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.naip.available, true, 'last good naip block served');
    const res = await fetch(`${front.url}/basemap/naip/2024/12/1/1.webp`);
    assert.equal(res.status, 200, 'the NAIP tile route is still populated');
  } finally {
    await front.close();
  }
});

test('cold start: a hung manifest starts the slow reload; the next config has overlays', async () => {
  const up = fakeUpstreams({ overlays: ['hang', 'ok'] });
  let clock = 3_000_000;
  const front = await gev(overlaysSettings(), up, { now: () => clock });
  try {
    let body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.overlays.available, false, 'nothing to fall back on yet');
    // The slow reload (not awaited by that request) has already answered.
    await sleep(20);
    clock += 11_000; // past the 10 s cache of an unavailable block
    body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.overlays.available, true);
    assert.ok(
      up.calls.filter((url) => url.endsWith('/overlays.json')).length >= 3,
      'the hung attempt, the slow reload, then the retry',
    );
  } finally {
    await front.close();
  }
});

test('the slow reload is not capped by settings.timeoutMs', async () => {
  // The fast attempt times out at 20 ms; the slow one answers after 120 ms.
  const up = fakeUpstreams({ overlays: ['hang', { delayMs: 120 }] });
  let clock = 4_000_000;
  const front = await gev(
    overlaysSettings({ timeoutMs: 20, configAttemptMs: 20 }),
    up,
    { now: () => clock },
  );
  try {
    const body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.overlays.available, false);
    await sleep(200); // the slow reload has answered by now
    clock += 11_000;
    const next = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(
      next.overlays.available,
      true,
      'the slow attempt outlived settings.timeoutMs',
    );
  } finally {
    await front.close();
  }
});

test('a last good value older than 24 h is dropped', async () => {
  const up = fakeUpstreams({ overlays: ['ok', 'fail'] });
  let clock = 5_000_000;
  const front = await gev(overlaysSettings(), up, { now: () => clock });
  try {
    let body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.overlays.available, true);
    clock += 61_000; // an hour old, still good
    body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.overlays.available, true, 'an hour-old value is kept');
    clock += DAY; // more than a day old when the next load fails
    body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.overlays.available, false, 'a day-old value is dropped');
    const res = await fetch(
      `${front.url}/basemap/overlay/ranch-ortho-2026/12/1/1.webp`,
    );
    assert.equal(res.status, 404, 'and its routes with it');
  } finally {
    await front.close();
  }
});

test('terrain (and the other blocks) do not keep a last good value', async () => {
  const up = fakeUpstreams({
    terrain: ['ok', 'fail'],
    overlays: ['ok', 'fail'],
  });
  let clock = 6_000_000;
  const front = await gev(
    overlaysSettings({ terrainUrls: ['http://edge'] }),
    up,
    { now: () => clock },
  );
  try {
    let body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.terrain.available, true);
    assert.equal(body.overlays.available, true);
    clock += 61_000;
    body = await (await fetch(`${front.url}/basemap/config.json`)).json();
    assert.equal(body.terrain.available, false, 'terrain is unchanged: gone');
    assert.equal(body.overlays.available, true, 'overlays are kept');
  } finally {
    await front.close();
  }
});

test('the config is warmed when the server starts, before any request', async () => {
  for (const hook of ['configureServer', 'configurePreviewServer']) {
    const seen = [];
    const [plugin] = basemapPlugins({
      env: {
        GEV_BASEMAP: '1',
        GEV_BASEMAP_TERRAIN_URLS: 'http://terrain.invalid',
      },
      fetchImpl: async (url) => {
        seen.push(String(url));
        throw new Error('offline');
      },
      log: () => {},
    });
    plugin[hook]({ middlewares: { use() {} } });
    await sleep(20);
    assert.deepEqual(seen, ['http://terrain.invalid/config.json'], hook);
  }
});
