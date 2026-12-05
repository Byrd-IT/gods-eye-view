// Byrd-IT: Elasticsearch query builders for the boat history tool
// (/api/byrdit/boats, card t_18bdc983).
//
// Every builder returns a BODY for the read-only history client
// (src/byrdit/history/historyEs.js), which refuses any index outside
// HISTORY_INDICES. Two rules of the design contract are enforced here:
//   - the two AIS streams are ALWAYS queried separately (one index per call),
//     never as the comma pair: big aggregations 504 at the proxy;
//   - every report query carries an mmsi list AND an @timestamp range, so no
//     query can walk a whole index.
//
// Nothing in this file talks to ES and nothing here reads a request: it is
// pure data in, data out, so the query shape is testable on its own.

/** Gulf of Mexico bounding box [west, south, east, north]. The same constant
 * as src/byrdit/boatHistory/spots.js GULF_BBOX, repeated so this server module
 * does not import the browser module. */
export const GULF_BBOX = Object.freeze([-98.0, 17.5, -80.0, 31.0]);

/** Fields a report hit needs (never the whole document). */
export const HISTORY_SOURCE = Object.freeze([
  '@timestamp',
  'mmsi',
  'location',
  'sog_kn',
]);

/** Largest number of report rows one stream may return. */
export const MAX_REPORT_ROWS = 400_000;

/** Directory search: default and largest page size. */
export const DIRECTORY_LIMIT_DEFAULT = 50;
export const DIRECTORY_LIMIT_MAX = 100;
/** Longest free-text query the directory accepts (the rest is cut). */
export const DIRECTORY_MAX_Q = 40;

/** The sort names the panel offers -> the directory fields they mean. */
export const DIRECTORY_SORTS = Object.freeze({
  name: 'name',
  length: 'length_ft',
  lastSeen: 'last_seen',
  daysSeen: 'days_seen',
  type: 'type_name',
  flag: 'flag',
});

const MMSI = /^\d{9}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A [west, south, east, north] box, or null when the input is not one. The
 * bounds are checked before they reach ES: an inverted or out-of-range box is
 * a client error, never an ES 400.
 * @param {unknown} raw
 * @returns {[number, number, number, number] | null}
 */
export function validBbox(raw) {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const box = raw.map(Number);
  if (!box.every((n) => Number.isFinite(n))) return null;
  const [w, s, e, n] = box;
  if (w < -180 || e > 180 || s < -90 || n > 90) return null;
  if (w >= e || s >= n) return null;
  return [w, s, e, n];
}

/**
 * The box a named area means: `gulf` is fixed by the contract, `view` is the
 * box the caller sent (null when it is not usable, i.e. no area filter).
 * @param {'view'|'gulf'} kind
 * @param {unknown} raw
 * @returns {readonly number[] | null}
 */
export function areaBbox(kind, raw) {
  return kind === 'gulf' ? GULF_BBOX : validBbox(raw);
}

/** A geo_bounding_box filter from [w, s, e, n]. */
export function geoBoundingBox(bbox, field = 'location') {
  const [w, s, e, n] = bbox;
  return {
    geo_bounding_box: {
      [field]: {
        top_left: { lat: n, lon: w },
        bottom_right: { lat: s, lon: e },
      },
    },
  };
}

/** The mmsi list as the one and only `terms` filter (always present). */
export function mmsiTerms(mmsi) {
  return { terms: { mmsi: [...mmsi] } };
}

/** `from` inclusive to `to` EXCLUSIVE (the next midnight in UTC). */
export function timeRange(fromMs, toMs) {
  return {
    range: {
      '@timestamp': {
        gte: new Date(fromMs).toISOString(),
        lt: new Date(toMs).toISOString(),
      },
    },
  };
}

/**
 * The report query of one stream: mmsi list AND time range AND area box,
 * plus optional routing clauses (t_b70503ac: the weekly/quarterly NOAA time
 * slice). Each stream is a single index, so the routing clause carries no
 * `_index` match here.
 * @param {{ mmsi: string[], fromMs: number, toMs: number, bbox: readonly number[], routing?: object[] }} q
 */
