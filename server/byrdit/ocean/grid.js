/**
 * Pure ESRI ASCII grid helpers for the Byrd-IT ocean layers.
 *
 * Nothing here touches the network or the filesystem: a grid is whatever an
 * ERDDAP `esriAscii` answer contained, and every export turns those bytes into
 * plain values. Contours are traced on cell centres with marching squares, so
 * the depth, temperature and chlorophyll layers share one implementation.
 */

/** A grid larger than this is a bad request, not a map layer. */
export const DEFAULT_MAX_CELLS = 4_000_000;

/** Grids are published in degrees; five decimals is about one metre. */
const COORD_DECIMALS = 5;
const COORD_SCALE = 10 ** COORD_DECIMALS;

/**
 * ERDDAP repeats a source's nodata sentinel with float noise in the last
 * digits, so an exact compare would leave sentinels behind as real values.
 */
const NODATA_RELATIVE_TOLERANCE = 1e-6;

const HEADER_KEYS = new Set([
  'ncols',
  'nrows',
  'xllcenter',
  'xllcorner',
  'yllcenter',
  'yllcorner',
  'cellsize',
  'nodata_value',
]);

/** Corners of a square in ESRI order: north-west, north-east, south-east,
 * south-west, as `[dRow, dCol]` from the square's northern row. */
const CORNER_OFFSETS = [
  [0, 0],
  [0, 1],
  [1, 1],
  [1, 0],
];

/**
 * Edges of the square as `[corner, corner]` pairs: top, right, bottom, left.
 * Matching the crossing pairs below keeps every case table readable.
 */
const EDGES = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 0],
];

/** Crossing edges for each marching-squares case, saddles handled apart. */
const CASE_EDGES = {
  1: [[3, 0]],
  2: [[0, 1]],
  3: [[3, 1]],
  4: [[1, 2]],
  6: [[0, 2]],
  7: [[3, 2]],
  8: [[2, 3]],
  9: [[0, 2]],
  11: [[1, 2]],
  12: [[1, 3]],
  13: [[0, 1]],
  14: [[3, 0]],
};

/** Saddles: which corners are high decides which edge pairs to join. */
const SADDLE_JOINED = [
  [0, 1],
  [2, 3],
];
const SADDLE_SPLIT = [
  [3, 0],
  [1, 2],
];

/**
 * Parse an ESRI ASCII grid (`key value` header, then row-major values).
 *
 * A header may give either the centre or the corner of the lower-left cell;
 * both are normalised to the centre. Values stay in the order the file lists
 * them, so row 0 is the northernmost row.
 *
 * @param {string} text - The body of an ERDDAP `esriAscii` answer.
 * @param {{maxCells?: number}} [options] - Largest `ncols * nrows` accepted.
 * @returns {{
 *   ncols: number,
 *   nrows: number,
 *   xll: number,
 *   yll: number,
 *   cell: number,
 *   values: Float64Array,
 * }|null} The grid, or `null` when the header or the value count is unusable.
 */
export function parseEsriAscii(text, { maxCells = DEFAULT_MAX_CELLS } = {}) {
  if (typeof text !== 'string') return null;
  const tokens = text.trim().split(/\s+/);
  if (!tokens.length || tokens[0] === '') return null;

  const header = new Map();
  let index = 0;
  while (index + 1 < tokens.length) {
    const key = tokens[index].toLowerCase();
    if (!HEADER_KEYS.has(key)) break;
    header.set(key, Number(tokens[index + 1]));
    index += 2;
  }

  const ncols = header.get('ncols');
  const nrows = header.get('nrows');
  const cell = header.get('cellsize');
  if (!Number.isInteger(ncols) || ncols <= 0) return null;
  if (!Number.isInteger(nrows) || nrows <= 0) return null;
  if (!Number.isFinite(cell) || cell <= 0) return null;
  if (ncols * nrows > maxCells) return null;

  const centreLon = header.get('xllcenter');
  const cornerLon = header.get('xllcorner');
  const centreLat = header.get('yllcenter');
  const cornerLat = header.get('yllcorner');
  const xll = Number.isFinite(centreLon)
    ? centreLon
    : Number.isFinite(cornerLon)
      ? cornerLon + cell / 2
      : NaN;
  const yll = Number.isFinite(centreLat)
    ? centreLat
    : Number.isFinite(cornerLat)
      ? cornerLat + cell / 2
      : NaN;
  if (!Number.isFinite(xll) || !Number.isFinite(yll)) return null;

  const cells = ncols * nrows;
  if (tokens.length - index !== cells) return null;

  const nodata = header.get('nodata_value');
  const hasNodata = Number.isFinite(nodata);
  const values = new Float64Array(cells);
  for (let slot = 0; slot < cells; slot += 1) {
    const value = Number(tokens[index + slot]);
    if (!Number.isFinite(value) || (hasNodata && isNodata(value, nodata))) {
      values[slot] = NaN;
    } else {
      values[slot] = value;
    }
  }
  return { ncols, nrows, xll, yll, cell, values };
}

