import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateSettings } from './catalog.js';
import {
  DESIGN_KIND,
  DesignError,
  MAX_CAMERAS,
  MAX_STRING,
  SCHEMA_VERSION,
  emptyDesign,
  nextCameraName,
  nextId,
  readDesign,
} from './model.js';
import { toM } from './units.js';

const CONFIG = new URL('../../../config/byrdit/site-design/', import.meta.url);
const settings = validateSettings(
  JSON.parse(readFileSync(new URL('settings.json', CONFIG), 'utf8')),
);

const CORNER = (lon, lat) => ({ lon, lat });
const SQUARE = [
  CORNER(-96.8, 33.05),
  CORNER(-96.7998, 33.05),
  CORNER(-96.7998, 33.0502),
];

const design = (extra = {}) => ({
  schema: 1,
  kind: DESIGN_KIND,
  name: 'Front lot',
  units: 'ft',
  anchor: { lon: -96.8, lat: 33.05 },
  buildings: [],
  cameras: [],
  view: { coverage: true, bands: true, volumes: true, names: true },
  settingsVersion: 1,
  ...extra,
});

test('emptyDesign is a valid, empty schema-1 document', () => {
  const empty = emptyDesign(settings);
  assert.deepEqual(empty, {
    schema: SCHEMA_VERSION,
    kind: DESIGN_KIND,
    name: '',
    units: 'ft',
    anchor: null,
    buildings: [],
    cameras: [],
    view: { coverage: true, bands: true, volumes: true, names: true },
    settingsVersion: 1,
  });
  assert.equal(emptyDesign({ ...settings, units: 'm' }).units, 'm');
  // An empty design reads back unchanged: nothing to repair, nothing lost.
  assert.deepEqual(readDesign(empty, settings), empty);
});

test('readDesign keeps a legal design and drops unknown keys', () => {
  const raw = design({
    buildings: [
      {
        id: 'b1',
        ring: SQUARE,
        wallHeightM: 4.9,
        sourceHeightM: 5,
        heightMethod: 'overture',
        wallType: 'Brick',
        origin: 'pulled',
        sourceId: 'gers-123',
        groundM: 210,
        nonsense: 'dropped',
      },
    ],
    cameras: [
      {
        id: 'c1',
        model: 'g5-bullet',
        name: 'G5 Bullet',
        lon: -96.8,
        lat: 33.05,
        mountHeightM: 3.66,
        headingDeg: 45,
        tiltDeg: 30,
        zoom: 0,
        groundM: 209.8,
        junk: true,
      },
    ],
    extra: 'dropped',
  });
  const out = readDesign(raw, settings);
  assert.deepEqual(Object.keys(out).sort(), [
    'anchor',
    'buildings',
    'cameras',
    'kind',
    'name',
    'schema',
    'settingsVersion',
    'units',
    'view',
  ]);
  assert.equal(out.buildings.length, 1);
  // wallType is preserved, not reset to the default.
  assert.equal(out.buildings[0].wallType, 'Brick');
  assert.equal(out.buildings[0].heightMethod, 'overture');
  assert.equal(out.buildings[0].origin, 'pulled');
  assert.equal(out.buildings[0].sourceId, 'gers-123');
  assert.equal(out.buildings[0].sourceHeightM, 5);
  assert.equal('nonsense' in out.buildings[0], false);
  assert.equal(out.cameras.length, 1);
  assert.equal(out.cameras[0].mountHeightM, 3.66);
  assert.equal('junk' in out.cameras[0], false);
  // A wall type the settings do not know falls back to the default.
  const odd = readDesign(
    design({ buildings: [{ ring: SQUARE, wallType: 'Titanium' }] }),
    settings,
  );
  assert.equal(odd.buildings[0].wallType, 'Metal');
  assert.equal(odd.buildings[0].wallHeightM, toM(16, 'ft'));
});

test('readDesign clamps every number to its limit', () => {
  const raw = design({
    buildings: [
      {
        ring: [
          { lon: -96.8, lat: 33.05 },
          { lon: -96.7998, lat: 33.05 },
          { lon: -96.7998, lat: 33.0502 },
        ],
        wallHeightM: -12,
        groundM: 1e9,
      },
      {
        ring: [
          { lon: -96.8, lat: 33.05 },
          { lon: -96.7998, lat: 33.05 },
          { lon: -96.7998, lat: 33.0502 },
        ],
        wallHeightM: 1e6,
        groundM: -1e9,
        wallType: '  Fence  ',
      },
    ],
    cameras: [
      {
        lon: -96.8,
        lat: 33.05,
        mountHeightM: 1000,
        tiltDeg: -5,
        headingDeg: -30,
        zoom: 2,
      },
      {
        lon: -96.8,
        lat: 33.05,
        mountHeightM: 0,
        tiltDeg: 400,
        headingDeg: 725,
        zoom: -1,
      },
    ],
  });
  const out = readDesign(raw, settings);
  const maxMountM = toM(settings.cameraLimits.maxMountHeightFt, 'ft');
  const minMountM = toM(settings.cameraLimits.minMountHeightFt, 'ft');
  assert.equal(out.buildings[0].wallHeightM, 0.1);
  assert.equal(out.buildings[1].wallHeightM, 1000);
  assert.equal(out.buildings[0].groundM, 10000);
  assert.equal(out.buildings[1].groundM, -1000);
  assert.equal(out.buildings[1].wallType, 'Fence');

  assert.equal(out.cameras[0].mountHeightM, maxMountM);
  assert.equal(out.cameras[0].tiltDeg, 0);
  assert.equal(out.cameras[0].headingDeg, 330);
  assert.equal(out.cameras[0].zoom, 1);
  assert.equal(out.cameras[1].mountHeightM, minMountM);
  assert.equal(out.cameras[1].tiltDeg, 90);
  assert.equal(out.cameras[1].headingDeg, 5);
  assert.equal(out.cameras[1].zoom, 0);
  // A camera with no coordinates cannot be placed, so it is not invented.
  const lost = readDesign(
    design({ cameras: [{ lon: 'x', lat: 33 }] }),
    settings,
  );
  assert.equal(lost.cameras.length, 0);
});

