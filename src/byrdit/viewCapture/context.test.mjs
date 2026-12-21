import test from 'node:test';
import assert from 'node:assert/strict';
import { bindRenderer } from '../../render/rendererOf.js';
import { registerCaptureDescriber } from './describers.js';
import { CAPTURE_CONTEXT_SCHEMA, buildCaptureContext } from './context.js';

const DEG = Math.PI / 180;

/**
 * A page holding what the context reads: the view, the maps controller, the
 * data layer manager, the overlays handle and the shell. Every part is
 * settable so a test can leave one out.
 */
function fakePage({
  pose = {
    lat: 32.5951049,
    lon: -95.5954031,
    height: 412.44,
    heading: 245 * DEG,
    pitch: -38 * DEG,
  },
  stack = { id: 'esri-imagery', label: 'Esri Satellite' },
  layers = [],
  overlays = null,
  innerWidth = 1440,
  innerHeight = 900,
  dpr = 2,
  bodyClass = '',
  lang = '',
} = {}) {
  const host = {};
  const unbind = bindRenderer(host, { camera: { pose: () => ({ ...pose }) } });
  const document = {
    documentElement: { lang },
    body: { classList: { contains: (name) => name === bodyClass } },
  };
  const win = {
    document,
    innerWidth,
    innerHeight,
    devicePixelRatio: dpr,
    __godsEyeView: {
      viewer: host,
      mapStackController: { getActiveStack: () => stack },
      dataManager: { getAll: () => layers },
    },
    ...(overlays ? { __gevOverlays: overlays } : {}),
  };
  return { win, host, unbind };
}

const at = new Date('2026-11-26T17:35:00.000Z');

test('the context is the gev-capture/1 object of the view on screen', (t) => {
  const page = fakePage({
    layers: [
      { id: 'flights', name: 'Live Flights', enabled: true },
      { id: 'earthquakes', name: 'Earthquakes (24h)', enabled: false },
      { id: 'cctv', name: 'CCTV', enabled: true },
      { id: 'future-layer-7', name: 'Something new', enabled: true },
    ],
    overlays: {
      state: () => ({
        layers: [
          { id: 'odm-3d-splat-1', name: 'Example Ranch splat (Nov 16, S4)', enabled: true },
          { id: 'naip-2024', name: 'NAIP 2024', enabled: false },
        ],
        active: ['odm-3d-splat-1', 'naip-2024', 'unlisted-row'],
        stack: ['esri-imagery'],
      }),
    },
  });
  t.after(page.unbind);
  const shell = {
    shareLinkManager: {
      buildLink: () => 'https://example.com/?v=32.5951,-95.5954,412,245,-38',
    },
  };
  const context = buildCaptureContext({
    win: page.win,
    shell,
    now: () => at,
    describe: () => [
      { source: 'ranch-maps', title: 'Ranch map', text: 'Nov 16 · cameras on' },
    ],
  });
  assert.deepEqual(context, {
    schema: CAPTURE_CONTEXT_SCHEMA,
    captured_at: '2026-11-26T17:35:00.000Z',
    page: {
      share_url: 'https://example.com/?v=32.5951,-95.5954,412,245,-38',
      locale: 'en',
      viewport: { w: 1440, h: 900 },
      dpr: 2,
      layout: 'desktop',
    },
    camera: {
      lat: 32.595105,
      lon: -95.595403,
      height_m: 412.4,
      heading_deg: 245,
      pitch_deg: -38,
    },
    basemap: { id: 'esri-imagery', label: 'Esri Satellite' },
    layers_on: [
      { id: 'flights', label: 'Live Flights' },
      { id: 'cctv', label: 'CCTV' },
      // An id the layer names do not know keeps the layer's own name.
      { id: 'future-layer-7', label: 'Something new' },
    ],
    overlays_on: [
      { id: 'odm-3d-splat-1', label: 'Example Ranch splat (Nov 16, S4)' },
      { id: 'naip-2024', label: 'NAIP 2024' },
      // An active id with no row of its own falls back to its id.
      { id: 'unlisted-row', label: 'unlisted-row' },
    ],
    shown: [
      { source: 'ranch-maps', title: 'Ranch map', text: 'Nov 16 · cameras on' },
    ],
  });
});

test('the camera reads degrees, metres and a normalized heading', (t) => {
  const page = fakePage({ pose: { lat: -1.5, lon: 2.5, height: 0, heading: -0.5, pitch: -Math.PI } });
  t.after(page.unbind);
  const { camera } = buildCaptureContext({ win: page.win, describe: () => [] });
  // -0.5 rad is -28.6 degrees: 331.4 on a compass.
  assert.deepEqual(camera, {
    lat: -1.5,
    lon: 2.5,
    height_m: 0,
    heading_deg: 331.4,
    pitch_deg: -90,
  });
});

test('a full turn of heading reads 0, not 360', (t) => {
  const page = fakePage({
    pose: { lat: 0, lon: 0, height: 1, heading: 2 * Math.PI - 1e-9, pitch: 0 },
  });
  t.after(page.unbind);
  const { camera } = buildCaptureContext({ win: page.win, describe: () => [] });
  assert.equal(camera.heading_deg, 0);
});

test('a pose without a position is no camera at all', (t) => {
  const page = fakePage({ pose: { lon: 0, height: 2 } });
  t.after(page.unbind);
  assert.equal(buildCaptureContext({ win: page.win, describe: () => [] }).camera, null);
});

