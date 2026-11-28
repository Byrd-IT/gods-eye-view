import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLIGHT_GAP_S,
  FLIGHT_RESET_GAP_S,
  SAME_AREA_MAX_STEPS,
  SAME_AREA_MIN_OVERLAP,
  captureInfo,
  convexIntersectionArea,
  flightGroups,
  flightOrder,
  navPosition,
  navigable,
  overlapFraction,
  polygonArea,
  sameAreaChain,
  stepIndex,
} from './photoNav.js';

const photo = (name, extra = {}) => ({
  name,
  placed: true,
  x: 0,
  y: 0,
  z: 10,
  lat: 32.6,
  lon: -94.9,
  fwd: [0, 0, -1],
  ...extra,
});

const square = (x, y, size) => [
  [x, y],
  [x + size, y],
  [x + size, y + size],
  [x, y + size],
];

test('exports the documented constants', () => {
  assert.equal(SAME_AREA_MIN_OVERLAP, 0.3);
  assert.equal(SAME_AREA_MAX_STEPS, 200);
  assert.equal(FLIGHT_GAP_S, 900);
  assert.equal(FLIGHT_RESET_GAP_S, 120);
});

test('navigable accepts only placed photos with a full pose', () => {
  assert.equal(navigable(photo('a.JPG')), true);
  assert.equal(navigable(photo('a.JPG', { placed: false })), false);
  assert.equal(navigable(photo('')), false);
  assert.equal(navigable({ ...photo('a.JPG'), name: 7 }), false);
  assert.equal(navigable(photo('a.JPG', { x: NaN })), false);
  assert.equal(navigable(photo('a.JPG', { z: '1' })), false);
  assert.equal(navigable(photo('a.JPG', { fwd: [0, 0] })), false);
  assert.equal(navigable(photo('a.JPG', { fwd: [0, 0, Infinity] })), false);
  // No usable place on the globe: no tools (the pose could not be drawn).
  assert.equal(navigable(photo('a.JPG', { lat: undefined })), false);
  assert.equal(navigable(photo('a.JPG', { lon: NaN })), false);
  assert.equal(navigable(photo('a.JPG', { lat: 91 })), false);
  assert.equal(navigable(photo('a.JPG', { lon: -181 })), false);
  assert.equal(navigable(null), false);
  assert.equal(navigable(undefined), false);
});

test('captureInfo parses DJI names', () => {
  const info = captureInfo('DJI_20261116114418_0001_D.JPG');
  assert.equal(info.t, Date.UTC(2026, 10, 16, 11, 44, 18));
  assert.equal(info.n, 1);
});

test('captureInfo falls back to the last digit run', () => {
  assert.deepEqual(captureInfo('front_0100.JPG'), { t: null, n: 100 });
  assert.deepEqual(captureInfo('IMG_0005.JPG'), { t: null, n: 5 });
});

test('captureInfo handles names without digits and non-strings', () => {
  assert.deepEqual(captureInfo('DSC.JPG'), { t: null, n: null });
  assert.deepEqual(captureInfo(null), { t: null, n: null });
  assert.deepEqual(captureInfo(42), { t: null, n: null });
});

test('flightGroups by time splits on a large gap', () => {
  const photos = [
    photo('DJI_20261116121640_0002_D.JPG'),
    photo('DJI_20261116120000_0001_D.JPG'),
  ];
  const result = flightGroups(photos);
  assert.equal(result.byTime, true);
  assert.deepEqual(result.groups, [[1], [0]]);
});

test('flightGroups by time splits on a counter reset after 200 s', () => {
  const photos = [
    photo('DJI_20261116120000_0100_D.JPG'),
    photo('DJI_20261116120320_0001_D.JPG'),
  ];
  const result = flightGroups(photos);
  assert.equal(result.byTime, true);
  assert.deepEqual(result.groups, [[0], [1]]);
});

test('flightGroups by time keeps a quick counter reset in one flight', () => {
  const photos = [
    photo('DJI_20261116120000_0100_D.JPG'),
    photo('DJI_20261116120010_0001_D.JPG'),
  ];
  const result = flightGroups(photos);
  assert.equal(result.byTime, true);
  assert.deepEqual(result.groups, [[0, 1]]);
});

