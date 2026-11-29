import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseEsriAscii } from './grid.js';
import {
  withLabelPoints,
  CHL_LEVELS,
  DEPTH_LEVELS_FT,
  normalizeChartedDepth,
  normalizeChlorophyll,
  normalizeCurrents,
  normalizeEtopoDepth,
  normalizeSst,
} from './normalizeGrid.js';

/** The line records of a normalizer's answer (the label points are tested apart). */
const linesOf = (records) =>
  records.filter((record) => record.geometry.type !== 'Point');

const fixtureText = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const fixture = (name) => JSON.parse(fixtureText(name));
const grid = (name) => parseEsriAscii(fixtureText(name));

/** Depth lines are published at chart depths, so the list is the contract. */
test('DEPTH_LEVELS_FT is every 10 ft to 200, then the chart steps', () => {
  assert.deepEqual(
    DEPTH_LEVELS_FT.slice(0, 20),
    [
      10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160,
      170, 180, 190, 200,
    ],
  );
  assert.deepEqual(
    DEPTH_LEVELS_FT.slice(20),
    [
      250, 300, 400, 500, 600, 800, 1000, 1200, 1500, 2000, 2500, 3000, 4000,
      5000, 6000, 8000, 10000, 12000,
    ],
  );
  assert.deepEqual(CHL_LEVELS, [0.1, 0.2, 0.3, 0.5, 1, 2, 5]);
});

// ---------------------------------------------------------------- ETOPO

const etopoGrid = () => grid('etopo-orange-beach.asc');
const etopoRecords = () =>
  linesOf(
    normalizeEtopoDepth([{ tileKey: 'gulf', grid: etopoGrid() }]).records,
  );
const feetOf = (record) => Number(record.key.split(':')[1]);

test('normalizeEtopoDepth traces only the levels the tile actually reaches', () => {
  const records = etopoRecords();
  // The fixture is a 61x60 patch of Orange Beach shelf, 10.4 m to 36.1 m deep.
  const levels = [...new Set(records.map(feetOf))].sort((a, b) => a - b);
  assert.deepEqual(levels, [40, 50, 60, 70, 80, 90, 100, 110]);

  assert.equal(records.length, 75);
  const keys = new Set(records.map((record) => record.key));
  assert.equal(keys.size, records.length);
  for (const record of records) {
    const feet = feetOf(record);
    const metres = feet / 3.28084;
    assert.equal(record.geometry.type, 'LineString');
    assert.ok(record.geometry.coordinates.length >= 3);
    assert.equal(record.properties.kind, 'Depth contour');
    assert.equal(record.properties.__gevKind, 'depth-contour');
    assert.equal(record.properties.__gevSource, 'ncei-etopo-depth');
    assert.equal(record.properties.__gevDepthM, null);
    assert.equal(
      record.properties.grid,
      'NOAA NCEI ETOPO 2022, 15 arc-second (~450 m) grid',
    );
    assert.equal(
      record.properties.name,
      feet % 6 === 0 ? `${feet} ft (${feet / 6} fm)` : `${feet} ft`,
    );
    assert.equal(
      record.properties.depth,
      `${feet} ft (${metres.toFixed(1)} m)`,
    );
    assert.equal(record.rank, 100 - feet / 10);
    // Cells stay inside the tile, whatever the interpolation does.
    for (const [lon, lat] of record.geometry.coordinates) {
      assert.ok(lon > -87.8 && lon < -87.49, `lon ${lon}`);
      assert.ok(lat > 29.94 && lat < 30.21, `lat ${lat}`);
    }
  }

  const shallow = records.find((record) => feetOf(record) === 60);
  assert.equal(shallow.properties.name, '60 ft (10 fm)');
  assert.equal(shallow.properties.depth, '60 ft (18.3 m)');
  assert.equal(shallow.key, 'gulf:60:0');
  const plain = records.find((record) => feetOf(record) === 70);
  assert.equal(plain.properties.name, '70 ft');
  assert.equal(plain.rank, 93);
});

