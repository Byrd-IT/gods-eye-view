// Byrd-IT: one boat history run — the ES work, the merge, the limits and the
// small result cache behind POST /api/byrdit/boats/history (card t_18bdc983).
//
// The design contract fixes four things this module owns:
//   - the two AIS streams (NOAA archive, live AISStream) are queried
//     SEPARATELY, each with an mmsi list AND an @timestamp range AND the area
//     box: the comma pair 504s at the proxy on big aggregations;
//   - per stream, one size-0 terms agg counts every report in the range and,
//     through an `inArea` sub-agg, the ones inside the box;
//   - the streams are merged per boat and two reports closer than 1 s
//     collapsed, because the archive and the recorder overlap;
//   - the spots are computed by the pure module spots.js, injected here (the
//     panel owns it), never re-implemented.
//
// Admission: one run per user at a time, two globally, ten per user per
// minute; an identical normalised body within 10 minutes is answered from a
// 20-entry LRU cache without touching ES. Every over-limit answer is 429
// { error: 'busy' | 'rate' } with a fixed message.

import {
  GULF_BBOX,
  HISTORY_SOURCE,
  MAX_REPORT_ROWS,
  countQuery,
  historyQuery,
  parseCountAnswer,
  parseLocation,
  validBbox,
} from './esQueries.js';
import { BoatsError } from './store.js';
import {
  VESSEL_STREAMS,
  vesselSourcePlan,
} from '../../../src/byrdit/history/vesselRouting.js';

/**
 * The two historical AIS streams, one index per query. The `vessels` comma
 * pair must never be used: the proxy 504s on the big aggregations it would
 * issue. The reads themselves come from vesselSourcePlan(), which adds the
 * quarterly NOAA index inside a verified range (t_b70503ac).
 */
export const STREAMS = Object.freeze({
  noaa: VESSEL_STREAMS.weekly,
  live: VESSEL_STREAMS.live,
});

export const HISTORY_LIMITS = Object.freeze({
  maxMmsi: 10,
  maxSpanDays: 366,
  minMinutes: [1, 720],
  clusterNm: [0.02, 2],
  homeNm: [0, 10],
  maxKn: 80,
  stopMaxKn: 20,
  perUserRunning: 1,
  globalRunning: 2,
  perUserPerMinute: 10,
  cacheEntries: 20,
  cacheTtlMs: 600_000,
  dedupeMs: 1000,
});

/**
 * The spots.js DEFAULTS the answer's `rules` restates and the run passes
 * through. Spots.js merges its own DEFAULTS; these are the same numbers
 * (DESIGN 'spots.js') and are the only copy in the server.
 */
export const RULE_DEFAULTS = Object.freeze({
  stopMaxKn: 0.25,
  minKn: 2,
  maxKn: 6,
  minMinutes: 10,
  maxGapMinutes: 30,
  driftSplitNm: 0.5,
  clusterNm: 0.1,
  homeNm: 1.0,
  maxSpots: 200,
  trackMaxPoints: 5000,
  trackBreakMinutes: 120,
});

const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MMSI = /^\d{9}$/;

const bad = (message) => new BoatsError('bad-request', message, 400);

/**
 * A `YYYY-MM-DD` date as ms at 00:00Z. A date that does not exist (2026-02-31)
 * is refused, not rolled forward.
 * @param {unknown} raw
 * @param {string} field
 */