test('flightGroups without times treats 998,999,001 as one flight', () => {
  const photos = [
    photo('AA_0998.JPG'),
    photo('AB_0999.JPG'),
    photo('AC_0001.JPG'),
  ];
  const result = flightGroups(photos);
  assert.equal(result.byTime, false);
  assert.deepEqual(result.groups, [[0, 1, 2]]);
});

test('flightGroups without times starts a flight at 0005 after 0100', () => {
  const photos = [photo('front_0100.JPG'), photo('west_0005.JPG')];
  const result = flightGroups(photos);
  assert.equal(result.byTime, false);
  assert.deepEqual(result.groups, [[0], [1]]);
});

test('flightGroups honours flightDate and skips unplaced photos', () => {
  const photos = [
    photo('DJI_20261116120000_0001_D.JPG', { flight_date: '20261116' }),
    photo('DJI_20261116120001_0002_D.JPG', { flight_date: '20261117' }),
    photo('DJI_20261116120002_0003_D.JPG', {
      flight_date: '20261116',
      placed: false,
    }),
    photo('DJI_20261116120003_0004_D.JPG', { flight_date: '20261116' }),
  ];
  const result = flightGroups(photos, '20261116');
  assert.deepEqual(result.groups, [[0, 3]]);
});

test('flightOrder returns only the anchor flight', () => {
  const photos = [
    photo('DJI_20261116120000_0001_D.JPG', { flight_date: '20261116' }),
    photo('DJI_20261116120005_0002_D.JPG', { flight_date: '20261116' }),
    photo('DJI_20261116130000_0003_D.JPG', { flight_date: '20261116' }),
  ];
  assert.deepEqual(flightOrder(photos, 0), [0, 1]);
  assert.deepEqual(flightOrder(photos, 2), [2]);
});

test('flightOrder returns [] for an unplaced anchor', () => {
  const photos = [
    photo('DJI_20261116120000_0001_D.JPG', { flight_date: '20261116' }),
    photo('DJI_20261116120005_0002_D.JPG', {
      flight_date: '20261116',
      placed: false,
    }),
  ];
  assert.deepEqual(flightOrder(photos, 1), []);
  assert.deepEqual(flightOrder(photos, 99), []);
  assert.deepEqual(flightOrder(null, 0), []);
});

test('polygonArea is the absolute shoelace area', () => {
  assert.equal(polygonArea(square(0, 0, 10)), 100);
  assert.equal(polygonArea(square(0, 0, 10).reverse()), 100);
  assert.equal(
    polygonArea([
      [0, 0],
      [1, 1],
    ]),
    0,
  );
  assert.equal(polygonArea(null), 0);
  assert.equal(
    polygonArea([
      [0, 0],
      [1, 1],
      [NaN, 2],
    ]),
    0,
  );
});

test('overlapFraction covers identical, half and disjoint squares', () => {
  const a = square(0, 0, 10);
  const b = square(5, 0, 10);
  assert.equal(overlapFraction(a, a), 1);
  assert.equal(overlapFraction(a, b), 0.5);
  assert.equal(overlapFraction(a, square(20, 20, 10)), 0);
});

test('convexIntersectionArea ignores winding order', () => {
  const a = square(0, 0, 10);
  const b = square(5, 0, 10);
  assert.equal(convexIntersectionArea(a, b), 50);
  assert.equal(convexIntersectionArea(a.slice().reverse(), b), 50);
  assert.equal(convexIntersectionArea(a, b.slice().reverse()), 50);
  assert.equal(overlapFraction(a.slice().reverse(), b), overlapFraction(a, b));
});

test('overlap helpers return 0 for invalid input', () => {
  const a = square(0, 0, 10);
  assert.equal(overlapFraction(null, a), 0);
  assert.equal(
    overlapFraction(a, [
      [0, 0],
      [1, 1],
    ]),
    0,
  );
  assert.equal(
    convexIntersectionArea(a, [
      [0, 0],
      [1, 1],
      [NaN, 1],
    ]),
    0,
  );
  // Zero-area polygons cannot express a meaningful fraction.
  assert.equal(
    overlapFraction(
      [
        [0, 0],
        [1, 1],
        [2, 2],
      ],
      a,
    ),
    0,
  );
});

