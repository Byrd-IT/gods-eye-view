/**
 * Pure normalizers for the Byrd-IT ocean contour layers: ETOPO depth, charted
 * ENC depth, MUR sea surface temperature, MODIS chlorophyll and NOAA blended
 * currents.
 *
 * Nothing here touches the network or the filesystem. A record is
 * `{ key, geometry, rank, properties }`, exactly like `./normalize.js`, so the
 * layer route and the click card treat these lines like every other layer.
 */

import { cellLonLat, contourLines, simplifyLine } from './grid.js';

const FT_PER_M = 3.28084;
const M_PER_FATHOM = 1.8288;

/** Depth lines are traced at these chart depths, in feet. */
export const DEPTH_LEVELS_FT = [
  10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170,
  180, 190, 200, 250, 300, 400, 500, 600, 800, 1000, 1200, 1500, 2000, 2500,
  3000, 4000, 5000, 6000, 8000, 10000, 12000,
];

/** Chlorophyll lines are traced at these concentrations, in mg/m³. */
export const CHL_LEVELS = [0.1, 0.2, 0.3, 0.5, 1, 2, 5];

/** Grids are one or two kilometres wide here, so the tolerance is small. */
const DEPTH_TOLERANCE = 0.0005;
const WATER_TOLERANCE = 0.002;

/** Below this the blended product is noise, not a current. */
const MIN_CURRENT_SPEED_MS = 0.02;
const KNOTS_PER_MS = 1.943844;
/** An arrow is half the speed in degrees, but never a dot and never a smear. */
const ARROW_DEG_PER_KNOT = 0.5;
const ARROW_MIN_DEG = 0.04;
const ARROW_MAX_DEG = 0.25;
const BARB_FRACTION = 0.25;
const BARB_ANGLE_DEG = 150;

const COMPASS = [
  'N',
  'NNE',
  'NE',
  'ENE',
  'E',
  'ESE',
  'SE',
  'SSE',
  'S',
  'SSW',
  'SW',
  'WSW',
  'W',
  'WNW',
  'NW',
  'NNW',
];

/** A contour shorter than this (degrees of path) gets no label point. */
const MIN_LABELLED_LINE_DEG = 0.01;

/** Path length of a coordinate list, in degrees. */
function pathLength(coords) {
  let total = 0;
  for (let i = 1; i < coords.length; i += 1)
    total += Math.hypot(
      coords[i][0] - coords[i - 1][0],
      coords[i][1] - coords[i - 1][1],
    );
  return total;
}

/** The point half way along a coordinate list (by path length). */
function midpointOf(coords) {
  const half = pathLength(coords) / 2;
  let walked = 0;
  for (let i = 1; i < coords.length; i += 1) {
    const step = Math.hypot(
      coords[i][0] - coords[i - 1][0],
      coords[i][1] - coords[i - 1][1],
    );
    if (walked + step >= half && step > 0) {
      const t = (half - walked) / step;
      return [
        Number(
          (coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t).toFixed(5),
        ),
        Number(
          (coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t).toFixed(5),
        ),
      ];
    }
    walked += step;
  }
  return coords[0];
}

/**
 * The map draws a line without text, so each contour long enough to read gets
 * a second record: a point on its middle carrying the same name and facts.
 * The layer shows it as a labelled pin ("60 ft (10 fm)"), so the value of a
 * line is on the map, not only in its click card.
 *
 * @param {object[]} records - Line records.
 * @returns {object[]} The lines followed by their label points.
 */
export function withLabelPoints(records) {
  const labels = [];
  for (const record of records) {
    const geometry = record.geometry;
    const parts =
      geometry?.type === 'LineString'
        ? [geometry.coordinates]
        : geometry?.type === 'MultiLineString'
          ? geometry.coordinates
          : [];
    let longest = null;
    for (const part of parts)
      if (!longest || pathLength(part) > pathLength(longest)) longest = part;
    if (!longest || longest.length < 2) continue;
    if (pathLength(longest) < MIN_LABELLED_LINE_DEG) continue;
    labels.push({
      key: `${record.key}:label`,
      geometry: { type: 'Point', coordinates: midpointOf(longest) },
      rank: record.rank,
      properties: { ...record.properties },
    });
  }
  return [...records, ...labels];
}