test('normalizeEtopoDepth ranks deep water last and drops land', () => {
  const ncols = 11;
  const nrows = 11;
  const values = new Float64Array(ncols * nrows);
  for (let row = 0; row < nrows; row += 1) {
    for (let col = 0; col < ncols; col += 1) {
      values[row * ncols + col] = -(200 + 40 * Math.hypot(row - 5, col - 5));
    }
  }
  // A cell at or above sea level is land, never a zero-depth contour.
  values[0] = 4;
  const deep = { ncols, nrows, xll: -90, yll: 25, cell: 0.1, values };

  const records = linesOf(
    normalizeEtopoDepth([{ tileKey: 'bowl', grid: deep }]).records,
  );
  assert.deepEqual(
    records.map((record) => record.properties.name),
    ['800 ft', '1000 ft', '1200 ft (200 fm)'],
  );
  for (const record of records) {
    assert.ok(feetOf(record) > 200);
    assert.equal(record.rank, 10);
    assert.ok(record.geometry.coordinates.length >= 3);
  }

  const land = {
    ncols: 2,
    nrows: 2,
    xll: 0,
    yll: 0,
    cell: 1,
    values: Float64Array.from([1, 2, 3, 4]),
  };
  assert.deepEqual(
    normalizeEtopoDepth([{ tileKey: 'land', grid: land }]).records,
    [],
  );
  assert.deepEqual(normalizeEtopoDepth([]).records, []);
});

// -------------------------------------------------------- charted depth

test('normalizeChartedDepth reads the ENC depth contours as chart text', () => {
  const pages = [
    { band: 'coastal', payload: fixture('enc-coastal-depth-contours.json') },
  ];
  const records = linesOf(normalizeChartedDepth(pages).records);
  assert.equal(records.length, 4);

  const first = records[0];
  assert.equal(first.key, 'coastal:6437456');
  assert.equal(first.rank, 0);
  assert.equal(first.geometry.type, 'LineString');
  assert.deepEqual(first.properties, {
    name: '60 ft (10 fm)',
    kind: 'Charted depth contour',
    depth: '60 ft (18.2 m, 10 fm)',
    chart: 'US3AL1BA.000',
    __gevKind: 'charted-depth-contour',
    __gevDepthM: null,
    __gevSource: 'noaa-enc-depth',
  });
  // SORDAT is null in this fixture, so no sourceDate is claimed.
  for (const record of records) {
    assert.equal(record.properties.sourceDate, undefined);
  }
});

test('normalizeChartedDepth drops a duplicate of the same charted object', () => {
  const page = {
    band: 'coastal',
    payload: fixture('enc-coastal-depth-contours.json'),
  };
  const once = normalizeChartedDepth([page]).records;
  const twice = normalizeChartedDepth([page, page]).records;
  assert.equal(twice.length, once.length);
  assert.deepEqual(
    twice.map((record) => record.key),
    once.map((record) => record.key),
  );
});

test('normalizeChartedDepth skips anything without a depth or a line', () => {
  const feature = ({ id, type = 'LineString', properties }) => ({
    type: 'Feature',
    id,
    geometry:
      type === 'MultiLineString'
        ? {
            type,
            coordinates: [
              [
                [0, 0],
                [1, 1],
              ],
              [
                [2, 2],
                [3, 3],
              ],
            ],
          }
        : {
            type,
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
    properties,
  });
  const payload = {
    type: 'FeatureCollection',
    features: [
      feature({
        id: 1,
        type: 'MultiLineString',
        properties: {
          OBJECTID: 1,
          VALDCO: 30.5,
          DSNM: 'US5FL1BC.000',
          SORDAT: '20240115',
        },
      }),
      feature({
        id: 2,
        type: 'Point',
        properties: { OBJECTID: 2, VALDCO: 10 },
      }),
      feature({ id: 3, properties: { OBJECTID: 3, VALDCO: null } }),
      feature({ id: 4, properties: { OBJECTID: 4, VALDCO: -1 } }),
    ],
  };

  const records = linesOf(
    normalizeChartedDepth([{ band: 'general', payload }]).records,
  );
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.key, 'general:1');
  assert.equal(record.geometry.type, 'MultiLineString');
  assert.equal(record.properties.name, '100 ft (16.7 fm)');
  assert.equal(record.properties.depth, '100 ft (30.5 m, 16.7 fm)');
  assert.equal(record.properties.chart, 'US5FL1BC.000');
  assert.equal(record.properties.sourceDate, '2024-01-15');
});

// ------------------------------------------------------------------ SST

const sstRecords = () => normalizeSst(grid('mur-sst-patch.asc'), '2026-11-27');