function isNodata(value, nodata) {
  return (
    Math.abs(value - nodata) <=
    NODATA_RELATIVE_TOLERANCE * Math.max(1, Math.abs(nodata))
  );
}

/**
 * Centre of one grid cell.
 *
 * @param {{nrows: number, xll: number, yll: number, cell: number}} grid
 * @param {number} row - Zero-based, north-first row index.
 * @param {number} col - Zero-based column index.
 * @returns {[number, number]} `[lon, lat]`.
 */
export function cellLonLat(grid, row, col) {
  return [
    grid.xll + col * grid.cell,
    grid.yll + (grid.nrows - 1 - row) * grid.cell,
  ];
}

/**
 * Trace contour lines of a grid at the given levels.
 *
 * Marching squares runs on cell centres: a square with any NaN corner is
 * skipped, crossings are interpolated along the edges that straddle the level,
 * and ambiguous saddles are resolved by the square's centre average. Segments
 * are then joined into polylines, open where they leave the grid and closed
 * where they come back on themselves.
 *
 * @param {object} grid - Output of {@link parseEsriAscii}.
 * @param {number[]} levels - Values to trace.
 * @returns {Array<{level: number, coords: Array<[number, number]>}>}
 */
export function contourLines(grid, levels) {
  const lines = [];
  if (!grid?.values || grid.ncols < 2 || grid.nrows < 2) return lines;
  for (const raw of levels ?? []) {
    const level = Number(raw);
    if (!Number.isFinite(level)) continue;
    for (const coords of joinSegments(cellSegments(grid, level))) {
      if (coords.length >= 2) lines.push({ level, coords });
    }
  }
  return lines;
}

function cellSegments(grid, level) {
  const { ncols, nrows, cell, xll, yll, values } = grid;
  const segments = [];
  for (let row = 0; row < nrows - 1; row += 1) {
    for (let col = 0; col < ncols - 1; col += 1) {
      const corners = [
        values[row * ncols + col],
        values[row * ncols + col + 1],
        values[(row + 1) * ncols + col + 1],
        values[(row + 1) * ncols + col],
      ];
      if (corners.some((value) => !Number.isFinite(value))) continue;
      let mask = 0;
      for (let corner = 0; corner < 4; corner += 1) {
        if (corners[corner] >= level) mask |= 1 << corner;
      }
      if (mask === 0 || mask === 15) continue;

      const points = CORNER_OFFSETS.map(([dRow, dCol]) => [
        xll + (col + dCol) * cell,
        yll + (nrows - 1 - (row + dRow)) * cell,
      ]);
      const crossing = (edge) => {
        const [a, b] = EDGES[edge];
        return interpolate(points[a], corners[a], points[b], corners[b], level);
      };

      let pairs;
      if (mask === 5 || mask === 10) {
        const centre = (corners[0] + corners[1] + corners[2] + corners[3]) / 4;
        if (mask === 5) {
          pairs = centre >= level ? SADDLE_JOINED : SADDLE_SPLIT;
        } else {
          pairs = centre >= level ? SADDLE_SPLIT : SADDLE_JOINED;
        }
      } else {
        pairs = CASE_EDGES[mask] ?? [];
      }

      for (const [first, second] of pairs) {
        const start = roundPoint(crossing(first));
        const end = roundPoint(crossing(second));
        if (start[0] === end[0] && start[1] === end[1]) continue;
        segments.push([start, end]);
      }
    }
  }
  return segments;
}