export function historyQuery({ mmsi, fromMs, toMs, bbox, routing = [] }) {
  return {
    bool: {
      filter: [
        mmsiTerms(mmsi),
        timeRange(fromMs, toMs),
        geoBoundingBox(bbox),
        ...routing,
      ],
    },
  };
}

/**
 * The report-count query of one stream: one size-0 terms agg over the mmsi
 * list, each bucket carrying an `inArea` filter. The outer query has the time
 * range but NOT the area filter, so `reports` counts every report in the range
 * and `inArea` only those inside the box.
 * @param {{ mmsi: string[], fromMs: number, toMs: number, bbox: readonly number[], routing?: object[] }} q
 */
export function countQuery({ mmsi, fromMs, toMs, bbox, routing = [] }) {
  return {
    size: 0,
    track_total_hits: false,
    query: {
      bool: {
        filter: [mmsiTerms(mmsi), timeRange(fromMs, toMs), ...routing],
      },
    },
    aggs: {
      boats: {
        terms: { field: 'mmsi', size: Math.max(1, mmsi.length) },
        aggs: { inArea: { filter: geoBoundingBox(bbox) } },
      },
    },
  };
}

/**
 * Per-boat report counts from a countQuery answer.
 * @param {any} json
 * @returns {Map<string, { reports: number, inArea: number }>}
 */
export function parseCountAnswer(json) {
  const out = new Map();
  const buckets = json?.aggregations?.boats?.buckets;
  if (!Array.isArray(buckets)) return out;
  for (const bucket of buckets) {
    const mmsi = String(bucket?.key ?? '');
    if (!MMSI.test(mmsi)) continue;
    out.set(mmsi, {
      reports: Number(bucket?.doc_count) || 0,
      inArea: Number(bucket?.inArea?.doc_count) || 0,
    });
  }
  return out;
}

/**
 * A point from any of the shapes the two streams store positions in:
 * `{lat, lon}`, `[lon, lat]`, `'lat,lon'` or WKT `'POINT (lon lat)'`.
 * @param {unknown} value
 * @returns {{ lat: number, lon: number } | null}
 */
export function parseLocation(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const wkt =
      /^\s*POINT\s*\(\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)\s*$/i;
    const point = wkt.exec(value);
    if (point) return makePoint(Number(point[2]), Number(point[1]));
    const pair = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(
      value,
    );
    if (pair) return makePoint(Number(pair[1]), Number(pair[2]));
    return null;
  }
  if (Array.isArray(value)) {
    const [lon, lat] = value.map(Number);
    return makePoint(lat, lon);
  }
  if (typeof value === 'object') {
    return makePoint(
      Number(value.lat ?? value.latitude),
      Number(value.lon ?? value.lng ?? value.longitude),
    );
  }
  return null;
}

