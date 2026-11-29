import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  cellLonLat,
  gridsFromErddapCsv,
  contourLines,
  parseErddapLastTime,
  parseEsriAscii,
  simplifyLine,
} from './grid.js';

const fixtureText = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

/** A 3x3 grid of a single high cell in the middle, one degree apart. */
const bump = (values = [0, 0, 0, 0, 1, 0, 0, 0, 0]) => ({
  ncols: 3,
  nrows: 3,
  xll: 0,
  yll: 0,
  cell: 1,
  values: Float64Array.from(values),
});

// ------------------------------------------------------- parseEsriAscii

test('parses a centre header and keeps ESRI row order', () => {
  const text = `ncols 3
nrows 2
xllcenter 10
yllcenter 20
cellsize 1
nodata_value -9999
1 2 3
4 5 6
`;
  const grid = parseEsriAscii(text);
  assert.equal(grid.ncols, 3);
  assert.equal(grid.nrows, 2);
  assert.equal(grid.xll, 10);
  assert.equal(grid.yll, 20);
  assert.equal(grid.cell, 1);
  assert.deepEqual([...grid.values], [1, 2, 3, 4, 5, 6]);
});

test('turns a corner header into the centre of the lower-left cell', () => {
  const text = `ncols 3
nrows 2
xllcorner 9.5
yllcorner 19.5
cellsize 1
1 2 3
4 5 6
`;
  const grid = parseEsriAscii(text);
  assert.equal(grid.xll, 10);
  assert.equal(grid.yll, 20);
});

test('treats a nodata value with float noise as missing', () => {
  const text = `ncols 2
nrows 2
xllcenter -88
yllcenter 28
cellsize 0.05
nodata_value -7.768000000000001
-7.768 21.5
21.5 -7.767
`;
  const grid = parseEsriAscii(text);
  assert.ok(Number.isNaN(grid.values[0]));
  assert.equal(grid.values[1], 21.5);
  assert.equal(grid.values[2], 21.5);
  // -7.767 is 0.001 away: real data, not the sentinel.
  assert.equal(grid.values[3], -7.767);
});

test('turns non-numeric cells into missing values', () => {
  const grid = parseEsriAscii(
    'ncols 2\nnrows 1\nxllcenter 0\nyllcenter 0\ncellsize 1\n1 NaN\n',
  );
  assert.equal(grid.values[0], 1);
  assert.ok(Number.isNaN(grid.values[1]));
});

test('rejects a grid whose value count does not match the header', () => {
  const header = 'ncols 3\nnrows 2\nxllcenter 10\nyllcenter 20\ncellsize 1\n';
  assert.equal(parseEsriAscii(`${header}1 2 3\n4 5\n`), null);
  assert.equal(parseEsriAscii(`${header}1 2 3\n4 5 6 7\n`), null);
});

test('rejects grids that are too large, ungeoreferenced or unusable', () => {
  const body = '1 2 3 4 5 6\n';
  const text = `ncols 3\nnrows 2\nxllcenter 10\nyllcenter 20\ncellsize 1\n${body}`;
  assert.equal(parseEsriAscii(text, { maxCells: 5 }), null);
  assert.equal(
    parseEsriAscii(
      `ncols 3\nnrows 2\nxllcenter 10\nyllcenter 20\ncellsize 0\n${body}`,
    ),
    null,
  );
  assert.equal(
    parseEsriAscii(`ncols 3\nnrows 2\nxllcenter 10\nyllcenter 20\n${body}`),
    null,
  );
  assert.equal(
    parseEsriAscii(
      'ncols 3\nnrows 2\nxllcenter 10\nyllcenter 20\ncellsize 1\n',
    ),
    null,
  );
  assert.equal(parseEsriAscii(''), null);
  assert.equal(parseEsriAscii('not a grid at all'), null);
});

// ------------------------------------------------------------ cellLonLat

test('cellLonLat walks east from the lower-left centre and north up the file', () => {
  const grid = parseEsriAscii(
    'ncols 3\nnrows 2\nxllcenter 10\nyllcenter 20\ncellsize 1\n1 2 3\n4 5 6\n',
  );
  assert.deepEqual(cellLonLat(grid, 0, 0), [10, 21]);
  assert.deepEqual(cellLonLat(grid, 1, 2), [12, 20]);
  assert.deepEqual(cellLonLat(grid, 1, 0), [10, 20]);
});

// ---------------------------------------------------------- contourLines

test('traces one closed ring around a single high cell', () => {
  const lines = contourLines(bump(), [0.5]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 0.5);
  // The diamond's corners are the midpoints of the four edges meeting the
  // centre cell (1, 1).
  assert.deepEqual(lines[0].coords, [
    [1, 1.5],
    [0.5, 1],
    [1, 0.5],
    [1.5, 1],
    [1, 1.5],
  ]);
});

test('skips every square that has a missing corner', () => {
  const holed = bump([Number.NaN, 0, 0, 0, 1, 0, 0, 0, 0]);
  const [line] = contourLines(holed, [0.5]);
  assert.equal(line.coords.length, 4);
  assert.notDeepEqual(line.coords[0], line.coords[line.coords.length - 1]);

  const closed = {
    ...bump(),
    ncols: 2,
    nrows: 2,
    values: Float64Array.from([0, Number.NaN, 0, 1]),
  };
  assert.deepEqual(contourLines(closed, [0.5]), []);
});

test('draws nothing for a level outside the grid', () => {
  assert.deepEqual(contourLines(bump(), [5]), []);
  assert.deepEqual(contourLines(bump(), [-1, 2]), []);
  assert.deepEqual(contourLines(bump(), []), []);
});