/**
 * ETOPO elevation grid to depth contours. Elevation is metres above sea level,
 * so depth is its negation; land (zero or positive) drops out entirely rather
 * than becoming a shoreline line at zero.
 *
 * @param {Array<{tileKey: string, grid: object}>} tiles - Parsed 15s grids.
 * @returns {{records: object[]}}
 */
export function normalizeEtopoDepth(tiles) {
  const records = [];
  const levels = DEPTH_LEVELS_FT.map((feet) => feet / FT_PER_M);
  const feetAt = new Map(
    levels.map((metres, index) => [metres, DEPTH_LEVELS_FT[index]]),
  );

  for (const tile of tiles ?? []) {
    const grid = tile?.grid;
    if (!grid?.values) continue;
    const depths = depthValues(grid);
    if (!depths) continue;
    const counts = new Map();
    const lines = contourLines({ ...grid, values: depths }, levels);
    for (const line of lines) {
      const feet = feetAt.get(line.level);
      if (feet === undefined) continue;
      const coords = simplifyLine(line.coords, DEPTH_TOLERANCE);
      if (coords.length < 3) continue;
      const index = counts.get(feet) ?? 0;
      counts.set(feet, index + 1);
      records.push({
        key: `${tile.tileKey}:${feet}:${index}`,
        geometry: { type: 'LineString', coordinates: coords },
        rank: feet <= 200 ? 100 - feet / 10 : 10,
        properties: {
          name: feet % 6 === 0 ? `${feet} ft (${feet / 6} fm)` : `${feet} ft`,
          kind: 'Depth contour',
          depth: `${feet} ft (${line.level.toFixed(1)} m)`,
          grid: 'NOAA NCEI ETOPO 2022, 15 arc-second (~450 m) grid',
          __gevKind: 'depth-contour',
          __gevDepthM: null,
          __gevSource: 'ncei-etopo-depth',
        },
      });
    }
  }
  return { records: withLabelPoints(records) };
}

/** Elevation in, depth out; `null` when no cell is below sea level. */
function depthValues(grid) {
  let wet = false;
  const values = new Float64Array(grid.values.length);
  for (let index = 0; index < values.length; index += 1) {
    const elevation = grid.values[index];
    if (Number.isFinite(elevation) && elevation < 0) {
      values[index] = -elevation;
      wet = true;
    } else {
      values[index] = NaN;
    }
  }
  return wet ? values : null;
}

/**
 * NOAA ENC `Depth_Contour_line` pages to charted depth lines. A feature is
 * worth drawing when it carries a depth; the same object charted twice in one
 * band is drawn once.
 *
 * @param {Array<{band: string, payload: object}>} pages - GeoJSON answers.
 * @returns {{records: object[]}}
 */
