// Byrd-IT: ocean point layers — viewport loads, zoom-in guidance, the
// "source unavailable" row text, the data date stamp, and the buoy refresh.
import '../../render/cesium/unbound.js';
import { fakeInput } from '../../input/testDoubles.mjs';
import { bindFakeCesiumCamera } from '../../testSupport/fakeCameraPort.mjs';
import { fakeDrawPort } from '../../testSupport/fakeDrawPort.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as Cesium from 'cesium';
import {
  BUOY_REFRESH_MS,
  OCEAN_BASE,
  OCEAN_LAYERS,
  SETTLE_MS,
  SOURCE_UNAVAILABLE,
  SOURCE_WARMING,
  WARMING_RETRY_MS,
  createOceanLayers,
  layerUrl,
  roundBox,
  sourceTextFor,
  tooWide,
  viewChangedEnough,
} from './oceanLayers.js';

const WRECKS_URL = `${OCEAN_BASE}/layer/wrecks`;
const SHIPWRECKS_URL = '/api/shipwrecks';

/** A 200 JSON response. */
const ok = (body) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(body),
});
/** A failed JSON response. */
const failed = (status, body = {}) => ({
  ok: false,
  status,
  text: async () => JSON.stringify(body),
});

/** A fetch double that records every URL and answers through `handler`. */
function recordingFetch(log, handler) {
  return async (url, init) => {
    log.push(url);
    return handler(url, init);
  };
}

const layerUrls = (log, route) =>
  log.filter((url) => url.includes(`/layer/${route}`));

/** A GeoJSON FeatureCollection body as the route sends it. */
function collection(layer, features, extra = {}) {
  return {
    layer,
    fetchedAt: 1767225600000,
    dataAsOf: '2026-01-02',
    stale: false,
    sources: {
      [`${layer}-source`]: {
        ok: true,
        count: features.length,
        fetchedAt: 1767225600000,
        dataAsOf: '2026-01-02',
        error: null,
      },
    },
    total: features.length,
    truncated: false,
    type: 'FeatureCollection',
    features,
    ...extra,
  };
}

// Polygons, not Points: Cesium's Point pins need a DOM canvas the node test
// env lacks (same workaround as src/byrdit/usgsWater.test.mjs). Anchoring and
// loading behave the same.
const polygon = (id, lon, lat) => ({
  type: 'Feature',
  id,
  geometry: {
    type: 'Polygon',
    coordinates: [
      [
        [lon, lat],
        [lon + 0.01, lat],
        [lon + 0.01, lat + 0.01],
        [lon, lat + 0.01],
        [lon, lat],
      ],
    ],
  },
  properties: { name: id, kind: 'Wreck', __gevKind: 'wreck' },
});

function services() {
  return {
    overlayHost: { clearSource() {}, setEntries() {}, setVisible() {} },
    registerEntityContext() {},
    selectEntityContext() {},
    clearSelectedEntityContextForLayer() {},
    removeEntityContextsForLayer() {},
    governorRequestRender() {},
  };
}

/** Minimal Cesium-viewer stand-in whose view rectangle the test controls. */
function fakeViewer(boxRef) {
  const moveEnd = new Cesium.Event();
  const sources = [];
  const viewer = {
    moveEnd,
    sources,
    camera: {
      moveEnd,
      computeViewRectangle: () =>
        boxRef.box
          ? Cesium.Rectangle.fromDegrees(
              boxRef.box.west,
              boxRef.box.south,
              boxRef.box.east,
              boxRef.box.north,
            )
          : undefined,
      positionWC: new Cesium.Cartesian3(0, 0, 1e7),
      positionCartographic: { height: 1e6 },
      flyTo() {},
    },
    scene: {
      globe: { ellipsoid: Cesium.Ellipsoid.WGS84 },
      preRender: new Cesium.Event(),
      requestRender() {},
      canvas: { clientWidth: 800, clientHeight: 600 },
      screenSpaceCameraController: {},
    },
    dataSources: {
      add: async (source) => {
        sources.push(source);
        return source;
      },
      remove: (source) => {
        const index = sources.indexOf(source);
        if (index >= 0) sources.splice(index, 1);
        return true;
      },
    },
  };
  // The renderer over this fake, as the application binds it: the camera
  // port reads the fake camera and hears the fake's own moveEnd event (the
  // one the test raises), and the layer draws through the renderer's draw
  // port. One renderer per viewer, so both come with this bind.
  viewer.draw = fakeDrawPort();
  bindFakeCesiumCamera(viewer, { draw: viewer.draw });
  fakeInput(viewer);
  return viewer;
}