test('interpolates between cell centres and rounds to five decimals', () => {
  const grid = {
    ncols: 2,
    nrows: 2,
    xll: 0,
    yll: 0,
    cell: 1,
    values: Float64Array.from([0, 1, 0, 0]),
  };
  // One third of the way from the west edge to the high cell, so the crossing
  // lands on 0.33333... and must come back rounded.
  const [line] = contourLines(grid, [1 / 3]);
  assert.deepEqual(line.coords, [
    [0.33333, 1],
    [1, 0.33333],
  ]);
});

// ---------------------------------------------------------- simplifyLine

test('simplifyLine keeps endpoints and drops collinear points', () => {
  assert.deepEqual(
    simplifyLine(
      [
        [0, 0],
        [1, 1],
        [2, 2],
      ],
      1e-6,
    ),
    [
      [0, 0],
      [2, 2],
    ],
  );
  assert.deepEqual(
    simplifyLine(
      [
        [0, 0],
        [1, 0.01],
        [2, 0],
      ],
      0.1,
    ),
    [
      [0, 0],
      [2, 0],
    ],
  );
  assert.deepEqual(
    simplifyLine(
      [
        [0, 0],
        [1, 0.01],
        [2, 0],
      ],
      0.001,
    ),
    [
      [0, 0],
      [1, 0.01],
      [2, 0],
    ],
  );
  assert.deepEqual(
    simplifyLine([
      [0, 0],
      [1, 1],
    ]),
    [
      [0, 0],
      [1, 1],
    ],
  );
});

// ---------------------------------------------------- parseErddapLastTime

test('reads the last time of an ERDDAP csv0 answer', () => {
  assert.equal(
    parseErddapLastTime(fixtureText('mur-sst-time.csv')),
    '2026-11-27',
  );
  assert.equal(
    parseErddapLastTime(fixtureText('modis-chl-time.csv')),
    '2026-11-21',
  );
  assert.equal(
    parseErddapLastTime('time\n2026-01-02T00:00:00Z\n'),
    '2026-01-02',
  );
});

test('returns null when an ERDDAP answer holds no timestamp', () => {
  assert.equal(parseErddapLastTime('<html><body>Error</body></html>'), null);
  assert.equal(parseErddapLastTime('2026-13-45T99:99:99Z'), null);
  assert.equal(parseErddapLastTime(''), null);
  assert.equal(parseErddapLastTime(undefined), null);
});

// ------------------------------------------------------ gridsFromErddapCsv

test('gridsFromErddapCsv builds north-first grids for each variable and reads the date', () => {
  const csv = [
    'time,latitude,longitude,u_current,v_current',
    'UTC,degrees_north,degrees_east,m/s,m/s',
    '2026-11-27T00:00:00Z,24.0,-98.0,0.1,0.2',
    '2026-11-27T00:00:00Z,24.0,-97.5,NaN,0.3',
    '2026-11-27T00:00:00Z,24.5,-98.0,0.5,NaN',
    '2026-11-27T00:00:00Z,24.5,-97.5,0.7,0.8',
    '',
  ].join('\n');
  const parsed = gridsFromErddapCsv(csv, ['u_current', 'v_current']);
  assert.ok(parsed);
  assert.equal(parsed.time, '2026-11-27');
  const [u, v] = parsed.grids;
  assert.equal(u.ncols, 2);
  assert.equal(u.nrows, 2);
  assert.equal(u.xll, -98);
  assert.equal(u.yll, 24);
  assert.equal(u.cell, 0.5);
  // Row 0 is the NORTHERN row (lat 24.5), like an ESRI ASCII grid.
  assert.deepEqual(Array.from(u.values).map(String), [
    '0.5',
    '0.7',
    '0.1',
    'NaN',
  ]);
  assert.deepEqual(Array.from(v.values).map(String), [
    'NaN',
    '0.8',
    '0.2',
    '0.3',
  ]);
});

test('gridsFromErddapCsv refuses what is not a regular grid', () => {
  const header =
    'time,latitude,longitude,u_current\nUTC,degrees_north,degrees_east,m/s\n';
  assert.equal(gridsFromErddapCsv('', ['u_current']), null);
  assert.equal(gridsFromErddapCsv(header, ['u_current']), null);
  assert.equal(gridsFromErddapCsv(`${header}t,24,-98,1\n`, ['missing']), null);
  // A missing row: 3 of 4 cells.
  assert.equal(
    gridsFromErddapCsv(`${header}t,24,-98,1\nt,24,-97.5,1\nt,24.5,-98,1\n`, [
      'u_current',
    ]),
    null,
  );
  // Unequal lat/lon spacing is not a square-cell grid.
  assert.equal(
    gridsFromErddapCsv(
      `${header}t,24,-98,1\nt,24,-97,1\nt,24.5,-98,1\nt,24.5,-97,1\n`,
      ['u_current'],
    ),
    null,
  );
  // Too many cells for the cap.
  assert.equal(
    gridsFromErddapCsv(
      `${header}t,24,-98,1\nt,24,-97.5,1\nt,24.5,-98,1\nt,24.5,-97.5,1\n`,
      ['u_current'],
      { maxCells: 3 },
    ),
    null,
  );
});

test('gridsFromErddapCsv reads the real currents answer for the Gulf box', () => {
  const text = readFileSync(
    new URL('./fixtures/currents-gulf.csv', import.meta.url),
    'utf8',
  );
  const parsed = gridsFromErddapCsv(text, ['u_current', 'v_current']);
  assert.ok(parsed);
  assert.equal(parsed.time, '2026-11-27');
  const [u, v] = parsed.grids;
  assert.equal(u.cell, 0.25);
  assert.equal(u.nrows * u.ncols, 2117);
  assert.equal(u.values.length, v.values.length);
  assert.ok(Array.from(u.values).filter(Number.isFinite).length > 1000);
});
