import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_BOX_SIDE_M,
  SQ_M_PER_ACRE,
  boxRing,
  cleanRing,
  defaultAreaName,
  editInput,
  formatAcres,
  formatSavedDate,
  ringAcres,
  ringBounds,
  shapeFromBox,
  shapeFromEdit,
  shapeFromRing,
  validateAreaBox,
} from './geometry.js';
import { metersPerDegree } from '../dronePlan/geo.js';

const BOX = { west: -94.96, south: 32.6, east: -94.95, north: 32.61 };

test('ringAcres: a 0.01 x 0.01 degree box at 32.6 N matches the metre grid', () => {
  const m = metersPerDegree(32.605);
  const expected = (0.01 * m.lon * 0.01 * m.lat) / SQ_M_PER_ACRE;
  const got = ringAcres(boxRing(BOX));
  assert(Math.abs(got - expected) / expected < 0.001, `${got} vs ${expected}`);
  // About 257 acres: a sanity anchor in plain numbers.
  assert(got > 250 && got < 265, String(got));
});

test('ringAcres: orientation, too few points and bad points', () => {
  const ring = boxRing(BOX);
  assert(Math.abs(ringAcres([...ring].reverse()) - ringAcres(ring)) < 1e-9);
  assert.equal(ringAcres(ring.slice(0, 2)), 0);
  assert.equal(ringAcres([]), 0);
  assert.equal(ringAcres(null), 0);
  assert.equal(ringAcres([...ring, { lon: NaN, lat: 1 }]), 0);
  assert.equal(ringAcres([...ring, { lon: 200, lat: 1 }]), 0);
});

test('ringAcres and ringBounds: a ring across the antimeridian', () => {
  const ring = [
    { lon: 179.995, lat: 0 },
    { lon: -179.995, lat: 0 },
    { lon: -179.995, lat: 0.01 },
    { lon: 179.995, lat: 0.01 },
  ];
  const plain = [
    { lon: 0, lat: 0 },
    { lon: 0.01, lat: 0 },
    { lon: 0.01, lat: 0.01 },
    { lon: 0, lat: 0.01 },
  ];
  assert(Math.abs(ringAcres(ring) - ringAcres(plain)) < 0.01);
  const b = ringBounds(ring);
  assert(Math.abs(b.west - 179.995) < 1e-9);
  assert(Math.abs(b.east - -179.995) < 1e-9);
});

test('boxRing / shapeFromBox: SW, SE, NE, NW; ringBounds round-trips', () => {
  const shape = shapeFromBox(BOX);
  assert.equal(shape.kind, 'box');
  assert.deepEqual(shape.ring, [
    { lon: -94.96, lat: 32.6 },
    { lon: -94.95, lat: 32.6 },
    { lon: -94.95, lat: 32.61 },
    { lon: -94.96, lat: 32.61 },
  ]);
  const back = ringBounds(shape.ring);
  for (const k of ['west', 'south', 'east', 'north'])
    assert(Math.abs(back[k] - BOX[k]) < 1e-12, k);
  assert.equal(ringBounds([]), null);
});

test('shapeFromRing copies only lon/lat; cleanRing refuses bad points', () => {
  const shape = shapeFromRing([
    { lon: 1, lat: 2, height: 5, x: 3 },
    { lon: '2', lat: 2 },
    { lon: 2, lat: 3 },
  ]);
  assert.deepEqual(shape, {
    kind: 'polygon',
    ring: [
      { lon: 1, lat: 2 },
      { lon: 2, lat: 2 },
      { lon: 2, lat: 3 },
    ],
  });
  assert.equal(cleanRing('x'), null);
  assert.equal(cleanRing([{ lon: 1 }]), null);
  assert.deepEqual(shapeFromRing(null), { kind: 'polygon', ring: [] });
});

test('editInput / shapeFromEdit: box as the corner editor rect and back', () => {
  const area = { id: 'sa_0123456789abcdef', shape: shapeFromBox(BOX) };
  const input = editInput(area);
  assert.equal(input.kind, 'rect');
  assert.equal(input.id, area.id);
  assert(Math.abs(input.box.west - BOX.west) < 1e-12);
  const edited = shapeFromEdit({ kind: 'rect', box: { ...BOX, north: 32.62 } });
  assert.equal(edited.kind, 'box');
  assert.equal(edited.ring[2].lat, 32.62);
  const poly = {
    id: 'sa_0123456789abcdee',
    shape: shapeFromRing([
      { lon: 1, lat: 1 },
      { lon: 2, lat: 1 },
      { lon: 2, lat: 2 },
    ]),
  };
  const pin = editInput(poly);
  assert.equal(pin.kind, 'polygon');
  assert.deepEqual(pin.ring, poly.shape.ring);
  assert.notEqual(pin.ring, poly.shape.ring);
  assert.deepEqual(
    shapeFromEdit({ kind: 'polygon', ring: pin.ring, box: BOX }),
    poly.shape,
  );
  assert.equal(shapeFromEdit({}), null);
});

test('validateAreaBox: too small, too big, bad, swapped and normal', () => {
  assert.equal(validateAreaBox({ west: NaN }).ok, false);
  assert.equal(
    validateAreaBox({ west: 0, south: 0, east: 0.00001, north: 0.00001 })
      .reason,
    'degenerate',
  );
  const deg = (MAX_BOX_SIDE_M * 1.1) / 111_000;
  assert.equal(
    validateAreaBox({ west: 0, south: 0, east: deg, north: 0.01 }).reason,
    'too-large',
  );
  const swapped = validateAreaBox({
    west: BOX.east,
    south: BOX.north,
    east: BOX.west,
    north: BOX.south,
  });
  assert.equal(swapped.ok, true);
  assert.deepEqual(swapped.box, BOX);
});

test('defaultAreaName skips names in use (any case, trimmed)', () => {
  assert.equal(defaultAreaName([]), 'Area 1');
  assert.equal(
    defaultAreaName([{ name: ' area 1 ' }, { name: 'Area 2' }, { name: 'x' }]),
    'Area 3',
  );
  assert.equal(defaultAreaName([{ name: 'Zone 1' }], 'Zone {n}'), 'Zone 2');
  assert.equal(defaultAreaName(null), 'Area 1');
});

test('formatAcres and formatSavedDate', () => {
  assert.equal(formatAcres(12.345, 'en-US'), '12.3');
  assert.equal(formatAcres(1234.5, 'en-US'), '1,235');
  assert.equal(formatAcres(NaN, 'en-US'), '0');
  assert.equal(formatAcres(-1, 'en-US'), '0');
  assert.equal(formatSavedDate('nonsense', 'en-US'), '');
  assert.match(formatSavedDate('2026-11-25T22:00:00.000Z', 'en-US'), /2026/);
});
