/**
 * Vessel history routing across the three AIS position streams (t_b70503ac).
 *
 * Streams (all data streams; a search on the data stream name resolves to its
 * backing indices `.ds-<name>-<yyyy.MM.dd>-<generation>`):
 *   - live       gev-history-vessels           AISStream recorder, 2026-10 on
 *   - weekly     gev-history-vessels-noaa      NOAA archive, thinned reports
 *   - quarterly  gev-quarterly-vessels-noaa    the verified NOAA copy
 *
 * Contract:
 *   - the LIVE stream is preserved on every request: its documents are never
 *     excluded by a time bound and the stream is part of every expression;
 *   - NOAA outside the verified range [start, cutoff) is read from the weekly
 *     stream, and only there;
 *   - NOAA inside that range is read from the quarterly stream, and only
 *     there (so a copied quarter is never counted twice);
 *   - no pre-2020 clamping: the weekly stream answers for every timestamp
 *     before `start` the caller asked for, and the caller's own window is
 *     never widened or narrowed here;
 *   - `cutoff == start` (the initial state, and the default) means no
 *     quarterly range is verified: routing is inactive and every reader
 *     keeps the historical two-stream expression and query. A verified range
 *     is the only way the third stream is ever read.
 *
 * Cutover safety:
 *   - the cutoff is not free-form. It must equal the exact end of a quarter
 *     recorded in vesselsVerifiedManifest.json. A missing, malformed,
 *     non-contiguous, or unverified manifest refuses startup, and a cutoff
 *     that is not exactly a manifest boundary is refused. Q1 2020 is the
 *     only quarter in the manifest today, so only its end can be activated.
 *   - each stream is matched by exact name or by its exact backing-index
 *     shape (`.ds-<stream>-????.??.??-??????`), not by a bare prefix. The
 *     live and weekly stream names are superstrings of each other, and a
 *     bare prefix also catches a future sibling stream; the fixed-length
 *     date part makes the branches disjoint by construction. (`_index`
 *     supports `term` and `wildcard`, not `regexp`.)
 *
 * The multi-index clause is ONE bool filter appended to a search's filter
 * list: a single request still does the count / sort / agg / collapse work
 * over all three streams, so every existing semantic contract (total hits,
 * search_after order, date_histogram sampling, collapse partitions, maxRows)
 * is unchanged. It distinguishes a weekly document from a live one at the
 * same instant by `_index` (their time ranges overlap), which is why the
 * clause matches backing indices by exact stream name and exact backing
 * shape.
 */

import { HISTORY_INDICES } from './historyEs.js';
import {
  VesselManifestError,
  readVesselVerifiedManifest,
} from './vesselVerifiedManifest.js';

/** First instant the NOAA archive/quarterly copy holds (inclusive). */
export const NOAA_ARCHIVE_START = '2020-01-05T16:13:46.000Z';
/** Epoch ms of NOAA_ARCHIVE_START; the verified range always starts here. */
export const NOAA_ARCHIVE_START_MS = Date.parse(NOAA_ARCHIVE_START);
/** Environment name of the exclusive verified end (ISO instant, `Z`). */
export const VESSEL_ROUTING_ENV = 'GEV_HISTORY_VESSELS_NOAA_VERIFIED_TO';
/** A cutoff more than this far ahead of the clock is refused. */
export const MAX_CUTOFF_AHEAD_MS = 86_400_000;
/** Manifest schema this reader understands. */
export const VESSEL_MANIFEST_VERSION = 1;

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/**
 * `????.??.??-??????`: the fixed-length date/generation shape a data-stream
 * backing index has. `?` is one character; the dots are literal. No other
 * stream's name fits this shape after its own prefix, so a branch cannot
 * catch a sibling. Data-stream generations are six-digit zero-padded.
 */
const BACKING_SHAPE = '????.??.??-??????';

/** Configuration errors are loud: a wrong cutoff must not be guessed at. */
export class VesselRoutingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VesselRoutingError';
  }
}