function makePoint(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

/**
 * The directory index status a search answer proves: no shard at all means the
 * index does not exist yet (the ops card that builds it has not run).
 * @param {any} json
 * @returns {'ready'|'loading'}
 */
export function directoryStatusOf(json) {
  return (json?._shards?.total ?? 0) === 0 ? 'loading' : 'ready';
}

/**
 * Whether an ES failure means "this key may not read the directory" (403),
 * which is a status the panel shows, not an outage.
 * @param {any} error
 * @returns {boolean}
 */
export function esUnreadable(error) {
  return error?.reason === 'es_403' || error?.reason === 'es_401';
}

/**
 * The directory query parameters from the request's search params. Values are
 * validated and clamped here, so the ES body below never carries anything the
 * caller could have made arbitrary.
 * @param {URLSearchParams} params
 */
export function parseDirectoryQuery(params) {
  const text = (key) => {
    const raw = params.get(key);
    return raw === null ? null : String(raw).trim();
  };
  const q = text('q') ? text('q').slice(0, DIRECTORY_MAX_Q) : null;
  const type = text('type') || null;
  const flag = text('flag') || null;
  const lenMin = length(text('lenMin'));
  const lenMax = length(text('lenMax'));
  const seenSinceMs = seenSince(text('seenSince'));
  const reports = params.get('reports') === '1';
  const kind = text('area');
  const area =
    kind === 'gulf'
      ? { kind, bbox: GULF_BBOX }
      : kind === 'view'
        ? areaOfView(text('bbox'))
        : null;
  const sort = Object.hasOwn(DIRECTORY_SORTS, text('sort') ?? '')
    ? text('sort')
    : 'name';
  const dir = params.get('dir') === 'desc' ? 'desc' : 'asc';
  const askedLimit = params.get('limit');
  const asked =
    askedLimit === null || askedLimit.trim() === ''
      ? Number.NaN
      : Number(askedLimit);
  const limit = Number.isFinite(asked)
    ? Math.min(DIRECTORY_LIMIT_MAX, Math.max(1, Math.trunc(asked)))
    : DIRECTORY_LIMIT_DEFAULT;
  return {
    q,
    type,
    flag,
    lenMin,
    lenMax,
    seenSinceMs,
    reports,
    area,
    sort,
    dir,
    limit,
  };
}

function length(raw) {
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function seenSince(raw) {
  if (!raw) return null;
  const ms = DATE.test(raw)
    ? Date.parse(`${raw}T00:00:00.000Z`)
    : Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function areaOfView(raw) {
  if (!raw) return null;
  const bbox = validBbox(raw.split(','));
  return bbox ? { kind: 'view', bbox } : null;
}

/**
 * The ES body for a directory search. `reports=1` deliberately does NOT filter
 * `last_position`: the report pass that follows decides which boats reported
 * inside the area, on each stream separately.
 * @param {ReturnType<typeof parseDirectoryQuery>} query
 */
export function directoryBody(query) {
  const filter = [];
  if (query.q) {
    filter.push({
      bool: {
        should: [
          { prefix: { name: { value: query.q, case_insensitive: true } } },
          {
            prefix: {
              'names.name': { value: query.q, case_insensitive: true },
            },
          },
          { term: { call_sign: { value: query.q, case_insensitive: true } } },
          { prefix: { mmsi: query.q } },
        ],
        minimum_should_match: 1,
      },
    });
  }
  if (query.type) filter.push({ term: { type_name: query.type } });
  if (query.flag) filter.push({ term: { flag: query.flag } });
  if (query.lenMin !== null || query.lenMax !== null) {
    const range = {};
    if (query.lenMin !== null) range.gte = query.lenMin;
    if (query.lenMax !== null) range.lte = query.lenMax;
    filter.push({ range: { length_ft: range } });
  }
  if (query.seenSinceMs !== null) {
    filter.push({
      range: { last_seen: { gte: new Date(query.seenSinceMs).toISOString() } },
    });
  }
  if (query.area && !query.reports) {
    filter.push(geoBoundingBox(query.area.bbox, 'last_position'));
  }
  return {
    size: query.limit,
    track_total_hits: true,
    query: filter.length ? { bool: { filter } } : { match_all: {} },
    sort: [
      {
        [DIRECTORY_SORTS[query.sort]]: {
          order: query.dir,
          missing: '_last',
        },
      },
    ],
  };
}

/**
 * The report-count query of the `reports=1` directory pass: one size-0 terms
 * agg over the boats the directory page returned, inside the area, since
 * `seenSinceMs`.
 * @param {{ mmsi: string[], bbox: readonly number[], fromMs: number, toMs: number }} q
 */
export function directoryReportQuery({
  mmsi,
  bbox,
  fromMs,
  toMs,
  routing = [],
}) {
  return {
    size: 0,
    track_total_hits: false,
    query: {
      bool: {
        filter: [
          mmsiTerms(mmsi),
          geoBoundingBox(bbox),
          timeRange(fromMs, toMs),
          ...routing,
        ],
      },
    },
    aggs: {
      boats: { terms: { field: 'mmsi', size: Math.max(1, mmsi.length) } },
    },
  };
}

/**
 * Per-boat report counts from a directoryReportQuery answer.
 * @param {any} json
 * @returns {Map<string, number>}
 */
export function parseDirectoryReportCounts(json) {
  const out = new Map();
  const buckets = json?.aggregations?.boats?.buckets;
  if (!Array.isArray(buckets)) return out;
  for (const bucket of buckets) {
    const mmsi = String(bucket?.key ?? '');
    const count = Number(bucket?.doc_count) || 0;
    if (MMSI.test(mmsi) && count > 0) out.set(mmsi, count);
  }
  return out;
}