test('normalizeSst draws whole-degree Fahrenheit isotherms', () => {
  const { records: all, dataAsOf } = sstRecords();
  const records = linesOf(all);
  assert.equal(dataAsOf, '2026-11-27');
  // The patch runs 20.9 C to 27.2 C, so 70 F to 81 F is where lines exist.
  const levels = [
    ...new Set(records.map((record) => Number(record.key.split(':')[0]))),
  ].sort((a, b) => a - b);
  assert.deepEqual(levels, [70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81]);
  assert.equal(records.length, 39);

  for (const record of records) {
    const fahrenheit = Number(record.key.split(':')[0]);
    const celsius = ((fahrenheit - 32) * 5) / 9;
    assert.match(record.properties.name, /^\d+ °F$/);
    assert.equal(record.properties.name, `${fahrenheit} °F`);
    assert.equal(record.properties.kind, 'Sea temperature line');
    assert.equal(
      record.properties.temperature,
      `${fahrenheit} °F (${celsius.toFixed(1)} °C)`,
    );
    assert.equal(
      record.properties.product,
      'NASA JPL MUR SST (GHRSST L4, daily)',
    );
    assert.equal(record.properties.__gevKind, 'isotherm');
    assert.equal(record.properties.__gevSource, 'nasa-mur-sst');
    assert.equal(record.properties.__gevDepthM, null);
    assert.equal(record.rank, 0);
    assert.equal(record.geometry.type, 'LineString');
    assert.ok(record.geometry.coordinates.length >= 2);
  }
  assert.equal(records[0].properties.temperature, '70 °F (21.1 °C)');
});

// ---------------------------------------------------------- chlorophyll

test('normalizeChlorophyll keeps only the published water-colour levels', () => {
  const { records: all, dataAsOf } = normalizeChlorophyll(
    grid('modis-chl-patch.asc'),
    '2026-11-21',
  );
  const records = linesOf(all);
  assert.equal(dataAsOf, '2026-11-21');
  assert.equal(records.length, 12);
  const levels = [
    ...new Set(records.map((record) => Number(record.key.split(':')[0]))),
  ].sort((a, b) => a - b);
  assert.deepEqual(levels, [0.2, 0.3, 0.5]);
  for (const level of levels) assert.ok(CHL_LEVELS.includes(level));

  for (const record of records) {
    const level = Number(record.key.split(':')[0]);
    assert.equal(record.properties.name, `${level} mg/m³`);
    assert.equal(record.properties.kind, 'Water colour line');
    assert.equal(record.properties.chlorophyll, `${level} mg/m³`);
    assert.equal(
      record.properties.meaning,
      'Lower = bluer, clearer water; higher = greener water',
    );
    assert.equal(
      record.properties.product,
      'NASA MODIS Aqua chlorophyll-a, 8-day composite (4 km)',
    );
    assert.equal(record.properties.__gevKind, 'chlorophyll-line');
    assert.equal(record.properties.__gevSource, 'nasa-modis-chl');
    assert.equal(record.properties.__gevDepthM, null);
    assert.equal(record.geometry.type, 'LineString');
  }
});

// -------------------------------------------------------------- currents

const currents = () =>
  normalizeCurrents(
    grid('synthetic-currents-u.asc'),
    grid('synthetic-currents-v.asc'),
    '2026-11-27',
  );

test('normalizeCurrents points one arrow the way the water flows', () => {
  const { records, dataAsOf } = currents();
  assert.equal(dataAsOf, '2026-11-27');
  assert.equal(records.length, 3);

  const east = records.find((record) => record.key === '28.500,-88.000');
  assert.equal(east.properties.name, '1.0 kt E');
  assert.equal(east.properties.speed, '1.0 kt (0.50 m/s)');
  assert.equal(east.properties.direction, 'toward E (90°)');
  assert.equal(east.properties.kind, 'Surface current');
  assert.equal(
    east.properties.product,
    'NOAA CoastWatch blended NRT geostrophic + Ekman currents (0.25°, daily)',
  );
  assert.equal(east.properties.__gevKind, 'current');
  assert.equal(east.properties.__gevSource, 'noaa-currents');
  assert.equal(east.properties.__gevDepthM, null);
  assert.equal(east.rank, 50);

  const south = records.find((record) => record.key === '28.500,-87.750');
  assert.equal(south.properties.name, '0.6 kt S');
  assert.equal(south.properties.direction, 'toward S (180°)');
  assert.equal(south.rank, 30);

  const northeast = records.find((record) => record.key === '28.000,-87.250');
  assert.equal(northeast.properties.name, '0.8 kt NE');
  assert.equal(northeast.properties.direction, 'toward NE (45°)');
});