const fpMain = square(-5, -5, 10);
const fpShift = square(0, -5, 10);

const chainPhotos = () => [
  photo('a.JPG', { x: 0, y: 0, z: 0, footprint: fpMain }),
  photo('b.JPG', { x: 10, y: 0, z: 0, footprint: fpShift }),
  photo('c.JPG', { x: 3, y: 0, z: 0, footprint: fpShift }),
  photo('d.JPG', { x: 50, y: 50, z: 0, footprint: square(40, 40, 10) }),
];

test('sameAreaChain hops to the nearest overlapping photo first', () => {
  const result = sameAreaChain(chainPhotos(), 0);
  assert.deepEqual(result.list, [0, 2, 1]);
  assert.equal(result.truncated, false);
});

test('sameAreaChain respects minOverlap', () => {
  const result = sameAreaChain(chainPhotos(), 0, { minOverlap: 0.6 });
  assert.deepEqual(result.list, [0]);
  assert.equal(result.truncated, false);
});

test('sameAreaChain respects eligible()', () => {
  const result = sameAreaChain(chainPhotos(), 0, {
    eligible: (_p, j) => j !== 2,
  });
  assert.deepEqual(result.list, [0, 1]);
});

test('sameAreaChain truncates at maxSteps', () => {
  const result = sameAreaChain(chainPhotos(), 0, { maxSteps: 2 });
  assert.deepEqual(result.list, [0, 2]);
  assert.equal(result.truncated, true);
});

test('sameAreaChain ignores candidates without a valid footprint', () => {
  const photos = chainPhotos();
  photos.push(photo('e.JPG', { x: 1, y: 0, z: 0, footprint: [[0, 0]] }));
  const result = sameAreaChain(photos, 0);
  assert.deepEqual(result.list, [0, 2, 1]);
});

test('sameAreaChain returns the start alone without a footprint', () => {
  const photos = [photo('a.JPG'), photo('b.JPG', { footprint: fpMain })];
  assert.deepEqual(sameAreaChain(photos, 0), {
    list: [0],
    truncated: false,
  });
});

test('sameAreaChain returns [] when the start is not navigable', () => {
  const photos = [photo('a.JPG', { placed: false, footprint: fpMain })];
  assert.deepEqual(sameAreaChain(photos, 0), {
    list: [],
    truncated: false,
  });
  assert.deepEqual(sameAreaChain(photos, 5), {
    list: [],
    truncated: false,
  });
});

test('navPosition reports position and button availability', () => {
  const list = [5, 7, 9];
  assert.deepEqual(navPosition(list, 5), {
    position: 1,
    total: 3,
    canPrev: false,
    canNext: true,
  });
  assert.deepEqual(navPosition(list, 9), {
    position: 3,
    total: 3,
    canPrev: true,
    canNext: false,
  });
  assert.deepEqual(navPosition(list, 4), {
    position: 0,
    total: 3,
    canPrev: false,
    canNext: false,
  });
  assert.deepEqual(navPosition([], 0), {
    position: 0,
    total: 0,
    canPrev: false,
    canNext: false,
  });
  assert.deepEqual(navPosition(null, 0), {
    position: 0,
    total: 0,
    canPrev: false,
    canNext: false,
  });
});

test('stepIndex walks the list and stops at the ends', () => {
  const list = [5, 7, 9];
  assert.equal(stepIndex(list, 5, 1), 7);
  assert.equal(stepIndex(list, 7, 1), 9);
  assert.equal(stepIndex(list, 7, -1), 5);
  assert.equal(stepIndex(list, 5, -1), null);
  assert.equal(stepIndex(list, 9, 1), null);
  assert.equal(stepIndex(list, 4, 1), null);
  assert.equal(stepIndex(list, 7, 0), null);
  assert.equal(stepIndex(list, 7, 2), null);
  assert.equal(stepIndex(list, 7, '1'), null);
  assert.equal(stepIndex(null, 7, 1), null);
});
