/**
 * Boat history spots — the pure maths behind the BOAT HISTORY panel.
 *
 * A boat's position history is a thinned list of AIS reports (one every
 * 15-20 min when stopped, one every 1.5-2 min when moving). A "visit" is a run
 * of in-band reports close enough in time and space to be one stay; several
 * boats' visits near the same water become a ranked "spot" (a fishing hole the
 * owner can turn into planner marks).
 *
 * Units: times are ms since epoch, distances nautical miles (nm), speeds knots.
 * Browser-safe: no DOM, no network, no imports — this file runs in the panel
 * and inside node:test alike.
 */

/** Every tunable default, as frozen so a panel default can never drift. */
export const DEFAULTS = Object.freeze({
  stopMaxKn: 0.25,
  minKn: 2,
  maxKn: 6,
  minMinutes: 10,
  maxGapMinutes: 30,
  driftSplitNm: 0.5,
  clusterNm: 0.1,
  homeNm: 1.0,
  homeCellNm: 0.25,
  maxSpots: 200,
  trackMaxPoints: 5000,
  trackBreakMinutes: 120,
});

/** The Gulf of Mexico view used when the caller asks for the whole gulf. */
export const GULF_BBOX = Object.freeze([-98.0, 17.5, -80.0, 31.0]);

const EARTH_RADIUS_NM = 3440.065;
const MINUTE_MS = 60 * 1000;
const DEG = Math.PI / 180;

/** Round to 2 decimals for display and for any value the UI states as fact. */
function round2(value) {
  return Math.round(value * 100) / 100;
}

/** A finite number, or null. Never lets a string, null or NaN through. */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A number from a number or a non-empty numeric string, else NaN. */
function toNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return Number.NaN;
}

/** Report time in ms, accepting an epoch number or an ISO timestamp. */
function toTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim() !== '')
    return Date.parse(value);
  return Number.NaN;
}

/**
 * Clean one boat's reports: finite t/lat/lon only, sorted by t.
 * @param {Array<{ t: number|string, lat: number, lon: number, sog?: number }>} reports
 * @returns {Array<{ t: number, lat: number, lon: number, sog: number }>}
 */
function normalizeReports(reports) {
  const rows = [];
  if (!Array.isArray(reports)) return rows;
  for (const report of reports) {
    if (!report || typeof report !== 'object') continue;
    const t = toTime(report.t);
    const lat = toNumber(report.lat);
    const lon = toNumber(report.lon);
    if (!Number.isFinite(t) || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      continue;
    }
    rows.push({ t, lat, lon, sog: report.sog });
  }
  const sorted = rows.every((row, i) => i === 0 || rows[i - 1].t <= row.t);
  if (!sorted) rows.sort((a, b) => a.t - b.t);
  return rows;
}

/** Grid cell indices for one position at a given cell size in nm. */
function cellOf(lat, lon, cellNm) {
  const latCell = Math.floor((lat * 60) / cellNm);
  const lonCell = Math.floor((lon * 60 * Math.cos(lat * DEG)) / cellNm);
  return `${latCell}:${lonCell}`;
}

/**
 * Great-circle distance in nautical miles (haversine, earth radius 3440.065 nm).
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number} distance in nm, or NaN when an input is not a number
 */