/** Parse an ISO instant from the manifest, or fail the cutover. */
function manifestInstant(value, label) {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) {
    throw new VesselRoutingError(
      `verified manifest ${label} must be an ISO instant ending in Z`,
    );
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new VesselRoutingError(
      `verified manifest ${label} is not a valid instant`,
    );
  }
  return ms;
}

/**
 * Validate the manifest into the only boundaries a cutoff may name.
 *
 * The quarters must form one contiguous, ordered chain starting at the NOAA
 * archive start. That makes every boundary cumulative: the last one is the
 * verified-through instant, and no gap can hide an unverified quarter.
 */
function validateVesselManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new VesselRoutingError('verified manifest must be an object');
  }
  if (manifest.version !== VESSEL_MANIFEST_VERSION) {
    throw new VesselRoutingError(
      `verified manifest version must be ${VESSEL_MANIFEST_VERSION}`,
    );
  }
  const archiveStartMs = manifestInstant(manifest.archiveStart, 'archiveStart');
  if (archiveStartMs !== NOAA_ARCHIVE_START_MS) {
    throw new VesselRoutingError(
      `verified manifest archiveStart must be ${NOAA_ARCHIVE_START}`,
    );
  }
  if (!Array.isArray(manifest.quarters) || manifest.quarters.length === 0) {
    throw new VesselRoutingError('verified manifest has no verified quarters');
  }
  const boundaries = [];
  const seen = new Set();
  let expectedFrom = NOAA_ARCHIVE_START_MS;
  for (const [index, quarter] of manifest.quarters.entries()) {
    if (!quarter || typeof quarter !== 'object' || Array.isArray(quarter)) {
      throw new VesselRoutingError(
        `verified manifest quarter ${index} must be an object`,
      );
    }
    const id =
      typeof quarter.id === 'string' && quarter.id.trim()
        ? quarter.id.trim()
        : null;
    if (!id) {
      throw new VesselRoutingError(
        `verified manifest quarter ${index} needs an id`,
      );
    }
    if (seen.has(id)) {
      throw new VesselRoutingError(`verified manifest repeats quarter ${id}`);
    }
    seen.add(id);
    if (quarter.verified !== true) {
      throw new VesselRoutingError(
        `verified manifest quarter ${id} is not marked verified`,
      );
    }
    const fromMs = manifestInstant(quarter.from, `${id}.from`);
    const toMs = manifestInstant(quarter.to, `${id}.to`);
    if (fromMs !== expectedFrom) {
      throw new VesselRoutingError(
        `verified manifest quarter ${id} does not start at the previous quarter's end`,
      );
    }
    if (toMs <= fromMs) {
      throw new VesselRoutingError(
        `verified manifest quarter ${id} ends before it starts`,
      );
    }
    boundaries.push(Object.freeze({ id, fromMs, toMs }));
    expectedFrom = toMs;
  }
  const throughMs =
    manifest.verifiedThrough === undefined
      ? expectedFrom
      : manifestInstant(manifest.verifiedThrough, 'verifiedThrough');
  if (throughMs !== expectedFrom) {
    throw new VesselRoutingError(
      'verified manifest verifiedThrough does not match the last verified quarter',
    );
  }
  return Object.freeze({
    version: manifest.version,
    boundaries: Object.freeze(boundaries),
    throughMs,
  });
}

/**
 * The validated verified-quarter manifest. A file that cannot be read is a
 * configuration error, not an empty verified range (fail closed).
 * @param {object} [manifest] test injection
 */
export function verifiedVesselManifest(manifest) {
  let raw = manifest;
  if (raw === undefined) {
    try {
      raw = readVesselVerifiedManifest();
    } catch (error) {
      const detail =
        error instanceof VesselManifestError ? error.message : 'unreadable';
      throw new VesselRoutingError(`verified manifest: ${detail}`);
    }
  }
  return validateVesselManifest(raw);
}

/**
 * @param {unknown} raw value of VESSEL_ROUTING_ENV
 * @param {{now?: number, manifest?: object}} [options]
 * @returns {null | {startMs: number, cutoffMs: number, active: boolean,
 *   quarter: string|null, manifestVersion: number|null}}
 *   null when unset (no verified range), else the parsed range. `active` is
 *   false when the cutoff equals the start (the initial state).
 */