test('readDesign caps strings, counts and rings', () => {
  const long = 'x'.repeat(400);
  const out = readDesign(
    design({
      name: long,
      cameras: Array.from({ length: MAX_CAMERAS + 50 }, () => ({
        lon: -96.8,
        lat: 33.05,
        name: long,
      })),
      buildings: [
        ...Array.from({ length: 505 }, () => ({ ring: SQUARE })),
        {
          ring: [
            { lon: -96.8, lat: 33.05 },
            { lon: -96.7, lat: 33.05 },
          ],
        },
        {
          ring: Array.from({ length: 260 }, (_, i) => ({
            lon: -96.8 + i * 1e-6,
            lat: 33.05 + (i % 7) * 1e-6,
          })),
        },
      ],
    }),
    settings,
  );
  assert.equal(out.name.length, MAX_STRING);
  assert.equal(out.cameras.length, MAX_CAMERAS);
  assert.equal(out.cameras[0].name.length, MAX_STRING);
  // 505 valid squares, capped at 500; the 2-corner ring is dropped.
  assert.equal(out.buildings.length, 500);
  // Corners are capped at 200 per building.
  assert.ok(out.buildings.every((building) => building.ring.length <= 200));
  // An open ring that repeats its first corner as the last is closed up.
  const closed = readDesign(
    design({
      buildings: [
        {
          ring: [
            { lon: -96.8, lat: 33.05 },
            { lon: -96.7998, lat: 33.05 },
            { lon: -96.7998, lat: 33.0502 },
            { lon: -96.8, lat: 33.05 },
          ],
        },
      ],
    }),
    settings,
  );
  assert.equal(closed.buildings[0].ring.length, 3);
});

test('readDesign rejects a design it cannot read', () => {
  assert.throws(
    () => readDesign(null, settings),
    (error) => {
      assert.ok(error instanceof DesignError);
      assert.equal(error.code, 'bad-design');
      return true;
    },
  );
  assert.throws(() => readDesign([], settings), { code: 'bad-design' });
  assert.throws(() => readDesign(design({ schema: 2 }), settings), {
    code: 'newer-schema',
  });
  assert.throws(() => readDesign(design({ schema: 0 }), settings), {
    code: 'bad-design',
  });
  assert.throws(
    () => readDesign(design({ kind: 'something-else' }), settings),
    {
      code: 'bad-design',
    },
  );
  // A hostile document is refused, not repaired.
  assert.throws(() => readDesign('{"kind":"gev-site-design"}', settings), {
    code: 'bad-design',
  });
});

test('nextId fills the first free slot after the highest number', () => {
  assert.equal(nextId([], 'c'), 'c1');
  assert.equal(nextId([{ id: 'c1' }, { id: 'c2' }], 'c'), 'c3');
  assert.equal(nextId([{ id: 'c7' }, { id: 'c2' }], 'c'), 'c8');
  assert.equal(nextId([{ id: 'b4' }], 'c'), 'c1');
  assert.equal(nextId([{ id: 'cX' }, { id: 'c' }], 'c'), 'c1');
  assert.equal(nextId(null, 'b'), 'b1');
});

test('nextCameraName gives G5 Bullet, then G5 Bullet 2, then 3', () => {
  const out = emptyDesign(settings);
  assert.equal(nextCameraName(out, 'G5 Bullet'), 'G5 Bullet');
  out.cameras.push({ id: 'c1', name: 'G5 Bullet' });
  assert.equal(nextCameraName(out, 'G5 Bullet'), 'G5 Bullet 2');
  out.cameras.push({ id: 'c2', name: 'G5 Bullet 2' });
  assert.equal(nextCameraName(out, 'G5 Bullet'), 'G5 Bullet 3');
  // A freed number is reused; another model's names do not interfere.
  out.cameras[1].name = 'G5 Dome';
  assert.equal(nextCameraName(out, 'G5 Bullet'), 'G5 Bullet 2');
  assert.equal(nextCameraName(out, 'G5 Dome'), 'G5 Dome 2');
  assert.equal(nextCameraName(emptyDesign(settings), 'G5 Dome'), 'G5 Dome');
});