const fakeSSEH = () => () => ({ setInputAction() {}, destroy() {} });

const flush = async () => {
  for (let i = 0; i < 8; i++)
    await new Promise((resolve) => setImmediate(resolve));
};

const options = (log, handler) => ({
  fetchImpl: recordingFetch(log, handler),
  screenSpaceEventHandlerFactory: fakeSSEH(),
});

test('the five ocean layer specs are stable', () => {
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.id),
    [
      'byrdit-ocean-wrecks',
      'byrdit-ocean-reefs',
      'byrdit-ocean-platforms',
      'byrdit-ocean-pipelines',
      'byrdit-ocean-buoys',
    ],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.token),
    ['zv', 'zu', 'zt', 'zs', 'zr'],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.route),
    ['wrecks', 'reefs', 'platforms', 'pipelines', 'buoys'],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.name),
    [
      'US Wrecks & Obstructions',
      'Artificial Reefs',
      'Gulf Oil & Gas Platforms',
      'Gulf Pipelines',
      'Weather Buoys (NOAA)',
    ],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.color),
    ['#ff8c42', '#3ddc97', '#ffd166', '#c77dff', '#4cc9f0'],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.icon),
    ['⚓', '◆', '▲', '━', '◎'],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.maxViewDeg),
    [12, 40, 40, 8, null],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.viewport),
    [true, true, true, true, false],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.guidance),
    [
      'Zoom in to load charted wrecks',
      'Zoom in to load artificial reefs',
      'Zoom in to load platforms',
      'Zoom in to load pipelines',
      null,
    ],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.provider),
    ['NOAA charts', 'State reef programmes', 'BOEM', 'BOEM', 'NOAA NDBC'],
  );
  assert.ok(Object.isFrozen(OCEAN_LAYERS), 'specs are frozen');
  for (const layer of OCEAN_LAYERS) assert.ok(Object.isFrozen(layer), layer.id);
  // Only the wrecks layer de-duplicates against the upstream wreck layer.
  assert.deepEqual(
    OCEAN_LAYERS.filter((layer) => layer.shipwrecks).map((layer) => layer.id),
    ['byrdit-ocean-wrecks'],
  );
});

test('pure helpers: box rounding, width, view change and row text', () => {
  assert.deepEqual(
    roundBox({ west: -99.00004, south: 30, east: -97, north: 32.123456 }),
    {
      west: -99,
      south: 30,
      east: -97,
      north: 32.1235,
    },
  );
  assert.equal(roundBox({ west: -97, south: 30, east: -97, north: 32 }), null);
  assert.equal(roundBox(null), null);

  assert.equal(tooWide(null, 12), true);
  // 12.1 degrees of longitude is past the 12-degree limit; exactly 12 is not.
  assert.equal(
    tooWide({ west: -99, south: 30, east: -86.9, north: 32 }, 12),
    true,
  );
  assert.equal(
    tooWide({ west: -99, south: 30, east: -87, north: 32 }, 12),
    false,
  );
  assert.equal(
    tooWide({ west: -99, south: 20, east: -95, north: 32.1 }, 12),
    true,
  );
  assert.equal(
    tooWide({ west: -125, south: 20, east: -66, north: 50 }, null),
    false,
  );

  const before = { west: -99, south: 30, east: -97, north: 32 };
  // A 0.2-degree nudge on a 2-degree span keeps what is drawn.
  assert.equal(
    viewChangedEnough(
      before,
      { west: -98.8, south: 30.2, east: -96.8, north: 32.2 },
      12,
    ),
    false,
  );
  // A 0.6-degree pan is a new view.
  assert.equal(
    viewChangedEnough(
      before,
      { west: -98.4, south: 30, east: -96.4, north: 32 },
      12,
    ),
    true,
  );
  // Crossing the zoom-in threshold is always a change.
  assert.equal(
    viewChangedEnough(
      before,
      { west: -125, south: 24, east: -66, north: 50 },
      12,
    ),
    true,
  );

  assert.equal(
    layerUrl(OCEAN_BASE, 'reefs', {
      west: -88.5,
      south: 29.5,
      east: -87,
      north: 30.5,
    }),
    '/api/byrdit/ocean/layer/reefs?bbox=-88.5000,29.5000,-87.0000,30.5000',
  );
  assert.equal(
    layerUrl(OCEAN_BASE, 'buoys', null),
    '/api/byrdit/ocean/layer/buoys',
  );

  const spec = { provider: 'NOAA charts' };
  assert.equal(
    sourceTextFor(spec, { dataAsOf: '2026-01-02' }, 5),
    'NOAA charts · data as of 2026-01-02',
  );
  assert.equal(
    sourceTextFor(spec, { dataAsOf: '2026-01-02', stale: true }, 5),
    'NOAA charts · data as of 2026-01-02 (last good copy)',
  );
  assert.equal(
    sourceTextFor(
      spec,
      { dataAsOf: '2026-01-02', truncated: true, total: 9000 },
      5,
    ),
    'NOAA charts · data as of 2026-01-02 · showing 5 of 9000',
  );
  assert.equal(
    sourceTextFor(
      spec,
      { dataAsOf: null, stale: true, truncated: true, total: 9000 },
      5,
    ),
    'NOAA charts · data undated (last good copy) · showing 5 of 9000',
  );
});

