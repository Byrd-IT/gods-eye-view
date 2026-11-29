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

/** A globe port double that records the imagery layers added and removed. */
function fakeGlobe() {
  const added = [];
  return {
    added,
    globeOf: () => ({
      imagery: {
        add(spec) {
          const entry = { spec, removed: 0 };
          entry.handle = {
            remove() {
              entry.removed += 1;
            },
          };
          added.push(entry);
          return entry.handle;
        },
      },
    }),
  };
}

const flush = async () => {
  for (let i = 0; i < 8; i++)
    await new Promise((resolve) => setImmediate(resolve));
};

const options = (log, handler) => ({
  fetchImpl: recordingFetch(log, handler),
  screenSpaceEventHandlerFactory: fakeSSEH(),
});

test('the ten ocean layer specs are stable', () => {
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.id),
    [
      'byrdit-ocean-wrecks',
      'byrdit-ocean-reefs',
      'byrdit-ocean-platforms',
      'byrdit-ocean-pipelines',
      'byrdit-ocean-buoys',
      'byrdit-ocean-depth',
      'byrdit-ocean-charted-depth',
      'byrdit-ocean-sst',
      'byrdit-ocean-chlorophyll',
      'byrdit-ocean-currents',
    ],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.token),
    ['zv', 'zu', 'zt', 'zs', 'zr', 'zq', 'zp', 'zo', 'zn', 'zm'],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.route),
    [
      'wrecks',
      'reefs',
      'platforms',
      'pipelines',
      'buoys',
      'depth',
      'charted-depth',
      'sst',
      'chlorophyll',
      'currents',
    ],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.name),
    [
      'US Wrecks & Obstructions',
      'Artificial Reefs',
      'Gulf Oil & Gas Platforms',
      'Gulf Pipelines',
      'Weather Buoys (NOAA)',
      'Depth Contours (10 ft)',
      'Charted Depth Contours (NOAA)',
      'Sea Surface Temperature',
      'Water Colour (Chlorophyll)',
      'Ocean Currents',
    ],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.color),
    [
      '#ff8c42',
      '#3ddc97',
      '#ffd166',
      '#c77dff',
      '#4cc9f0',
      '#7fdbff',
      '#b0c4de',
      '#ff6b6b',
      '#7bd389',
      '#f4f1de',
    ],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.icon),
    ['⚓', '◆', '▲', '━', '◎', '≈', '≡', '°', '✿', '⇢'],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.maxViewDeg),
    [12, 40, 40, 8, null, 2, 4, 20, 20, 20],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.viewport),
    [true, true, true, true, false, true, true, true, true, true],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.guidance),
    [
      'Zoom in to load charted wrecks',
      'Zoom in to load artificial reefs',
      'Zoom in to load platforms',
      'Zoom in to load pipelines',
      null,
      'Zoom in to load depth contours',
      'Zoom in to load charted depth contours',
      'Zoom in to load sea temperature lines',
      'Zoom in to load water colour lines',
      'Zoom in to load surface currents',
    ],
  );
  assert.deepEqual(
    OCEAN_LAYERS.map((layer) => layer.provider),
    [
      'NOAA charts',
      'State reef programmes',
      'BOEM',
      'BOEM',
      'NOAA NDBC',
      'NOAA NCEI ETOPO 2022',
      'NOAA charts',
      'NASA JPL MUR SST',
      'NASA MODIS Aqua',
      'NOAA CoastWatch',
    ],
  );
  assert.ok(Object.isFrozen(OCEAN_LAYERS), 'specs are frozen');
  for (const layer of OCEAN_LAYERS) assert.ok(Object.isFrozen(layer), layer.id);
  // Only the wrecks layer de-duplicates against the upstream wreck layer.
  assert.deepEqual(
    OCEAN_LAYERS.filter((layer) => layer.shipwrecks).map((layer) => layer.id),
    ['byrdit-ocean-wrecks'],
  );
  // Only sea temperature and water colour drape imagery under their lines.
  assert.deepEqual(
    OCEAN_LAYERS.filter((layer) => layer.imagery).map((layer) => layer.id),
    ['byrdit-ocean-sst', 'byrdit-ocean-chlorophyll'],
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
  // Warming is not a fault: the row takes the panel's loading shape.
  const warmingStats = buoys.getStats();
  assert.equal(warmingStats.error, null, 'warming is not reported as a fault');
  assert.equal(warmingStats.loading, true, 'the row reads as loading');
  assert.equal(warmingStats.loadingLabel, SOURCE_WARMING);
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

test('sea temperature drapes GIBS imagery for the day its lines carry', async () => {
  const log = [];
  const globe = fakeGlobe();
  let dataAsOf = '2026-11-27';
  const sst = createOceanLayers(services(), {
    ...options(log, () =>
      ok(collection('sst', [polygon('mursst:1', -94, 29)], { dataAsOf })),
    ),
    globeOf: globe.globeOf,
  })[7];
  const viewer = fakeViewer({
    box: { west: -95, south: 27, east: -92, north: 30 },
  });
  await sst.enable(viewer);
  assert.equal(globe.added.length, 1, 'one imagery layer after the first body');
  assert.equal(
    globe.added[0].handle.alpha,
    0.6,
    'colours are part see-through',
  );
  assert.equal(
    globe.added[0].spec.url,
    'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/' +
      'GHRSST_L4_MUR_Sea_Surface_Temperature/default/2026-11-27/' +
      'GoogleMapsCompatible_Level7/{z}/{y}/{x}.png',
  );
  assert.equal(globe.added[0].spec.kind, 'xyz');
  assert.equal(globe.added[0].spec.maxLevel, 7);
  assert.equal(
    globe.added[0].spec.credit.text,
    'Imagery: NASA GIBS (MUR SST), 2026-11-27',
  );
  assert.match(sst.getStats().source, / · colours MUR 2026-11-27$/);
  assert.deepEqual(sst.getImageryDiagnostics(), {
    date: '2026-11-27',
    ownedCount: 1,
  });

  // A later load for another day replaces the imagery, once.
  dataAsOf = '2026-11-28';
  await sst.reload(viewer);
  assert.equal(globe.added.length, 2, 'the new day is added');
  assert.equal(globe.added[0].removed, 1, 'the old day is removed');
  assert.match(globe.added[1].spec.url, /\/2026-11-28\//);
  assert.match(sst.getStats().source, / · colours MUR 2026-11-28$/);

  // Disabling drops it; enabling again brings it back.
  sst.disable(viewer);
  assert.equal(globe.added[1].removed, 1, 'disable drops the imagery');
  assert.equal(sst.getImageryDiagnostics().ownedCount, 0);
  await sst.enable(viewer);
  assert.equal(globe.added.length, 3, 're-enabled: one imagery layer again');
  sst.destroy(viewer);
  assert.equal(globe.added[2].removed, 1, 'destroy drops the imagery');
});

test('sea temperature draws no imagery before its first good body', async () => {
  const log = [];
  const globe = fakeGlobe();
  let good = false;
  const sst = createOceanLayers(services(), {
    ...options(log, () =>
      good
        ? ok(collection('sst', [polygon('mursst:1', -94, 29)]))
        : failed(503, { error: 'source_unavailable', sources: {} }),
    ),
    globeOf: globe.globeOf,
  })[7];
  const viewer = fakeViewer({
    box: { west: -95, south: 27, east: -92, north: 30 },
  });
  await sst.enable(viewer);
  assert.equal(globe.added.length, 0, 'no date, no imagery');
  sst.destroy(viewer);
});

test('water colour drapes the VIIRS imagery two UTC days behind', async () => {
  const log = [];
  const globe = fakeGlobe();
  const chl = createOceanLayers(services(), {
    ...options(log, () =>
      ok(collection('chlorophyll', [polygon('chl:1', -94, 29)])),
    ),
    globeOf: globe.globeOf,
    // 2026-11-28T03:00Z: the product two days behind is the 26th.
    now: () => Date.UTC(2026, 10, 28, 3, 0, 0),
  })[8];
  const viewer = fakeViewer({
    box: { west: -95, south: 27, east: -92, north: 30 },
  });
  await chl.enable(viewer);
  assert.equal(globe.added.length, 1);
  assert.match(
    globe.added[0].spec.url,
    /VIIRS_NOAA20_Chlorophyll_a\/default\/2026-11-26\//,
  );
  assert.match(chl.getStats().source, / · colours VIIRS NOAA-20 2026-11-26$/);
  chl.destroy(viewer);
});

test('depth, charted depth and currents drape no imagery', async () => {
  const log = [];
  const globe = fakeGlobe();
  const layers = createOceanLayers(services(), {
    ...options(log, () => ok(collection('any', [polygon('c', -94, 29)]))),
    globeOf: globe.globeOf,
  });
  const viewer = fakeViewer({
    box: { west: -95, south: 27, east: -92, north: 30 },
  });
  for (const index of [5, 6, 9]) {
    await layers[index].enable(viewer);
    assert.equal(layers[index].getStats().error ?? null, null);
    assert.equal(
      globe.added.length,
      0,
      layers[index].id + ' drapes no imagery',
    );
    layers[index].destroy(viewer);
  }
});

test('a body with a failed upstream says "some sources unavailable"', async () => {
  const log = [];
  const reefs = createOceanLayers(
    services(),
    options(log, () =>
      ok(
        collection('reefs', [polygon('fl-reef:1', -87, 30)], {
          sources: {
            'al-reefs': { ok: true, count: 1, error: null },
            'tx-tpwd': { ok: false, count: 0, error: 'source_unavailable' },
          },
        }),
      ),
    ),
  )[1];
  const viewer = fakeViewer({
    box: { west: -92, south: 29, east: -90, north: 31 },
  });
  await reefs.enable(viewer);
  const stats = reefs.getStats();
  assert.equal(stats.error, null);
  assert.equal(
    stats.source,
    'State reef programmes · data as of 2026-01-02 · some sources unavailable',
  );
  reefs.destroy(viewer);
});