export function parseVesselRouting(
  raw,
  { now = Date.now(), manifest = undefined } = {},
) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (!ISO_INSTANT.test(text)) {
    throw new VesselRoutingError(
      `${VESSEL_ROUTING_ENV} must be an ISO instant ending in Z, such as ${NOAA_ARCHIVE_START}`,
    );
  }
  const cutoffMs = Date.parse(text);
  if (!Number.isFinite(cutoffMs)) {
    throw new VesselRoutingError(
      `${VESSEL_ROUTING_ENV} is not a valid instant`,
    );
  }
  if (cutoffMs < NOAA_ARCHIVE_START_MS) {
    throw new VesselRoutingError(
      `${VESSEL_ROUTING_ENV} (${text}) is before the NOAA archive start ${NOAA_ARCHIVE_START}`,
    );
  }
  if (cutoffMs > now + MAX_CUTOFF_AHEAD_MS) {
    throw new VesselRoutingError(
      `${VESSEL_ROUTING_ENV} (${text}) is in the future`,
    );
  }
  if (cutoffMs === NOAA_ARCHIVE_START_MS) {
    return Object.freeze({
      startMs: NOAA_ARCHIVE_START_MS,
      cutoffMs,
      active: false,
      quarter: null,
      manifestVersion: null,
    });
  }
  const verified = verifiedVesselManifest(manifest);
  const boundary = verified.boundaries.find(
    (quarter) => quarter.toMs === cutoffMs,
  );
  if (!boundary) {
    throw new VesselRoutingError(
      `${VESSEL_ROUTING_ENV} (${text}) is not the exact end of a verified quarter; verified through ${new Date(verified.throughMs).toISOString()}`,
    );
  }
  return Object.freeze({
    startMs: NOAA_ARCHIVE_START_MS,
    cutoffMs,
    active: true,
    quarter: boundary.id,
    manifestVersion: verified.version,
  });
}

/** @param {Record<string, string|undefined>} env */
export function vesselRoutingFromEnv(env = {}, options) {
  return parseVesselRouting(env?.[VESSEL_ROUTING_ENV], options);
}

/** The three stream names, in the order the routing clause lists them. */
export const VESSEL_STREAMS = Object.freeze({
  live: HISTORY_INDICES.vesselsLive,
  weekly: HISTORY_INDICES.vesselsNoaa,
  quarterly: HISTORY_INDICES.vesselsQuarterly,
});

/**
 * The exact wildcard of one stream's data-stream backing indices. The
 * fixed-length date part means it cannot match another stream whose name
 * shares the prefix (the live name is a prefix of the weekly name) or a
 * future sibling; `_index` supports wildcard but not regexp.
 * @param {string} stream
 * @returns {string}
 */
export function backingWildcard(stream) {
  return `.ds-${stream}-${BACKING_SHAPE}`;
}

/**
 * The exact index patterns of one stream: the plain index name (a stream
 * that is a single index) and the backing-index wildcard.
 * @param {string} stream
 * @returns {string[]}
 */
export function backingPatterns(stream) {
  return [stream, backingWildcard(stream)];
}

/**
 * `_index` is this stream: exact name or its exact backing-index shape.
 * @param {string} stream
 */
export function streamIndexClause(stream) {
  return {
    bool: {
      should: [
        { term: { _index: stream } },
        { wildcard: { _index: { value: backingWildcard(stream) } } },
      ],
      minimum_should_match: 1,
    },
  };
}

/**
 * Weekly NOAA timestamps OUTSIDE the verified range: below its start (no
 * lower bound, so pre-2020 data is served as recorded) or at/after its
 * cutoff (not yet copied). Null while routing is inactive.
 * @param {ReturnType<typeof parseVesselRouting>} routing
 */
export function noaaOutsideClause(routing) {
  if (!routing?.active) return null;
  return {
    bool: {
      should: [
        {
          range: {
            '@timestamp': { lt: routing.startMs, format: 'epoch_millis' },
          },
        },
        {
          range: {
            '@timestamp': { gte: routing.cutoffMs, format: 'epoch_millis' },
          },
        },
      ],
      minimum_should_match: 1,
    },
  };
}