test('a viewport layer asks for its view box at 4 decimals', async () => {
  const log = [];
  const boxRef = { box: { west: -99, south: 30, east: -97, north: 32 } };
  const viewer = fakeViewer(boxRef);
  const wrecks = createOceanLayers(
    services(),
    options(log, (url) =>
      url === SHIPWRECKS_URL
        ? ok({ records: [] })
        : ok(collection('wrecks', [polygon('noaa-enc:1', -98, 31)])),
    ),
  )[0];
  await wrecks.enable(viewer);
  assert.deepEqual(layerUrls(log, 'wrecks'), [
    '/api/byrdit/ocean/layer/wrecks?bbox=-99.0000,30.0000,-97.0000,32.0000',
  ]);
  assert.equal(wrecks.getStats().count, 1);
  assert.deepEqual(wrecks.getViewportDiagnostics(), {
    status: 'ok',
    bbox: { west: -99, south: 30, east: -97, north: 32 },
    url: '/api/byrdit/ocean/layer/wrecks?bbox=-99.0000,30.0000,-97.0000,32.0000',
    dropped: 0,
  });
  wrecks.destroy(viewer);
});

test('a wide view loads nothing and asks to zoom in', async () => {
  const log = [];
  const viewer = fakeViewer({
    box: { west: -125, south: 24, east: -66, north: 50 },
  });
  const wrecks = createOceanLayers(
    services(),
    options(log, () => ok(collection('wrecks', []))),
  )[0];
  await wrecks.enable(viewer);
  assert.deepEqual(log, [], 'no upstream request for a view this wide');
  const stats = wrecks.getStats();
  assert.equal(stats.count, 0);
  assert.equal(stats.status, 'zoom-in');
  assert.equal(stats.statusMessage, 'Zoom in to load charted wrecks');
  assert.equal(stats.error, null);
  assert.equal(wrecks.getViewportDiagnostics().status, 'zoom-in');
  assert.equal(wrecks.getViewportDiagnostics().bbox.west, -125);
  wrecks.destroy(viewer);
});

test('each layer has its own view width limit', async () => {
  const log = [];
  // 13 degrees wide: past the wrecks limit (12), inside reefs/platforms (40).
  const viewer = fakeViewer({
    box: { west: -95, south: 27, east: -82, north: 31 },
  });
  const layers = createOceanLayers(
    services(),
    options(log, (url) =>
      url === SHIPWRECKS_URL
        ? ok({ records: [] })
        : ok(collection('any', [polygon('x', -90, 29)])),
    ),
  );
  const [wrecks, reefs, , pipelines] = layers;
  await wrecks.enable(viewer);
  assert.equal(wrecks.getStats().status, 'zoom-in');
  wrecks.destroy(viewer);

  await reefs.enable(viewer);
  assert.equal(reefs.getStats().status, undefined);
  assert.equal(reefs.getStats().count, 1);
  reefs.destroy(viewer);

  // 9 degrees: past the pipelines limit (8), inside platforms (40).
  const narrow = fakeViewer({
    box: { west: -92, south: 28, east: -83, north: 30 },
  });
  await pipelines.enable(narrow);
  assert.equal(pipelines.getStats().status, 'zoom-in');
  assert.equal(pipelines.getStats().statusMessage, 'Zoom in to load pipelines');
  pipelines.destroy(narrow);
});