function interpolate(start, startValue, end, endValue, level) {
  const span = endValue - startValue;
  const t = span === 0 ? 0.5 : (level - startValue) / span;
  return [
    start[0] + (end[0] - start[0]) * t,
    start[1] + (end[1] - start[1]) * t,
  ];
}

function roundPoint(point) {
  return [
    Math.round(point[0] * COORD_SCALE) / COORD_SCALE,
    Math.round(point[1] * COORD_SCALE) / COORD_SCALE,
  ];
}

/** Join marching-squares segments into polylines, walking both ways. */
function joinSegments(segments) {
  const used = new Array(segments.length).fill(false);
  const byPoint = new Map();
  const remember = (key, index) => {
    const list = byPoint.get(key);
    if (list) list.push(index);
    else byPoint.set(key, [index]);
  };
  const keyOf = (point) => `${point[0]},${point[1]}`;
  for (let index = 0; index < segments.length; index += 1) {
    const [start, end] = segments[index];
    remember(keyOf(start), index);
    remember(keyOf(end), index);
  }
  const farEnd = (index, key) =>
    keyOf(segments[index][0]) === key ? segments[index][1] : segments[index][0];

  const lines = [];
  for (let seed = 0; seed < segments.length; seed += 1) {
    if (used[seed]) continue;
    used[seed] = true;
    const coords = [segments[seed][0], segments[seed][1]];

    for (;;) {
      const key = keyOf(coords[coords.length - 1]);
      const next = (byPoint.get(key) ?? []).find((index) => !used[index]);
      if (next === undefined) break;
      used[next] = true;
      coords.push(farEnd(next, key));
    }
    for (;;) {
      const key = keyOf(coords[0]);
      const next = (byPoint.get(key) ?? []).find((index) => !used[index]);
      if (next === undefined) break;
      used[next] = true;
      coords.unshift(farEnd(next, key));
    }
    lines.push(coords);
  }
  return lines;
}

/**
 * Douglas-Peucker simplification in degrees; both endpoints are always kept.
 *
 * @param {Array<[number, number]>} coords
 * @param {number} [tolerance] - Perpendicular distance in degrees.
 * @returns {Array<[number, number]>}
 */
export function simplifyLine(coords, tolerance = 0) {
  const points = Array.isArray(coords) ? coords : [];
  if (points.length <= 2 || !(tolerance > 0)) return points.slice();

  const limit = tolerance * tolerance;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const pending = [[0, points.length - 1]];
  while (pending.length) {
    const [first, last] = pending.pop();
    let farthest = -1;
    let farthestDistance = limit;
    for (let index = first + 1; index < last; index += 1) {
      const distance = segmentDistanceSquared(
        points[index],
        points[first],
        points[last],
      );
      if (distance > farthestDistance) {
        farthestDistance = distance;
        farthest = index;
      }
    }
    if (farthest === -1) continue;
    keep[farthest] = 1;
    pending.push([first, farthest], [farthest, last]);
  }

  const simplified = [];
  for (let index = 0; index < points.length; index += 1) {
    if (keep[index]) simplified.push(points[index]);
  }
  return simplified;
}