test('normalizeCurrents draws a five point arrow and skips dead or missing cells', () => {
  const { records } = currents();
  const keys = records.map((record) => record.key);
  // 0.01 m/s is under the floor, and the NaN cell has no direction at all.
  assert.deepEqual(keys, [
    '28.500,-88.000',
    '28.500,-87.750',
    '28.000,-87.250',
  ]);

  const east = records[0];
  assert.deepEqual(east.geometry.type, 'LineString');
  const [tail, tip, barbLeft, tipAgain, barbRight] = east.geometry.coordinates;
  assert.equal(east.geometry.coordinates.length, 5);
  assert.deepEqual(tail, [-88, 28.5]);
  assert.deepEqual(tipAgain, tip);
  // 0.5 m/s clamps to the longest arrow: 0.25 deg, widened for the latitude.
  assert.ok(
    Math.abs(tip[0] - (-88 + 0.25 / Math.cos((28.5 * Math.PI) / 180))) < 1e-5,
  );
  assert.equal(tip[1], 28.5);
  assert.ok(barbLeft[0] < tip[0] && barbRight[0] < tip[0]);
  assert.ok(barbLeft[1] < tip[1] && barbRight[1] > tip[1]);
});

test('normalizeCurrents returns nothing when the two grids do not match', () => {
  const u = grid('synthetic-currents-u.asc');
  const v = grid('synthetic-currents-v.asc');
  assert.deepEqual(normalizeCurrents(u, { ...v, ncols: 3 }).records, []);
  assert.deepEqual(normalizeCurrents(u, { ...v, cell: 0.5 }).records, []);
  assert.deepEqual(normalizeCurrents(u, null).records, []);
});

// -------------------------------------------------------------- label points

test('withLabelPoints puts a named point on the middle of each long contour', () => {
  const line = (key, coordinates) => ({
    key,
    geometry: { type: 'LineString', coordinates },
    rank: 7,
    properties: { name: '60 ft (10 fm)', kind: 'Depth contour' },
  });
  const long = line('a', [
    [-88, 30],
    [-87.9, 30],
    [-87.8, 30],
  ]);
  const tiny = line('b', [
    [-88, 30],
    [-87.999, 30],
  ]);
  const multi = {
    key: 'c',
    geometry: {
      type: 'MultiLineString',
      coordinates: [
        [
          [-88, 30],
          [-87.995, 30],
        ],
        [
          [-87, 30],
          [-86.9, 30],
          [-86.8, 30.2],
        ],
      ],
    },
    rank: 0,
    properties: { name: '30 ft (5 fm)' },
  };
  const out = withLabelPoints([long, tiny, multi]);
  const points = out.filter((record) => record.geometry.type === 'Point');
  assert.equal(out.length, 3 + 2, 'the tiny line gets no label');
  assert.deepEqual(
    out.slice(0, 3).map((record) => record.key),
    ['a', 'b', 'c'],
    'the lines come first, untouched',
  );
  assert.deepEqual(
    points.map((record) => record.key),
    ['a:label', 'c:label'],
  );
  // Half way along 0.2 degrees of longitude is the middle vertex.
  assert.deepEqual(points[0].geometry.coordinates, [-87.9, 30]);
  assert.equal(points[0].rank, 7);
  assert.equal(points[0].properties.name, '60 ft (10 fm)');
  assert.notEqual(points[0].properties, long.properties, 'copied, not shared');
  // A multi-line is labelled on its longest part.
  assert.ok(points[1].geometry.coordinates[0] > -87.1);
});

test('the depth, temperature and water-colour normalizers label their lines, currents do not', () => {
  const depth = normalizeEtopoDepth([
    { tileKey: 'gulf', grid: etopoGrid() },
  ]).records;
  assert.ok(depth.some((record) => record.geometry.type === 'Point'));
  const labelled = depth.find((record) => record.key.endsWith(':label'));
  assert.match(labelled.properties.name, /^\d+ ft/);
  assert.equal(labelled.properties.__gevKind, 'depth-contour');
  const keys = depth.map((record) => record.key);
  assert.equal(new Set(keys).size, keys.length, 'keys are unique');
  const arrows = currents().records;
  assert.ok(arrows.every((record) => record.geometry.type === 'LineString'));
});