test('a 503 route reads "source unavailable", never an empty map', async () => {
  const log = [];
  const viewer = fakeViewer({
    box: { west: -95, south: 29, east: -93, north: 31 },
  });
  const wrecks = createOceanLayers(
    services(),
    options(log, (url) =>
      url === SHIPWRECKS_URL
        ? ok({ records: [] })
        : failed(503, {
            error: 'source_unavailable',
            layer: 'wrecks',
            sources: {},
          }),
    ),
  )[0];
  await wrecks.enable(viewer);
  const stats = wrecks.getStats();
  assert.equal(stats.error, SOURCE_UNAVAILABLE);
  assert.equal(stats.error, 'source unavailable');
  assert.equal(stats.count, 0);
  wrecks.destroy(viewer);
});

test('a network error and a 429 (or a body with no features) also read "source unavailable"', async () => {
  const viewer = fakeViewer({
    box: { west: -95, south: 29, east: -93, north: 31 },
  });
  const cases = [
    async () => {
      throw new TypeError('Failed to fetch');
    },
    () => failed(429, { error: 'rate_limited' }),
    () => ok({ error: 'source_unavailable' }),
    () => ({ ok: true, status: 200, text: async () => 'not json' }),
  ];
  for (const handler of cases) {
    const wrecks = createOceanLayers(
      services(),
      options([], (url) =>
        url === SHIPWRECKS_URL ? ok({ records: [] }) : handler(),
      ),
    )[0];
    await wrecks.enable(viewer);
    const stats = wrecks.getStats();
    assert.equal(stats.error, 'source unavailable');
    assert.equal(stats.count, 0);
    wrecks.destroy(viewer);
  }
});

test('a stale good copy is dated and marked "(last good copy)" on the row', async () => {
  const log = [];
  const viewer = fakeViewer({
    box: { west: -95, south: 29, east: -93, north: 31 },
  });
  const wrecks = createOceanLayers(
    services(),
    options(log, (url) =>
      url === SHIPWRECKS_URL
        ? ok({ records: [] })
        : ok(
            collection('wrecks', [polygon('noaa-enc:1', -94, 30)], {
              stale: true,
            }),
          ),
    ),
  )[0];
  await wrecks.enable(viewer);
  const stats = wrecks.getStats();
  assert.equal(stats.error, null);
  assert.equal(
    stats.source,
    'NOAA charts · data as of 2026-01-02 (last good copy)',
  );
  assert.equal(stats.sourceVerbatim, true);
  wrecks.destroy(viewer);
});

test('a capped view shows "showing n of total"', async () => {
  const log = [];
  const viewer = fakeViewer({
    box: { west: -95, south: 29, east: -93, north: 31 },
  });
  const features = [
    polygon('noaa-enc:1', -94, 30),
    polygon('noaa-enc:2', -94.5, 30.2),
    polygon('noaa-enc:3', -93.5, 30.4),
  ];
  const wrecks = createOceanLayers(
    services(),
    options(log, (url) =>
      url === SHIPWRECKS_URL
        ? ok({ records: [] })
        : ok(collection('wrecks', features, { total: 9000, truncated: true })),
    ),
  )[0];
  await wrecks.enable(viewer);
  const stats = wrecks.getStats();
  assert.equal(stats.count, 3);
  assert.equal(
    stats.source,
    'NOAA charts · data as of 2026-01-02 · showing 3 of 9000',
  );
  wrecks.destroy(viewer);
});