/**
 * Quarterly NOAA timestamps INSIDE the verified range [start, cutoff).
 * Null while routing is inactive (the quarterly stream holds nothing yet).
 * @param {ReturnType<typeof parseVesselRouting>} routing
 */
export function noaaInsideClause(routing) {
  if (!routing?.active) return null;
  return {
    range: {
      '@timestamp': {
        gte: routing.startMs,
        lt: routing.cutoffMs,
        format: 'epoch_millis',
      },
    },
  };
}

/**
 * The one bool filter a multi-stream vessel search carries: live (any time),
 * weekly outside the verified range, quarterly inside it. Null while routing
 * is inactive, so the historical query is byte-identical.
 * @param {ReturnType<typeof parseVesselRouting>} routing
 */
export function vesselRoutingClause(routing) {
  if (!routing?.active) return null;
  return {
    bool: {
      should: [
        streamIndexClause(VESSEL_STREAMS.live),
        {
          bool: {
            filter: [
              streamIndexClause(VESSEL_STREAMS.weekly),
              noaaOutsideClause(routing),
            ],
          },
        },
        {
          bool: {
            filter: [
              streamIndexClause(VESSEL_STREAMS.quarterly),
              noaaInsideClause(routing),
            ],
          },
        },
      ],
      minimum_should_match: 1,
    },
  };
}

/**
 * Index expression one vessel search may use: the three-stream expression
 * when a verified range exists, else the historical two-stream pair.
 * @param {ReturnType<typeof parseVesselRouting>} routing
 */
export function vesselIndexExpression(routing) {
  return routing?.active ? HISTORY_INDICES.vesselsAll : HISTORY_INDICES.vessels;
}

/**
 * Every stream a vessel reader must be able to read. Active routing requires
 * all three; inactive routing requires the live + weekly pair. Callers turn
 * this into fail-closed ES reads (missing index or partial shards -> 503),
 * never a silently smaller answer.
 * @param {ReturnType<typeof parseVesselRouting>} routing
 * @returns {string[]}
 */
export function requiredStreamNames(routing) {
  return routing?.active
    ? [VESSEL_STREAMS.live, VESSEL_STREAMS.weekly, VESSEL_STREAMS.quarterly]
    : [VESSEL_STREAMS.live, VESSEL_STREAMS.weekly];
}

/**
 * Append the routing clause to a search's filter list (a no-op while
 * routing is inactive).
 * @param {object[]} filter bool filter clauses
 * @param {ReturnType<typeof parseVesselRouting>} routing
 */
export function withVesselRouting(filter, routing) {
  const clause = vesselRoutingClause(routing);
  return clause ? [...filter, clause] : filter;
}

/**
 * The NOAA reads of the boat tools, which query each index ALONE (the comma
 * pair 504s at the proxy on big aggregations): weekly always, quarterly
 * only once a verified range exists. Each filter is a plain @timestamp
 * clause because the index is already fixed.
 * @param {ReturnType<typeof parseVesselRouting>} routing
 * @returns {{index: string, filter: object|null}[]}
 */
export function noaaSourcePlan(routing) {
  const inside = noaaInsideClause(routing);
  const plan = [
    {
      index: VESSEL_STREAMS.weekly,
      filter: noaaOutsideClause(routing),
    },
  ];
  if (inside) plan.push({ index: VESSEL_STREAMS.quarterly, filter: inside });
  return plan;
}

/**
 * Every vessel position read of the boat tools, labelled with the stream the
 * answer reports (`noaa` folds the weekly and quarterly reads; `live` is
 * always last and always read).
 * @param {ReturnType<typeof parseVesselRouting>} routing
 * @returns {{name: 'noaa'|'live', index: string, filter: object|null}[]}
 */
export function vesselSourcePlan(routing) {
  return [
    ...noaaSourcePlan(routing).map((source) => ({
      name: /** @type {'noaa'} */ ('noaa'),
      ...source,
    })),
    {
      name: /** @type {'live'} */ ('live'),
      index: VESSEL_STREAMS.live,
      filter: null,
    },
  ];
}