export function parseDate(raw, field) {
  if (typeof raw !== 'string' || !DATE.test(raw)) {
    throw bad(`${field} must be a date as YYYY-MM-DD`);
  }
  const ms = Date.parse(`${raw}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== raw) {
    throw bad(`${field} must be a date as YYYY-MM-DD`);
  }
  return ms;
}

function boundedNumber(raw, field, min, max) {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    raw < min ||
    raw > max
  ) {
    throw bad(`${field} must be a number from ${min} to ${max}`);
  }
  return raw;
}

function cleanBand(raw) {
  const message = 'band must be stopped or a speed band with numbers in range';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad(message);
  if (raw.mode === 'stopped') {
    return {
      mode: 'stopped',
      stopMaxKn: boundedNumber(
        raw.stopMaxKn,
        'band.stopMaxKn',
        0,
        HISTORY_LIMITS.stopMaxKn,
      ),
    };
  }
  if (raw.mode === 'band') {
    const minKn = boundedNumber(
      raw.minKn,
      'band.minKn',
      0,
      HISTORY_LIMITS.maxKn,
    );
    const maxKn = boundedNumber(
      raw.maxKn,
      'band.maxKn',
      0,
      HISTORY_LIMITS.maxKn,
    );
    if (minKn > maxKn) throw bad(message);
    return { mode: 'band', minKn, maxKn };
  }
  throw bad(message);
}

function cleanArea(raw) {
  const message = 'area must be view or gulf with a bounding box';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad(message);
  if (raw.kind === 'gulf') return { kind: 'gulf', bbox: null };
  if (raw.kind !== 'view') throw bad(message);
  const bbox = validBbox(raw.bbox);
  if (!bbox) throw bad(message);
  return { kind: 'view', bbox };
}

/**
 * The validated, normalised parameters of a run. Every field is checked here,
 * once: nothing below this point reads the request again. Error messages name
 * the field and never echo the value.
 * @param {unknown} body
 */
export function validateHistory(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw bad('the body must be an object');
  }
  const asked = body.mmsi;
  if (
    !Array.isArray(asked) ||
    !asked.length ||
    asked.length > HISTORY_LIMITS.maxMmsi
  ) {
    throw bad(`mmsi must be 1 to ${HISTORY_LIMITS.maxMmsi} MMSI numbers`);
  }
  const mmsi = [];
  for (const entry of asked) {
    if (typeof entry !== 'string' || !MMSI.test(entry)) {
      throw bad(`mmsi must be 1 to ${HISTORY_LIMITS.maxMmsi} MMSI numbers`);
    }
    if (!mmsi.includes(entry)) mmsi.push(entry);
  }
  const fromMs = parseDate(body.from, 'from');
  const lastDay = parseDate(body.to, 'to');
  if (lastDay < fromMs) throw bad('to must be on or after from');
  const toMs = lastDay + DAY_MS;
  if ((toMs - fromMs) / DAY_MS > HISTORY_LIMITS.maxSpanDays) {
    throw bad(`the range must be ${HISTORY_LIMITS.maxSpanDays} days or fewer`);
  }
  const band = cleanBand(body.band);
  const [minMinutesMin, minMinutesMax] = HISTORY_LIMITS.minMinutes;
  if (
    !Number.isInteger(body.minMinutes) ||
    body.minMinutes < minMinutesMin ||
    body.minMinutes > minMinutesMax
  ) {
    throw bad(
      `minMinutes must be a whole number from ${minMinutesMin} to ${minMinutesMax}`,
    );
  }
  const [clusterMin, clusterMax] = HISTORY_LIMITS.clusterNm;
  const clusterNm = boundedNumber(
    body.clusterNm,
    'clusterNm',
    clusterMin,
    clusterMax,
  );
  const [homeMin, homeMax] = HISTORY_LIMITS.homeNm;
  const homeNm = boundedNumber(body.homeNm, 'homeNm', homeMin, homeMax);
  const area = cleanArea(body.area);
  let trackMmsi = null;
  if (body.trackMmsi !== undefined && body.trackMmsi !== null) {
    if (typeof body.trackMmsi !== 'string' || !mmsi.includes(body.trackMmsi)) {
      throw bad('trackMmsi must be one of the mmsi');
    }
    trackMmsi = body.trackMmsi;
  }
  return {
    mmsi,
    fromMs,
    toMs,
    band,
    minMinutes: body.minMinutes,
    clusterNm,
    homeNm,
    area,
    trackMmsi,
  };
}

/** The area box a run filters on: `gulf` is the fixed box whatever was sent. */
function areaBox(area) {
  return area.kind === 'gulf' ? [...GULF_BBOX] : [...area.bbox];
}

/**
 * A report's time in ms. The vessel streams are time-series indices whose
 * stored source gives `@timestamp` back as epoch milliseconds (a number), not
 * the ISO string that was indexed (seen live 2026-11-28: every row was dropped
 * as "no time" until this read both forms).
 * @param {unknown} value
 * @returns {number} NaN when it is neither
 */
export function reportTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const text = value.trim();
  if (/^\d{10,16}$/.test(text)) return Number(text);
  return Date.parse(text);
}

/**
 * Whether boxes `a` and `b` [w, s, e, n] overlap at all. Boxes that only touch
 * on an edge count as overlapping: widening the fetch there is harmless, and
 * missing it would lose a dock just outside the view.
 */
function intersects(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/** The smallest box holding both `a` and `b` [w, s, e, n]. */
function union(a, b) {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}

/** Two reports of one boat closer than `dedupeMs` are one report. */
function dedupe(reports) {
  const sorted = [...reports].sort((a, b) => a.t - b.t);
  const out = [];
  for (const report of sorted) {
    const last = out.at(-1);
    if (last && report.t - last.t < HISTORY_LIMITS.dedupeMs) continue;
    out.push(report);
  }
  return out;
}

/** One boat's row of computeSpots.boats, as a Map or a plain object. */
function boatRow(boats, mmsi) {
  if (!boats) return {};
  if (typeof boats.get === 'function') return boats.get(mmsi) ?? {};
  return boats[mmsi] ?? {};
}

/**
 * @param {{
 *   es: { search: Function, searchAll: Function },
 *   computeSpots: Function,
 *   thinTrack: Function,
 *   now?: () => number,
 * }} deps
 */
export function createHistoryJob({
  es,
  computeSpots,
  thinTrack,
  now = () => Date.now(),
  /** Verified NOAA range (t_b70503ac); null = no quarter copied yet. */
  vesselRouting = null,
}) {
  const running = new Map();
  const stamps = new Map();
  const cache = new Map();
  let runningTotal = 0;

  function admitRate(user) {
    const at = now();
    // Drop every user whose minute has passed, so the map does not keep one
    // entry per user for the life of the process.
    for (const [name, list] of stamps) {
      if (!list.some((t) => at - t < 60_000)) stamps.delete(name);
    }
    const recent = (stamps.get(user) ?? []).filter((t) => at - t < 60_000);
    stamps.set(user, recent);
    if (recent.length >= HISTORY_LIMITS.perUserPerMinute) {
      throw new BoatsError(
        'rate',
        'Too many boat history runs: try again in a minute',
        429,
      );
    }
    recent.push(at);
  }

  function admitJob(user) {
    if (
      (running.get(user) ?? 0) >= HISTORY_LIMITS.perUserRunning ||
      runningTotal >= HISTORY_LIMITS.globalRunning
    ) {
      throw new BoatsError(
        'busy',
        'A boat history run is already going: try again shortly',
        429,
      );
    }
    running.set(user, (running.get(user) ?? 0) + 1);
    runningTotal += 1;
  }

  function release(user) {
    const left = (running.get(user) ?? 1) - 1;
    if (left > 0) running.set(user, left);
    else running.delete(user);
    runningTotal = Math.max(0, runningTotal - 1);
  }

  /** The cache key: the normalised body, mmsi order ignored. */
  function cacheKey(p) {
    return JSON.stringify({
      mmsi: [...p.mmsi].sort(),
      fromMs: p.fromMs,
      toMs: p.toMs,
      band: p.band,
      minMinutes: p.minMinutes,
      clusterNm: p.clusterNm,
      homeNm: p.homeNm,
      area: p.area,
      trackMmsi: p.trackMmsi,
    });
  }

  function remember(key, result) {
    cache.delete(key);
    cache.set(key, { at: now(), result });
    while (cache.size > HISTORY_LIMITS.cacheEntries) {
      cache.delete(cache.keys().next().value);
    }
  }

  function recall(key) {
    const held = cache.get(key);
    if (!held) return null;
    if (now() - held.at >= HISTORY_LIMITS.cacheTtlMs) {
      cache.delete(key);
      return null;
    }
    // LRU: a used entry moves to the end.
    cache.delete(key);
    cache.set(key, held);
    return held.result;
  }

  async function collect(p) {
    const box = areaBox(p.area);
    // The reports are pulled over the whole Gulf when the map view meets it at
    // all — inside it or only partly overlapping it, as a view running from the
    // coast inland does — so each boat's home dock is found even when the view
    // leaves it out (otherwise the most-used offshore spot would be taken for
    // the dock and dropped). The fetch box is then the union of the two. Only
    // visits inside the view become spots (computeSpots areaBox); the counts
    // below still use the view.
    const fetchBox =
      p.area.kind === 'view' && intersects(box, GULF_BBOX)
        ? union(box, GULF_BBOX)
        : box;
    const rows = new Map(p.mmsi.map((mmsi) => [mmsi, []]));
    const counts = new Map(
      p.mmsi.map((mmsi) => [mmsi, { noaa: 0, live: 0, inArea: 0 }]),
    );
    let esMs = 0;
    let truncated = false;
    // t_b70503ac: the NOAA stream is weekly + (once a quarter is verified)
    // quarterly, read one index per request; `noaa` still reports their sum.
    for (const source of vesselSourcePlan(vesselRouting)) {
      const started = now();
      const routing = source.filter ? [source.filter] : [];
      const answer = await es.searchAll(
        source.index,
        {
          query: historyQuery({
            mmsi: p.mmsi,
            fromMs: p.fromMs,
            toMs: p.toMs,
            bbox: fetchBox,
            routing,
          }),
          _source: [...HISTORY_SOURCE],
          // No time sort in ES: a year spans ~100 backing indices and a sorted
          // PIT page timed out live (2026-11-28). The PIT pages in shard order
          // and dedupe() sorts each boat's rows by time here.
          sort: [],
          maxRows: MAX_REPORT_ROWS,
        },
        { requireAllIndices: true },
      );
      if (answer?.truncated) truncated = true;
      for (const hit of answer?.hits ?? []) {
        const doc = hit?._source ?? {};
        const place = parseLocation(doc.location);
        const t = reportTime(doc['@timestamp']);
        const bucket = rows.get(String(doc.mmsi ?? ''));
        if (!bucket || !place || !Number.isFinite(t)) continue;
        const sog =
          doc.sog_kn === null || doc.sog_kn === undefined
            ? Number.NaN
            : Number(doc.sog_kn);
        bucket.push({ t, lat: place.lat, lon: place.lon, sog });
      }
      const counted = await es.search(
        source.index,
        countQuery({
          mmsi: p.mmsi,
          fromMs: p.fromMs,
          toMs: p.toMs,
          bbox: box,
          routing,
        }),
        { requireAllIndices: true },
      );
      esMs += now() - started;
      for (const [mmsi, row] of parseCountAnswer(counted)) {
        const slot = counts.get(mmsi);
        if (!slot) continue;
        slot[source.name] = (slot[source.name] ?? 0) + row.reports;
        slot.inArea += row.inArea;
      }
    }
    return { rows, counts, esMs, truncated };
  }

  async function compute(p) {
    const started = now();
    const { rows, counts, esMs, truncated } = await collect(p);
    const merged = new Map();
    for (const [mmsi, list] of rows) merged.set(mmsi, dedupe(list));
    const rowCount = [...merged.values()].reduce(
      (n, list) => n + list.length,
      0,
    );
    const computed = computeSpots(merged, {
      band: p.band,
      minMinutes: p.minMinutes,
      clusterNm: p.clusterNm,
      homeNm: p.homeNm,
      areaBox: areaBox(p.area),
      maxGapMinutes: RULE_DEFAULTS.maxGapMinutes,
      driftSplitNm: RULE_DEFAULTS.driftSplitNm,
    });
    // A 'view' run fetches its reports over the union above, so the fetched
    // rows can run far outside the view; the track it draws is clipped to the
    // view (thinTrack then breaks the line at its own time gaps, so a boat that
    // leaves and comes back much later gets a break). The Gulf run keeps all.
    let trackRows = merged.get(p.trackMmsi) ?? [];
    if (p.trackMmsi && p.area.kind === 'view') {
      const [west, south, east, north] = areaBox(p.area);
      trackRows = trackRows.filter(
        (report) =>
          report.lat >= south &&
          report.lat <= north &&
          report.lon >= west &&
          report.lon <= east,
      );
    }
    const track = p.trackMmsi
      ? thinTrack(trackRows, {
          maxPoints: RULE_DEFAULTS.trackMaxPoints,
          breakMinutes: RULE_DEFAULTS.trackBreakMinutes,
        })
      : null;
    const computeMs = now() - started - esMs;
    return {
      spots: computed?.spots ?? [],
      boats: p.mmsi.map((mmsi) => {
        const row = boatRow(computed?.boats, mmsi);
        const count = counts.get(mmsi);
        return {
          mmsi,
          reports: {
            noaa: count?.noaa ?? 0,
            live: count?.live ?? 0,
            inArea: count?.inArea ?? 0,
          },
          visits: row.visits ?? 0,
          excludedHome: row.excludedHome ?? 0,
          outsideArea: row.outsideArea ?? 0,
          home: row.home ?? null,
        };
      }),
      track,
      truncated,
      rules: {
        band: p.band,
        minMinutes: p.minMinutes,
        maxGapMinutes: RULE_DEFAULTS.maxGapMinutes,
        driftSplitNm: RULE_DEFAULTS.driftSplitNm,
        clusterNm: p.clusterNm,
        homeNm: p.homeNm,
        score: '(visits + hours) x (1 + 0.5 x (boats - 1))',
        harbour: `Stops within ${p.homeNm} nm of each boat's most-used stopped spot are left out (GEV has no harbour polygons); that spot is found over the whole Gulf whenever the map view meets it`,
      },
      timings: { esMs, computeMs, totalMs: now() - started, rows: rowCount },
    };
  }

  /**
   * One run: validate, rate limit, cache, admit, compute, cache.
   * @param {unknown} body
   * @param {{ user: string }} who
   */
  async function run(body, who) {
    const params = validateHistory(body);
    const key = cacheKey(params);
    admitRate(who.user);
    const held = recall(key);
    if (held) return held;
    admitJob(who.user);
    let result;
    try {
      result = await compute(params);
    } finally {
      release(who.user);
    }
    remember(key, result);
    return result;
  }

  return {
    run,
    /** Test helper: how many results are held. */
    cacheSize: () => cache.size,
    /** Test helper: how many users have runs inside the rate window. */
    rateWindowSize: () => stamps.size,
  };
}