test('buoys load whole and re-fetch every 10 minutes, until disabled', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const log = [];
  const viewer = fakeViewer({ box: null });
  const buoys = createOceanLayers(
    services(),
    options(log, () =>
      ok(collection('buoys', [polygon('noaa-ndbc:41001', -72, 34.7)])),
    ),
  )[4];
  await buoys.enable(viewer);
  assert.deepEqual(
    log,
    ['/api/byrdit/ocean/layer/buoys'],
    'the whole set, no bbox',
  );
  assert.equal(buoys.getStats().count, 1);

  t.mock.timers.tick(BUOY_REFRESH_MS);
  await flush();
  assert.equal(log.length, 2, 'one refresh after ten minutes');

  t.mock.timers.tick(BUOY_REFRESH_MS);
  await flush();
  assert.equal(log.length, 3, 'and another ten minutes later');

  buoys.disable(viewer);
  t.mock.timers.tick(BUOY_REFRESH_MS * 3);
  await flush();
  assert.equal(log.length, 3, 'the refresh stops with the layer');
  buoys.destroy(viewer);
});

test('a viewport layer reloads only when the camera settles somewhere new', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = [];
  const boxRef = { box: { west: -99, south: 30, east: -97, north: 32 } };
  const viewer = fakeViewer(boxRef);
  const wrecks = createOceanLayers(
    services(),
    options(log, (url) =>
      url === SHIPWRECKS_URL
        ? ok({ records: [] })
        : ok(collection('wrecks', [polygon('noaa-enc:1', -98, 31)])),
    ),
  )[0];
  await wrecks.enable(viewer);
  assert.equal(layerUrls(log, 'wrecks').length, 1);

  // A nudge well inside a quarter of the span: nothing is fetched.
  boxRef.box = { west: -98.9, south: 30.1, east: -96.9, north: 32.1 };
  viewer.moveEnd.raiseEvent();
  t.mock.timers.tick(SETTLE_MS);
  await flush();
  assert.equal(
    layerUrls(log, 'wrecks').length,
    1,
    'small nudges reuse the drawn set',
  );

  // A pan past a quarter of the span: one refetch for the new view.
  boxRef.box = { west: -96, south: 33, east: -94, north: 35 };
  viewer.moveEnd.raiseEvent();
  t.mock.timers.tick(SETTLE_MS);
  await flush();
  assert.deepEqual(layerUrls(log, 'wrecks').slice(1), [
    '/api/byrdit/ocean/layer/wrecks?bbox=-96.0000,33.0000,-94.0000,35.0000',
  ]);

  // Settling on the same view again does not refetch.
  viewer.moveEnd.raiseEvent();
  t.mock.timers.tick(SETTLE_MS);
  await flush();
  assert.equal(layerUrls(log, 'wrecks').length, 2);

  wrecks.disable(viewer);
  boxRef.box = { west: -88, south: 25, east: -86, north: 27 };
  viewer.moveEnd.raiseEvent();
  t.mock.timers.tick(SETTLE_MS);
  await flush();
  assert.equal(layerUrls(log, 'wrecks').length, 2, 'no reload after disable');
});

test('the wrecks layer reads /api/shipwrecks at most once an hour, and a failure costs nothing', async () => {
  const log = [];
  let clock = 1_000_000;
  const viewer = fakeViewer({
    box: { west: -95, south: 29, east: -93, north: 31 },
  });
  const wrecks = createOceanLayers(services(), {
    ...options(log, (url) =>
      url === SHIPWRECKS_URL
        ? ok({ records: [{ id: 'sw:1', name: 'Wreck', lat: 30, lon: -94 }] })
        : ok(collection('wrecks', [polygon('noaa-enc:1', -94, 30)])),
    ),
    now: () => clock,
  })[0];
  await wrecks.enable(viewer);
  const shipwreckReads = () =>
    log.filter((url) => url === SHIPWRECKS_URL).length;
  assert.equal(shipwreckReads(), 1);

  // Re-enabling within the hour reuses the records.
  wrecks.disable(viewer);
  clock += 60 * 1000;
  await wrecks.enable(viewer);
  assert.equal(shipwreckReads(), 1);

  // Past the hour it reads them again.
  wrecks.disable(viewer);
  clock += 61 * 60 * 1000;
  await wrecks.enable(viewer);
  assert.equal(shipwreckReads(), 2);
  wrecks.destroy(viewer);

  // A failed wreck read leaves the wrecks drawn (no dedupe, not no layer).
  const failedLog = [];
  const second = createOceanLayers(
    services(),
    options(failedLog, (url) =>
      url === SHIPWRECKS_URL
        ? failed(500, { error: 'boom' })
        : ok(collection('wrecks', [polygon('noaa-enc:1', -94, 30)])),
    ),
  )[0];
  await second.enable(viewer);
  assert.equal(second.getStats().error, null);
  assert.equal(second.getStats().count, 1);
  second.destroy(viewer);
});