export function normalizeChartedDepth(pages) {
  const records = [];
  const seen = new Set();

  for (const page of pages ?? []) {
    const band = page?.band ?? '';
    for (const feature of page?.payload?.features ?? []) {
      const geometry = feature?.geometry;
      if (!['LineString', 'MultiLineString'].includes(geometry?.type)) continue;
      const published = feature.properties ?? {};
      const charted = published.VALDCO;
      if (charted === null || charted === undefined || charted === '') continue;
      const metres = Number(charted);
      if (!Number.isFinite(metres) || metres < 0) continue;
      const objectId = published.OBJECTID ?? feature.id;
      if (objectId === undefined || objectId === null) continue;
      const key = `${band}:${objectId}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const feet = Math.round(metres * FT_PER_M);
      const fathoms = fathomText(metres);
      const properties = {
        name: `${feet} ft (${fathoms} fm)`,
        kind: 'Charted depth contour',
        depth: `${feet} ft (${metreText(metres)} m, ${fathoms} fm)`,
      };
      const chart =
        typeof published.DSNM === 'string' ? published.DSNM.trim() : '';
      if (chart) properties.chart = chart;
      const sourceDate = encDate(published.SORDAT);
      if (sourceDate) properties.sourceDate = sourceDate;
      properties.__gevKind = 'charted-depth-contour';
      properties.__gevDepthM = null;
      properties.__gevSource = 'noaa-enc-depth';

      records.push({ key, geometry, rank: 0, properties });
    }
  }
  return { records: withLabelPoints(records) };
}

/** Fathoms to one decimal, without the pointless `.0`. */
function fathomText(metres) {
  return String(Math.round((metres / M_PER_FATHOM) * 10) / 10);
}

/** Charted metres without the float noise the service repeats. */
function metreText(metres) {
  return String(Number(metres.toFixed(4)));
}

/** ENC `SORDAT` is a `YYYYMMDD` stamp. */
function encDate(value) {
  const text =
    typeof value === 'number'
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : '';
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

/**
 * MUR analysed sea surface temperature (degrees C) to whole-degree Fahrenheit
 * isotherms.
 *
 * @param {object} grid - Parsed MUR grid.
 * @param {string|null} dataAsOf - The product's own date.
 * @returns {{records: object[], dataAsOf: string|null}}
 */
export function normalizeSst(grid, dataAsOf) {
  const records = [];
  if (!grid?.values) return { records, dataAsOf };

  const fahrenheit = new Float64Array(grid.values.length);
  let min = Infinity;
  let max = -Infinity;
  for (let index = 0; index < fahrenheit.length; index += 1) {
    const celsius = grid.values[index];
    const value = Number.isFinite(celsius) ? (celsius * 9) / 5 + 32 : NaN;
    fahrenheit[index] = value;
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min)) return { records, dataAsOf };

  const levels = [];
  for (let level = Math.floor(min); level <= Math.ceil(max); level += 1) {
    levels.push(level);
  }
  const counts = new Map();
  for (const line of contourLines({ ...grid, values: fahrenheit }, levels)) {
    const coords = simplifyLine(line.coords, WATER_TOLERANCE);
    if (coords.length < 2) continue;
    const level = line.level;
    const index = counts.get(level) ?? 0;
    counts.set(level, index + 1);
    const celsius = ((level - 32) * 5) / 9;
    records.push({
      key: `${level}:${index}`,
      geometry: { type: 'LineString', coordinates: coords },
      rank: 0,
      properties: {
        name: `${level} °F`,
        kind: 'Sea temperature line',
        temperature: `${level} °F (${celsius.toFixed(1)} °C)`,
        product: 'NASA JPL MUR SST (GHRSST L4, daily)',
        __gevKind: 'isotherm',
        __gevDepthM: null,
        __gevSource: 'nasa-mur-sst',
      },
    });
  }
  return { records: withLabelPoints(records), dataAsOf };
}

/**
 * MODIS chlorophyll-a (mg/m³) to water-colour lines at the fixed levels the
 * palette shows.
 *
 * @param {object} grid - Parsed MODIS grid, cloud gaps as NaN.
 * @param {string|null} dataAsOf - The composite's own date.
 * @returns {{records: object[], dataAsOf: string|null}}
 */
export function normalizeChlorophyll(grid, dataAsOf) {
  const records = [];
  if (!grid?.values) return { records, dataAsOf };

  const counts = new Map();
  for (const line of contourLines(grid, CHL_LEVELS)) {
    const coords = simplifyLine(line.coords, WATER_TOLERANCE);
    if (coords.length < 2) continue;
    const level = line.level;
    const index = counts.get(level) ?? 0;
    counts.set(level, index + 1);
    records.push({
      key: `${level}:${index}`,
      geometry: { type: 'LineString', coordinates: coords },
      rank: 0,
      properties: {
        name: `${level} mg/m³`,
        kind: 'Water colour line',
        chlorophyll: `${level} mg/m³`,
        meaning: 'Lower = bluer, clearer water; higher = greener water',
        product: 'NASA MODIS Aqua chlorophyll-a, 8-day composite (4 km)',
        __gevKind: 'chlorophyll-line',
        __gevDepthM: null,
        __gevSource: 'nasa-modis-chl',
      },
    });
  }
  return { records: withLabelPoints(records), dataAsOf };
}

/**
 * NOAA blended u/v current grids to one arrow per cell. The arrow points the
 * way the water flows, which is `atan2(u, v)`: north is +v, east is +u.
 *
 * @param {object} uGrid - Eastward component, m/s.
 * @param {object} vGrid - Northward component, m/s.
 * @param {string|null} dataAsOf - The product's own date.
 * @returns {{records: object[], dataAsOf: string|null}}
 */
export function normalizeCurrents(uGrid, vGrid, dataAsOf) {
  const records = [];
  if (!sameGrid(uGrid, vGrid)) return { records, dataAsOf };

  const { ncols, nrows } = uGrid;
  for (let row = 0; row < nrows; row += 1) {
    for (let col = 0; col < ncols; col += 1) {
      const index = row * ncols + col;
      const u = uGrid.values[index];
      const v = vGrid.values[index];
      if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
      const speed = Math.hypot(u, v);
      if (speed < MIN_CURRENT_SPEED_MS) continue;

      const direction = ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
      const compass = COMPASS[Math.round(direction / 22.5) % COMPASS.length];
      const [lon, lat] = cellLonLat(uGrid, row, col);
      const arrow = currentArrow(lon, lat, speed, direction);
      const knots = speed * KNOTS_PER_MS;

      records.push({
        key: `${lat.toFixed(3)},${lon.toFixed(3)}`,
        geometry: { type: 'LineString', coordinates: arrow },
        rank: Math.round(speed * 100),
        properties: {
          name: `${knots.toFixed(1)} kt ${compass}`,
          kind: 'Surface current',
          speed: `${knots.toFixed(1)} kt (${speed.toFixed(2)} m/s)`,
          direction: `toward ${compass} (${Math.round(direction)}°)`,
          product:
            'NOAA CoastWatch blended NRT geostrophic + Ekman currents (0.25°, daily)',
          __gevKind: 'current',
          __gevDepthM: null,
          __gevSource: 'noaa-currents',
        },
      });
    }
  }
  return { records, dataAsOf };
}

function sameGrid(uGrid, vGrid) {
  if (!uGrid?.values || !vGrid?.values) return false;
  if (uGrid.values.length !== vGrid.values.length) return false;
  return (
    uGrid.ncols === vGrid.ncols &&
    uGrid.nrows === vGrid.nrows &&
    uGrid.xll === vGrid.xll &&
    uGrid.yll === vGrid.yll &&
    uGrid.cell === vGrid.cell
  );
}

/** Tail, tip, two barbs back off the tip, and the tip again to close. */
function currentArrow(lon, lat, speed, direction) {
  const length = Math.min(
    Math.max(speed * ARROW_DEG_PER_KNOT, ARROW_MIN_DEG),
    ARROW_MAX_DEG,
  );
  const heading = (direction * Math.PI) / 180;
  const barb = ((direction + BARB_ANGLE_DEG) * Math.PI) / 180;
  const otherBarb = ((direction - BARB_ANGLE_DEG) * Math.PI) / 180;
  const back = length * BARB_FRACTION;

  const tip = offsetPoint(lon, lat, heading, length);
  const barbLeft = offsetPoint(tip[0], tip[1], barb, back);
  const barbRight = offsetPoint(tip[0], tip[1], otherBarb, back);

  return [[lon, lat], tip, barbLeft, tip, barbRight].map(([x, y]) => [
    roundCoordinate(x),
    roundCoordinate(y),
  ]);
}

/**
 * Move a point `distance` degrees along `radians`, keeping the arrow's length
 * the same on the ground whatever the latitude.
 */
function offsetPoint(lon, lat, radians, distance) {
  const dLon = (distance * Math.sin(radians)) / Math.cos((lat * Math.PI) / 180);
  const dLat = distance * Math.cos(radians);
  return [lon + dLon, lat + dLat];
}

function roundCoordinate(value) {
  return Math.round(value * 100000) / 100000;
}
