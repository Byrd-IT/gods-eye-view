import { bindFakeDraw } from '../../testSupport/fakeDrawPort.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAirQualityLayer } from './index.js';
import { layerFeedState } from '../../data/feedState.js';

/**
 * The ES-copy contract of the live bridge, on upstream's source API.
 *
 * The fork's layer took a single source with `getSnapshotDetail()` returning
 * `{readings, stale, retryAfterSec}`. Upstream's layer (which replaced it)
 * reads the same freshness facts from the provider's `getCoverage()`
 * (`{stale, retryAt, failureStatus, ...}`; `providers.js`) and `getStats()`
 * carries them on as `stale` + `retryAfterSec`. These tests pin the same three
 * properties as before — a stale copy reaches the layer status, a legacy
 * snapshot-only source keeps its observation-time judgement, and destroy
 * clears both — through the new seam.
 */

const RECT = { west: -80, south: 42, east: -72, north: 47 };

/**
 * A provider as the app composes them (`createDefaultAirQualityProviders`): a
 * view-driven, worldwide network. `viewDriven` is what keeps a copy's
 * `retryAt` on the provider state (`setRetry`), which is where the layer's
 * `retryAfterSec` comes from.
 */
const PROVIDER = Object.freeze({
  id: 'openaq',
  title: 'Worldwide · OpenAQ',
  label: 'Air quality · Worldwide',
  network: 'OpenAQ',
  sourceLabel: 'OpenAQ · Worldwide',
  observation: true,
  direct: false,
  viewDriven: true,
  worldwide: true,
  parameters: Object.freeze(['PM2.5', 'PM10', 'O3', 'NO2', 'SO2', 'CO']),
});

function harness(source) {
  const viewer = { canvas: { clientWidth: 800, clientHeight: 600 } };
  // The layer draws through the scene's draw port (upstream #1760).
  bindFakeDraw(viewer, {
    camera: {
      on() {
        return () => {};
      },
      viewRectangle: () => RECT,
    },
    query: {
      pickEllipsoid: () => null,
      isOccluded: () => false,
    },
  });
  const layer = createAirQualityLayer({
    source,
    overlayHost: {
      setEntries() {},
      setVisible() {},
      clearSource() {},
    },
  });
  layer.init(viewer);
  // A pollutant view: one row per station, rated on its own hourly bands.
  layer.setParams({ view: 'PM2.5' });
  layer.enable(viewer);
  return { layer, viewer };
}

/** A PM2.5 hourly mean, as a provider answers it (`providers.js`). */
const reading = (id, overrides = {}) => ({
  id: `eccc:${id}`,
  provider: 'eccc',
  stationId: id,
  name: id,
  zone: 'ont',
  lat: 43.65,
  lon: -79.38,
  parameter: 'PM2.5',
  scale: 'PM2.5',
  units: 'µg/m³',
  value: 12,
  kind: 'observation',
  averagingMinutes: 60,
  observedMs: Date.now() - 60_000,
  band: null,
  color: '#8cb4ce',
  label: '12',
  ...overrides,
});

test('a stale ES-copy answer reaches the layer status', async () => {
  let call = 0;
  const source = {
    definitions: [PROVIDER],
    getSnapshot: async () => [reading('A')],
    getCoverage: () => ({
      stale: ++call === 1,
      retryAt: call === 1 ? Date.now() + 75_000 : null,
    }),
  };
  const h = harness(source);
  await h.layer.update();
  assert.equal(h.layer.getStats().stale, true);
  assert.equal(h.layer.getStats().retryAfterSec, 75);
  assert.equal(layerFeedState(h.layer.getStats()), 'stale');
  await h.layer.update();
  assert.equal(h.layer.getStats().stale, false);
  assert.equal(h.layer.getStats().retryAfterSec, null);
  assert.equal(layerFeedState(h.layer.getStats()), 'nominal');
  h.layer.destroy();
});

test('a legacy snapshot-only source keeps its observation-time judgement', async () => {
  const h = harness({ getSnapshot: async () => [reading('A')] });
  await h.layer.update();
  assert.equal(h.layer.getStats().stale, false);
  assert.equal(h.layer.getStats().count, 1);
  h.layer.destroy();
});

test('destroy clears ES-copy staleness and retry metadata', async () => {
  const h = harness({
    definitions: [PROVIDER],
    getSnapshot: async () => [reading('A')],
    getCoverage: () => ({ stale: true, retryAt: Date.now() + 60_000 }),
  });
  await h.layer.update();
  h.layer.destroy();
  assert.equal(h.layer.getStats().stale, false);
  assert.equal(h.layer.getStats().retryAfterSec, null);
});

test('untrusted source errors do not enter logs or status', async () => {
  const secret = 'fake-user:fake-password@host?api_key=FAKE_KEY_SUFFIX';
  const source = {
    getSnapshot: async () => {
      throw new Error(secret);
    },
  };
  const h = harness(source);
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    await h.layer.update(h.viewer);
    assert.equal(JSON.stringify(h.layer.getStats()).includes(secret), false);
    assert.equal(warnings.join('\n').includes(secret), false);
  } finally {
    console.warn = original;
    h.layer.destroy();
  }
});