test('a page with none of it still builds a context and never throws', () => {
  const context = buildCaptureContext({
    win: undefined,
    now: () => at,
    describe: () => [],
  });
  assert.deepEqual(context, {
    schema: CAPTURE_CONTEXT_SCHEMA,
    captured_at: '2026-11-26T17:35:00.000Z',
    page: {
      share_url: null,
      locale: 'en',
      viewport: { w: 0, h: 0 },
      dpr: 1,
      layout: 'desktop',
    },
    camera: null,
    basemap: null,
    layers_on: [],
    overlays_on: [],
    shown: [],
  });
});

test('each section survives its own source throwing', () => {
  const thrower = () => {
    throw new Error('no');
  };
  const win = {
    document: {
      documentElement: { lang: 'ru' },
      body: { classList: { contains: thrower } },
    },
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 0,
    __godsEyeView: {
      viewer: {},
      mapStackController: { getActiveStack: thrower },
      dataManager: { getAll: thrower },
    },
    __gevOverlays: { state: thrower },
  };
  const context = buildCaptureContext({
    win,
    shell: {
      shareLinkManager: {
        buildLink: thrower,
      },
    },
    now: thrower,
    describe: thrower,
  });
  assert.equal(context.camera, null);
  assert.equal(context.basemap, null);
  assert.deepEqual(context.layers_on, []);
  assert.deepEqual(context.overlays_on, []);
  assert.deepEqual(context.shown, []);
  assert.equal(context.page.share_url, null);
  // The phone shell is a width, not a class, when the class check throws.
  assert.deepEqual(context.page.viewport, { w: 390, h: 844 });
  assert.equal(context.page.dpr, 1);
  assert.equal(context.page.layout, 'phone');
  assert.match(context.captured_at, /^\d{4}-\d{2}-\d{2}T/);
});

test('the mobile shell class makes the phone layout regardless of width', (t) => {
  const page = fakePage({ innerWidth: 1200, bodyClass: 'mobile-shell' });
  t.after(page.unbind);
  assert.equal(
    buildCaptureContext({ win: page.win, describe: () => [] }).page.layout,
    'phone',
  );
});

test('a share link that is not http(s) is no share link', (t) => {
  const page = fakePage();
  t.after(page.unbind);
  for (const text of ['javascript:alert(1)', 'example.com/?v=1', '', 42]) {
    const context = buildCaptureContext({
      win: page.win,
      shell: { shareLinkManager: { buildLink: () => text } },
      describe: () => [],
    });
    assert.equal(context.page.share_url, null);
  }
  const ok = buildCaptureContext({
    win: page.win,
    shell: { shareLinkManager: { buildLink: () => ' http://localhost:5173/ ' } },
    describe: () => [],
  });
  assert.equal(ok.page.share_url, 'http://localhost:5173/');
});

test('the base map falls back through its own label and name to its id', (t) => {
  const page = fakePage();
  t.after(page.unbind);
  const cases = [
    [{ id: 'osm' }, { id: 'osm', label: 'osm' }],
    [{ id: 'osm', name: 'OSM' }, { id: 'osm', label: 'OSM' }],
    [{ id: 'osm', label: 'OSM' }, { id: 'osm', label: 'OSM' }],
    ['photoreal', { id: 'photoreal', label: 'photoreal' }],
    [null, null],
  ];
  for (const [stack, expected] of cases) {
    const { win } = fakePage({ stack });
    assert.deepEqual(
      buildCaptureContext({ win, describe: () => [] }).basemap,
      expected,
    );
  }
});

test('layers and overlays stop at 80 entries each', (t) => {
  const layers = Array.from({ length: 100 }, (_, i) => ({
    id: `layer-${i}`,
    name: `Layer ${i}`,
    enabled: true,
  }));
  const overlayRows = Array.from({ length: 100 }, (_, i) => ({
    id: `row-${i}`,
    name: `Row ${i}`,
  }));
  const page = fakePage({
    layers,
    overlays: {
      state: () => ({ layers: overlayRows, active: overlayRows.map((row) => row.id) }),
    },
  });
  t.after(page.unbind);
  const context = buildCaptureContext({ win: page.win, describe: () => [] });
  assert.equal(context.layers_on.length, 80);
  assert.equal(context.overlays_on.length, 80);
  assert.deepEqual(context.layers_on[0], { id: 'layer-0', label: 'Layer 0' });
  assert.deepEqual(context.overlays_on[79], { id: 'row-79', label: 'Row 79' });
});

test('shown comes from the page registry, cut to the context limits', (t) => {
  const page = fakePage();
  t.after(page.unbind);
  const unregister = registerCaptureDescriber('context-test', () => [
    { title: 'On screen', text: 'a'.repeat(400) },
  ]);
  t.after(unregister);
  const { shown } = buildCaptureContext({ win: page.win });
  const entry = shown.find((item) => item.source === 'context-test');
  assert.ok(entry, 'the default describe is the page registry');
  assert.equal(entry.text.length, 300);
  assert.ok(entry.text.endsWith('…'));
});

test('a describe that returns junk or a Promise leaves shown empty', (t) => {
  const page = fakePage();
  t.after(page.unbind);
  for (const describe of [
    () => 'not a list',
    () => ({ source: 'x', title: 'T', text: 'x' }),
    () => Promise.resolve([{ source: 'x', title: 'T', text: 'x' }]),
    () => [{ source: 'x' }, null, { source: 'x', title: 1, text: 'y' }],
  ])
    assert.deepEqual(
      buildCaptureContext({ win: page.win, describe }).shown,
      [],
    );
});
