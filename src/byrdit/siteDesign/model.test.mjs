import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateSettings } from './catalog.js';
import {
  DESIGN_KIND,
  DesignError,
  MAX_CAMERAS,
  MAX_CORNERS,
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
    }),
    settings,
  );
  assert.equal(out.name.length, MAX_STRING);
  assert.equal(out.cameras.length, MAX_CAMERAS);
  assert.equal(out.cameras[0].name.length, MAX_STRING);

  // Buildings are capped at MAX_BUILDINGS, and every one of them keeps its own
  // default id.
  const many = readDesign(
    design({
      buildings: Array.from({ length: 505 }, () => ({ ring: SQUARE })),
    }),
    settings,
  );
  assert.equal(many.buildings.length, 500);
  assert.equal(new Set(many.buildings.map((b) => b.id)).size, 500);

  // A ring with more corners than MAX_CORNERS is dropped whole rather than
  // truncated (a truncated ring draws walls nobody drew); exactly at the cap
  // is kept.
  const corner = (i) => ({
    lon: -96.8 + i * 1e-6,
    lat: 33.05 + (i % 7) * 1e-6,
  });
  const atCap = Array.from({ length: MAX_CORNERS }, (_, i) => corner(i));
  const overCap = Array.from({ length: MAX_CORNERS + 1 }, (_, i) => corner(i));
  const rings = readDesign(
    design({
      buildings: [{ ring: SQUARE }, { ring: overCap }, { ring: atCap }],
    }),
    settings,
  );
  assert.equal(rings.buildings.length, 2, 'the over-cap ring is gone');
  assert.equal(rings.buildings[1].ring.length, MAX_CORNERS);

  // A two-corner "ring" is not a ring.
  const flat = readDesign(
    design({
      buildings: [
        {
          ring: [
            { lon: -96.8, lat: 33.05 },
            { lon: -96.7, lat: 33.05 },
          ],
        },
      ],
    }),
    settings,
  );
  assert.equal(flat.buildings.length, 0);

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

test('readDesign makes duplicate building and camera ids unique', () => {
  const out = readDesign(
    design({
      buildings: [
        { id: 'b1', ring: SQUARE },
        { id: 'b1', ring: SQUARE },
        { id: 'b1-2', ring: SQUARE },
      ],
      cameras: [
        { id: 'c1', lon: -96.8, lat: 33.05 },
        { id: 'c1', lon: -96.8, lat: 33.05 },
        { lon: -96.8, lat: 33.05 },
      ],
    }),
    settings,
  );
  // The first entry keeps its id; a duplicate takes the first free suffix,
  // skipping any form another entry already owns.
  assert.deepEqual(
    out.buildings.map((building) => building.id),
    ['b1', 'b1-3', 'b1-2'],
  );
  assert.deepEqual(
    out.cameras.map((camera) => camera.id),
    ['c1', 'c1-2', 'c3'],
  );
  // Reading the result back changes nothing.
  assert.deepEqual(
    readDesign(out, settings).buildings.map((building) => building.id),
    out.buildings.map((building) => building.id),
  );
  assert.deepEqual(
    readDesign(out, settings).cameras.map((camera) => camera.id),
    out.cameras.map((camera) => camera.id),
  );

  // A generated default id that a saved entry already owns moves too.
  const defaults = readDesign(
    design({
      cameras: [
        { id: 'c2', lon: -96.8, lat: 33.05 },
        { lon: -96.8, lat: 33.05 },
      ],
    }),
    settings,
  );
  assert.deepEqual(
    defaults.cameras.map((camera) => camera.id),
    ['c2', 'c2-2'],
  );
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