function segmentDistanceSquared(point, start, end) {
  let x = start[0];
  let y = start[1];
  const dx = end[0] - x;
  const dy = end[1] - y;
  if (dx !== 0 || dy !== 0) {
    const t = ((point[0] - x) * dx + (point[1] - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = end[0];
      y = end[1];
    } else if (t > 0) {
      x += dx * t;
      y += dy * t;
    }
  }
  const offsetX = point[0] - x;
  const offsetY = point[1] - y;
  return offsetX * offsetX + offsetY * offsetY;
}

const ISO_STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/;

/**
 * Date of the first ISO timestamp line of an ERDDAP `csv0?time[(last)]`
 * answer, which is how every grid source says which day it published.
 *
 * @param {string} text - The answer body.
 * @returns {string|null} `YYYY-MM-DD`, or `null` when no line is a timestamp.
 */
export function parseErddapLastTime(text) {
  if (typeof text !== 'string') return null;
  for (const line of text.split('\n')) {
    const match = ISO_STAMP.exec(line.trim());
    if (!match) continue;
    const [, year, month, day, hour, minute, second] = match;
    if (Number(month) < 1 || Number(month) > 12) continue;
    if (Number(day) < 1 || Number(day) > 31) continue;
    if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 60) {
      continue;
    }
    return `${year}-${month}-${day}`;
  }
  return null;
}

/**
 * Two (or one) variables of an ERDDAP `.csv` grid answer as ESRI-style
 * grids. The answer is `time,latitude,longitude,<var>...` rows (a units row
 * follows the header); the latitude and longitude values must form a regular
 * grid, and a variable value that is not a number is NaN.
 *
 * @param {string} text - The csv body.
 * @param {string[]} names - Variable column names, in the order wanted.
 * @param {{maxCells?: number}} [options]
 * @returns {{grids: Array<object>, time: string|null}|null} One grid per name
 *   (row 0 = north, as parseEsriAscii) and the first row's timestamp, or null
 *   when the text is not such a grid.
 */
export function gridsFromErddapCsv(
  text,
  names,
  { maxCells = DEFAULT_MAX_CELLS } = {},
) {
  if (typeof text !== 'string' || !Array.isArray(names) || !names.length)
    return null;
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  if (lines.length < 3) return null;
  const header = lines[0].split(',').map((cell) => cell.trim());
  const timeAt = header.indexOf('time');
  const latAt = header.indexOf('latitude');
  const lonAt = header.indexOf('longitude');
  const valueAt = names.map((name) => header.indexOf(name));
  if (latAt < 0 || lonAt < 0 || valueAt.some((at) => at < 0)) return null;
  const rows = [];
  const lats = new Set();
  const lons = new Set();
  for (let i = 2; i < lines.length; i += 1) {
    const cells = lines[i].split(',');
    if (cells.length < header.length) return null;
    const lat = Number(cells[latAt]);
    const lon = Number(cells[lonAt]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    lats.add(lat);
    lons.add(lon);
    rows.push({ lat, lon, cells });
  }
  const sortedLats = [...lats].sort((a, b) => a - b);
  const sortedLons = [...lons].sort((a, b) => a - b);
  const nrows = sortedLats.length;
  const ncols = sortedLons.length;
  if (nrows < 2 || ncols < 2 || nrows * ncols > maxCells) return null;
  if (rows.length !== nrows * ncols) return null;
  const cell = (sortedLats[nrows - 1] - sortedLats[0]) / (nrows - 1);
  const cellLon = (sortedLons[ncols - 1] - sortedLons[0]) / (ncols - 1);
  if (!(cell > 0) || Math.abs(cell - cellLon) > cell * 1e-3) return null;
  const rowOf = new Map(
    sortedLats.map((lat, index) => [lat, nrows - 1 - index]),
  );
  const colOf = new Map(sortedLons.map((lon, index) => [lon, index]));
  const grids = names.map(() => ({
    ncols,
    nrows,
    xll: sortedLons[0],
    yll: sortedLats[0],
    cell,
    values: new Float64Array(nrows * ncols).fill(Number.NaN),
  }));
  for (const row of rows) {
    const at = rowOf.get(row.lat) * ncols + colOf.get(row.lon);
    names.forEach((_, index) => {
      const value = Number(row.cells[valueAt[index]]);
      grids[index].values[at] = Number.isFinite(value) ? value : Number.NaN;
    });
  }
  const time = timeAt >= 0 ? (lines[2].split(',')[timeAt] ?? '').trim() : '';
  return { grids, time: parseErddapLastTime(time) };
}