test('nothing leaks upstream error bodies or credential URLs into the row', async () => {
  const viewer = fakeViewer({
    box: { west: -95, south: 29, east: -93, north: 31 },
  });
  const warnings = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  const capture = (...args) => warnings.push(args.map(String).join(' '));
  console.warn = capture;
  console.error = capture;
  try {
    const wrecks = createOceanLayers(
      services(),
      options([], () => ({
        ok: false,
        status: 500,
        url: 'https://user:pass@example.test/ocean?token=SECRET-TOKEN-123',
        text: async () => JSON.stringify({ error: 'SECRET-TOKEN-123' }),
      })),
    )[0];
    await wrecks.enable(viewer);
    const stats = wrecks.getStats();
    assert.equal(stats.error, 'source unavailable');
    const surfaces = [
      JSON.stringify(stats),
      JSON.stringify(wrecks.getViewportDiagnostics()),
    ];
    for (const text of [...surfaces, ...warnings]) {
      assert.doesNotMatch(text, /SECRET-TOKEN-123/);
      assert.doesNotMatch(text, /user:pass@/);
    }
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
});

test('only the wrecks layer reads the upstream wreck set', async () => {
  const log = [];
  const viewer = fakeViewer({
    box: { west: -92, south: 29, east: -90, north: 31 },
  });
  const layers = createOceanLayers(
    services(),
    options(log, (url) =>
      url === SHIPWRECKS_URL
        ? ok({ records: [] })
        : ok(collection('any', [polygon('x', -91, 30)])),
    ),
  );
  assert.equal(layers.length, OCEAN_LAYERS.length);

  const reefs = layers[1];
  await reefs.enable(viewer);
  assert.deepEqual(layerUrls(log, 'reefs'), [
    '/api/byrdit/ocean/layer/reefs?bbox=-92.0000,29.0000,-90.0000,31.0000',
  ]);
  assert.equal(log.filter((url) => url === SHIPWRECKS_URL).length, 0);
  reefs.destroy(viewer);

  const wrecks = layers[0];
  await wrecks.enable(viewer);
  assert.equal(log.filter((url) => url === SHIPWRECKS_URL).length, 1);
  wrecks.destroy(viewer);
});

test('a cold server reads "loading from the source" and is asked again once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = [];
  let warm = false;
  const viewer = fakeViewer({ box: null });
  const buoys = createOceanLayers(
    services(),
    options(log, () =>
      warm
        ? ok(collection('buoys', [polygon('noaa-ndbc:42012', -87.5, 30.1)]))
        : failed(503, { error: 'source_warming', layer: 'buoys', sources: {} }),
    ),
  )[4];
  await buoys.enable(viewer);
  assert.equal(buoys.getStats().error, SOURCE_WARMING);
  assert.equal(log.length, 1);

  warm = true;
  t.mock.timers.tick(WARMING_RETRY_MS - 1);
  await flush();
  assert.equal(log.length, 1, 'not before the retry time');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(log.length, 2, 'one retry');
  const stats = buoys.getStats();
  assert.equal(stats.error ?? null, null);
  assert.equal(stats.count, 1);

  // A plain 503 is "source unavailable" and is not retried on this timer.
  warm = false;
  buoys.disable(viewer);
  t.mock.timers.tick(WARMING_RETRY_MS * 3);
  await flush();
  assert.equal(log.length, 2, 'disabled: no retry');
  buoys.destroy(viewer);
});

test('a disabled layer drops its pending warm-up retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = [];
  const viewer = fakeViewer({ box: null });
  const buoys = createOceanLayers(
    services(),
    options(log, () =>
      failed(503, { error: 'source_warming', layer: 'buoys', sources: {} }),
    ),
  )[4];
  await buoys.enable(viewer);
  buoys.disable(viewer);
  t.mock.timers.tick(WARMING_RETRY_MS * 2);
  await flush();
  assert.equal(log.length, 1);
  buoys.destroy(viewer);
});