export function distanceNm(lat1, lon1, lat2, lon2) {
  const p1 = toNumber(lat1);
  const l1 = toNumber(lon1);
  const p2 = toNumber(lat2);
  const l2 = toNumber(lon2);
  if (![p1, l1, p2, l2].every(Number.isFinite)) return Number.NaN;
  const dLat = (p2 - p1) * DEG;
  const dLon = (l2 - l1) * DEG;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(p1 * DEG) * Math.cos(p2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Is a speed inside the band under test? Edges are inclusive.
 * @param {number} sog speed over ground in knots
 * @param {{ mode?: 'stopped'|'band', stopMaxKn?: number, minKn?: number, maxKn?: number }} band
 * @returns {boolean}
 */
export function inBand(sog, band) {
  const value = toNumber(sog);
  if (!Number.isFinite(value)) return false;
  const spec = band && typeof band === 'object' ? band : {};
  if (spec.mode === 'band') {
    const minKn = finiteOrNull(spec.minKn) ?? DEFAULTS.minKn;
    const maxKn = finiteOrNull(spec.maxKn) ?? DEFAULTS.maxKn;
    return value >= minKn && value <= maxKn;
  }
  const stopMaxKn = finiteOrNull(spec.stopMaxKn) ?? DEFAULTS.stopMaxKn;
  return value <= stopMaxKn;
}

/**
 * Split one boat's reports into visits: runs of consecutive in-band reports
 * where no step from the previous in-band report exceeds `maxGapMinutes`, an
 * out-of-band report ends the run, and a report farther than `driftSplitNm`
 * from the run's FIRST report starts a new run.
 *
 * @param {Array<{ t: number|string, lat: number, lon: number, sog?: number }>} reports
 * @param {{ mode?: 'stopped'|'band', stopMaxKn?: number, minKn?: number, maxKn?: number }} band
 * @param {{ minMinutes?: number, maxGapMinutes?: number, driftSplitNm?: number, stopMaxKn?: number }} [opts]
 * @returns {Array<{ start: number, end: number, n: number, lat: number, lon: number, minutes: number }>}
 */
export function segmentVisits(reports, band, opts = {}) {
  const options = { ...DEFAULTS, ...(opts || {}) };
  const spec =
    band && typeof band === 'object'
      ? band
      : { mode: 'stopped', stopMaxKn: options.stopMaxKn };
  const rows = normalizeReports(reports);
  const maxGapMs = options.maxGapMinutes * MINUTE_MS;
  const runs = [];
  let run = null;
  for (const row of rows) {
    if (!inBand(row.sog, spec)) {
      run = null;
      continue;
    }
    if (run) {
      const gap = row.t - run.lastT;
      const drift = distanceNm(run.lat0, run.lon0, row.lat, row.lon);
      if (gap > maxGapMs || !(drift <= options.driftSplitNm)) run = null;
    }
    if (!run) {
      run = {
        start: row.t,
        lastT: row.t,
        lat0: row.lat,
        lon0: row.lon,
        n: 0,
        latSum: 0,
        lonSum: 0,
      };
      runs.push(run);
    }
    run.n += 1;
    run.latSum += row.lat;
    run.lonSum += row.lon;
    run.lastT = row.t;
  }
  const visits = [];
  for (const entry of runs) {
    const minutes = (entry.lastT - entry.start) / MINUTE_MS;
    if (!(minutes >= options.minMinutes)) continue;
    visits.push({
      start: entry.start,
      end: entry.lastT,
      n: entry.n,
      lat: entry.latSum / entry.n,
      lon: entry.lonSum / entry.n,
      minutes,
    });
  }
  return visits;
}

/**
 * The boat's most-used stopped position: stopped visits are bucketed into a
 * square grid of `homeCellNm`; the cell holding the most stopped minutes wins
 * and home is that cell's minutes-weighted mean. Null under an hour of stops —
 * too little evidence to call anything a harbour.
 *
 * @param {Array<{ t: number|string, lat: number, lon: number, sog?: number }>} reports
 * @param {{ stopMaxKn?: number, minMinutes?: number, maxGapMinutes?: number, driftSplitNm?: number, homeCellNm?: number }} [opts]
 * @returns {{ lat: number, lon: number, hours: number } | null}
 */
export function homePosition(reports, opts = {}) {
  const options = { ...DEFAULTS, ...(opts || {}) };
  const visits = segmentVisits(
    reports,
    { mode: 'stopped', stopMaxKn: options.stopMaxKn },
    options,
  );
  let totalMinutes = 0;
  for (const visit of visits) totalMinutes += visit.minutes;
  if (!(totalMinutes >= 60)) return null;
  const cellNm =
    options.homeCellNm > 0 ? options.homeCellNm : DEFAULTS.homeCellNm;
  const cells = new Map();
  for (const visit of visits) {
    const key = cellOf(visit.lat, visit.lon, cellNm);
    let cell = cells.get(key);
    if (!cell) {
      cell = { minutes: 0, latWeighted: 0, lonWeighted: 0 };
      cells.set(key, cell);
    }
    cell.minutes += visit.minutes;
    cell.latWeighted += visit.lat * visit.minutes;
    cell.lonWeighted += visit.lon * visit.minutes;
  }
  let best = null;
  for (const cell of cells.values()) {
    // Strictly greater: the first cell of a tie keeps home stable run to run.
    if (!best || cell.minutes > best.minutes) best = cell;
  }
  const minutes = best.minutes;
  return {
    lat: best.latWeighted / minutes,
    lon: best.lonWeighted / minutes,
    hours: round2(minutes / 60),
  };
}

/** A usable [west, south, east, north] box, or null. */
function validArea(box) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const [w, s, e, n] = box.map(Number);
  if (![w, s, e, n].every(Number.isFinite) || w >= e || s >= n) return null;
  return [w, s, e, n];
}

/** Whether a visit's centre lies inside a [west, south, east, north] box. */
function insideBox(visit, [w, s, e, n]) {
  return visit.lat >= s && visit.lat <= n && visit.lon >= w && visit.lon <= e;
}

/** `Map` or plain object of mmsi -> reports, as `[mmsi, reports]` pairs. */
function reportEntries(reportsByMmsi) {
  if (!reportsByMmsi) return [];
  if (reportsByMmsi instanceof Map) return [...reportsByMmsi.entries()];
  return Object.entries(reportsByMmsi);
}

/**
 * Cluster every boat's visits into ranked spots.
 *
 * Each boat's home is computed from its STOPPED visits whatever band is under
 * test (with the band's own `stopMaxKn` when it is a stopped band, else the
 * option's), and visits within `homeNm` of it are dropped (GEV has no harbour
 * polygons). The survivors are leader-clustered: sorted by minutes desc, a
 * visit joins the first spot whose leader is within `clusterNm`, else it starts
 * a spot. Score is the formula the panel states:
 * `(visits + hours) * (1 + 0.5 * (boatCount - 1))` over the rounded hours.
 *
 * @param {Map<string, Array>|Object<string, Array>} reportsByMmsi
 * @param {Object} [params] DEFAULTS merged with any overrides, plus a `band`
 * @returns {{
 *   spots: Array<Object>,
 *   boats: Object<string, { reports: number, visits: number, excludedHome: number, outsideArea: number, home: Object|null }>,
 *   totalVisits: number
 * }}
 */
export function computeSpots(reportsByMmsi, params = {}) {
  const options = { ...DEFAULTS, ...(params || {}) };
  const band =
    options.band && typeof options.band === 'object'
      ? options.band
      : { mode: 'stopped', stopMaxKn: options.stopMaxKn };
  const boats = {};
  const kept = [];
  // Home is always found from STOPPED visits; when the caller asked for a
  // stopped band, its own stopMaxKn is the honest threshold for "moored" — a
  // boat reporting 0.4 kn at her berth is home under a 0.5 kn band, and the
  // default 0.25 kn must not quietly decide otherwise.
  const homeOptions =
    band.mode === 'stopped' && Number.isFinite(band.stopMaxKn)
      ? { ...options, stopMaxKn: band.stopMaxKn }
      : options;
  // `areaBox` [w, s, e, n]: the reports may cover more than the area asked
  // about (so home can be found at a dock outside a map view); only visits
  // whose centre lies inside it become spots.
  const area = validArea(options.areaBox);
  for (const [rawMmsi, reports] of reportEntries(reportsByMmsi)) {
    const mmsi = String(rawMmsi);
    const rows = normalizeReports(reports);
    const home = homePosition(rows, homeOptions);
    const visits = segmentVisits(rows, band, options);
    let keptVisits = 0;
    let excludedHome = 0;
    let outsideArea = 0;
    for (const visit of visits) {
      if (
        home &&
        distanceNm(visit.lat, visit.lon, home.lat, home.lon) <= options.homeNm
      ) {
        excludedHome += 1;
        continue;
      }
      if (area && !insideBox(visit, area)) {
        outsideArea += 1;
        continue;
      }
      keptVisits += 1;
      kept.push({ mmsi, visit });
    }
    boats[mmsi] = {
      reports: rows.length,
      visits: keptVisits,
      excludedHome,
      outsideArea,
      home,
    };
  }

  const clusterNm =
    options.clusterNm > 0 ? options.clusterNm : DEFAULTS.clusterNm;
  const ordered = kept
    .slice()
    .sort(
      (a, b) =>
        b.visit.minutes - a.visit.minutes ||
        a.visit.start - b.visit.start ||
        (a.mmsi < b.mmsi ? -1 : a.mmsi > b.mmsi ? 1 : 0),
    );
  const clusters = [];
  const grid = new Map();
  for (const item of ordered) {
    const { lat, lon } = item.visit;
    const latCell = Math.floor((lat * 60) / clusterNm);
    const lonCell = Math.floor((lon * 60 * Math.cos(lat * DEG)) / clusterNm);
    let target = null;
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const bucket = grid.get(`${latCell + dy}:${lonCell + dx}`);
        if (!bucket) continue;
        for (const index of bucket) {
          const leader = clusters[index];
          const away = distanceNm(lat, lon, leader.lat0, leader.lon0);
          if (away <= clusterNm && (target === null || index < target)) {
            target = index;
          }
        }
      }
    }
    if (target === null) {
      clusters.push({ lat0: lat, lon0: lon, items: [item] });
      const key = `${latCell}:${lonCell}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(clusters.length - 1);
      else grid.set(key, [clusters.length - 1]);
    } else {
      clusters[target].items.push(item);
    }
  }

  const built = clusters.map((cluster) => {
    let minutes = 0;
    let latWeighted = 0;
    let lonWeighted = 0;
    let first = Infinity;
    let last = -Infinity;
    const perBoatMinutes = new Map();
    for (const { mmsi, visit } of cluster.items) {
      minutes += visit.minutes;
      latWeighted += visit.lat * visit.minutes;
      lonWeighted += visit.lon * visit.minutes;
      if (visit.start < first) first = visit.start;
      if (visit.end > last) last = visit.end;
      perBoatMinutes.set(mmsi, (perBoatMinutes.get(mmsi) || 0) + visit.minutes);
    }
    const count = cluster.items.length;
    const lat = minutes > 0 ? latWeighted / minutes : cluster.lat0;
    const lon = minutes > 0 ? lonWeighted / minutes : cluster.lon0;
    const hours = round2(minutes / 60);
    const mmsis = [...perBoatMinutes.keys()].sort();
    const perBoat = {};
    for (const mmsi of mmsis) {
      perBoat[mmsi] = {
        visits: cluster.items.filter((item) => item.mmsi === mmsi).length,
        hours: round2(perBoatMinutes.get(mmsi) / 60),
      };
    }
    const boatCount = mmsis.length;
    return {
      lat,
      lon,
      visits: count,
      hours,
      boats: mmsis,
      boatCount,
      first,
      last,
      perBoat,
      score: round2((count + hours) * (1 + 0.5 * (boatCount - 1))),
    };
  });

  built.sort(
    (a, b) =>
      b.score - a.score ||
      b.visits - a.visits ||
      b.hours - a.hours ||
      a.first - b.first,
  );
  const maxSpots = options.maxSpots >= 0 ? Math.floor(options.maxSpots) : 0;
  const spots = built.slice(0, maxSpots).map((spot, index) => {
    const rank = index + 1;
    return { id: `spot-${rank}`, rank, ...spot };
  });

  return { spots, boats, totalVisits: kept.length };
}

/**
 * Track line for one boat as `[[lon, lat, t], ...]` segments, split at gaps
 * longer than `breakMinutes` and thinned so the total never exceeds
 * `maxPoints` while keeping the first and last point of every segment.
 *
 * @param {Array<{ t: number|string, lat: number, lon: number }>} reports
 * @param {{ maxPoints?: number, breakMinutes?: number }} [opts]
 * @returns {Array<Array<[number, number, number]>>}
 */
export function thinTrack(reports, opts = {}) {
  const options = { ...DEFAULTS, ...(opts || {}) };
  const rows = normalizeReports(reports);
  if (!rows.length) return [];
  const breakMs = options.breakMinutes * MINUTE_MS;
  const segments = [];
  let current = [];
  for (const row of rows) {
    if (current.length && row.t - current[current.length - 1].t > breakMs) {
      segments.push(current);
      current = [];
    }
    current.push(row);
  }
  if (current.length) segments.push(current);

  const maxPoints = Math.max(0, Math.floor(options.maxPoints));
  const total = rows.length;
  let kept = segments;
  if (total > maxPoints) {
    let stride = Math.max(1, Math.ceil(total / Math.max(1, maxPoints)));
    kept = null;
    for (let guard = 0; guard < 64 && !kept; guard += 1) {
      const candidate = segments.map((segment) => {
        if (segment.length <= 2) return segment.slice();
        const out = [];
        for (let i = 0; i < segment.length; i += 1) {
          if (i % stride === 0 || i === segment.length - 1) {
            out.push(segment[i]);
          }
        }
        if (out[out.length - 1] !== segment[segment.length - 1]) {
          out.push(segment[segment.length - 1]);
        }
        return out;
      });
      const count = candidate.reduce((sum, segment) => sum + segment.length, 0);
      if (count <= maxPoints) kept = candidate;
      else stride += 1;
    }
    // Only reachable when maxPoints cannot even hold both ends of each segment.
    if (!kept) {
      kept = segments.map((segment) => [
        segment[0],
        segment[segment.length - 1],
      ]);
      kept = kept.slice(0, Math.max(1, maxPoints));
    }
  }
  const lines = [];
  for (const segment of kept) {
    lines.push(segment.map((row) => [row.lon, row.lat, row.t]));
  }
  return lines;
}
