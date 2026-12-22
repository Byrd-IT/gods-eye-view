/**
 * ES-served military aircraft for /api/military (card t_c3225889, owner
 * "gev should be pulled from es", 2026-12-22; owner rule 2026-11-08: nothing
 * on GEV may call an API we already put in ES).
 *
 * The collector bridge relays the collector's newest /v2/mil poll. When that
 * answer is STALE (the collector cannot poll adsb.lol) or the collector is
 * down, the bridge asks this reader for the newest RECORDED snapshot in
 * gev-history-military instead and serves it marked STALE with its true age
 * (X-Feed-Age-Ms / X-Feed-Stale-Since = newest recorded position time), so
 * the existing staleness chip shows "No data since HH:MM" and never a fresh
 * green. When ES has nothing newer than the collector's own copy the bridge
 * keeps the collector's answer. Nothing here ever calls adsb.lol.
 *
 *  - Reader key ONLY (createHistoryEsClient refuses any other key); the
 *    index is the allowlisted HISTORY_INDICES.military.
 *  - Step 1: newest recorded position time T (one size-1 sort). Step 2: the
 *    docs in [T - MILITARY_ES_WINDOW_MS, T], newest position per hex, at most
 *    MILITARY_ES_MAX_ROWS aircraft. The answer is the readsb envelope itself
 *    ({ac, now, total, ...}, historyRows.readsbBody) so the military layer
 *    reads it unchanged.
 *  - Bounded like the flights fallback: an answer is reused for CACHE_MS,
 *    "no data" for NEGATIVE_MS, a failure for FAILURE_MS (no retry storm);
 *    concurrent reads share one ES read; at most one read in flight; a read
 *    has a finite deadline; failures log one short fixed reason a minute and
 *    never an error message (a URL or key could ride along).
 *
 * On only when GEV_ES_LIVE_MILITARY=1 together with the reader-key settings
 * the /api/history routes already use (GEV_HISTORY_ES_URL,
 * GEV_HISTORY_ES_API_KEY). Rollback: unset the flag and restart; the bridge
 * then behaves exactly as before.
 *
 * Browser-safe: no Node built-ins, no DOM.
 */

import {
  HISTORY_INDICES,
  HistoryUnavailableError,
  createHistoryEsClient,
  esConfigFromEnv,
} from './historyEs.js';
import { docTimeMs, readsbBody, readsbRow } from './historyRows.js';

export const MILITARY_ES_FLAG = 'GEV_ES_LIVE_MILITARY';
/** Aircraft whose newest position is within this of the newest snapshot. */
export const MILITARY_ES_WINDOW_MS = 10 * 60_000;
export const MILITARY_ES_MAX_ROWS = 2_000;
/** Docs read per answer (collector polls write ~100 docs each). */
export const MILITARY_ES_MAX_DOCS = 20_000;
export const MILITARY_ES_CACHE_MS = 30_000;
export const MILITARY_ES_NEGATIVE_CACHE_MS = 10_000;
export const MILITARY_ES_FAILURE_CACHE_MS = 10_000;
export const MILITARY_ES_READ_DEADLINE_MS = 8_000;
/**
 * A collector copy older than this is "not worth showing before ES is asked"
 * (3 x the 300 s poll cadence, feeds.js MILITARY_CADENCE_MS).
 */
export const MILITARY_ES_LOOKBACK_MS = 900_000;
/** A recorded position time later than now + this is a bad clock, ignored. */
const FUTURE_SKEW_MS = 5 * 60_000;

const SOURCE = [
  'hex',
  '@timestamp',
  'location',
  'callsign',
  'registration',
  'type',
  'db_flags',
  'on_ground',
  'baro_alt_m',
  'geo_alt_m',
  'velocity_ms',
  'track_deg',
  'vert_rate_ms',
  'squawk',
  'source',
];

const LOGGABLE_REASONS = new Set([
  'military_read_limit',
  'military_read_deadline',
  'military_es_unavailable',
  'es_timeout',
  'es_network',
  'es_body_too_large',
  'es_partial',
  'es_pit',
  'es_bad_json',
  'not_reader_key',
  'index_denied',
  'filter_path_denied',
]);

function loggableReason(error) {
  if (!(error instanceof HistoryUnavailableError)) return 'military_es_error';
  const reason = error.reason;
  if (
    typeof reason !== 'string' ||
    (!LOGGABLE_REASONS.has(reason) && !/^es_\d{3}$/.test(reason))
  )
    return 'military_es_error';
  return reason;
}

/** Reader configuration; null unless the flag and reader-key settings are set. */
export function militaryEsConfigFromEnv(env = {}) {
  if (String(env[MILITARY_ES_FLAG] ?? '').trim() !== '1') return null;
  const es = esConfigFromEnv(env);
  return es ? { es } : null;
}

/**
 * @param {object} options
 * @param {ReturnType<import('./historyEs.js').createHistoryEsClient>} options.es
 * @returns {{read: (url?: unknown) => Promise<null|{body: string, lastOkAt: number, coverage: null, truncated: boolean}>, lookbackMs: number}}
 */
export function createMilitaryEsFallback({
  es,
  now = () => Date.now(),
  windowMs = MILITARY_ES_WINDOW_MS,
  maxRows = MILITARY_ES_MAX_ROWS,
  maxDocs = MILITARY_ES_MAX_DOCS,
  cacheMs = MILITARY_ES_CACHE_MS,
  negativeMs = MILITARY_ES_NEGATIVE_CACHE_MS,
  failureMs = MILITARY_ES_FAILURE_CACHE_MS,
  readDeadlineMs = MILITARY_ES_READ_DEADLINE_MS,
  lookbackMs = MILITARY_ES_LOOKBACK_MS,
  log = null,
} = {}) {
  const index = HISTORY_INDICES.military;
  let cached = null; // {expiresAt, answer}
  let failed = null; // {expiresAt}
  let pending = null;
  let active = 0;
  let lastFailureLog = 0;

  function logFailure(error) {
    if (typeof log !== 'function') return;
    const t = now();
    if (t - lastFailureLog < 60_000) return;
    lastFailureLog = t;
    try {
      log(
        `[gev-history bridge] military ES fallback unavailable (${loggableReason(error)})`,
      );
    } catch {
      /* a broken logger must not break the fail-closed path */
    }
  }

  async function readEs(requestT) {
    const newest = await es.search(index, {
      size: 1,
      sort: [{ '@timestamp': 'desc' }],
      _source: ['@timestamp'],
      query: {
        range: {
          '@timestamp': {
            lte: requestT + FUTURE_SKEW_MS,
            format: 'epoch_millis',
          },
        },
      },
    });
    const top = newest?.hits?.hits?.[0]?._source;
    const latest = docTimeMs(top);
    if (latest === null) return null;
    const read = await es.searchAll(index, {
      query: {
        bool: {
          filter: [
            {
              range: {
                '@timestamp': {
                  gte: latest - windowMs,
                  lte: latest,
                  format: 'epoch_millis',
                },
              },
            },
          ],
        },
      },
      sort: [{ '@timestamp': 'desc' }],
      _source: SOURCE,
      maxRows: maxDocs,
    });
    // newest position per aircraft (hits arrive newest first)
    const byHex = new Map();
    for (const hit of read.hits) {
      const doc = hit?._source ?? {};
      const hex = typeof doc.hex === 'string' ? doc.hex.toLowerCase() : '';
      if (!hex || byHex.has(hex)) continue;
      const row = readsbRow({ ...doc, hex }, latest);
      if (row) byHex.set(hex, row);
    }
    if (!byHex.size) return null;
    const all = [...byHex.values()];
    const rows = all.slice(0, maxRows);
    return {
      body: JSON.stringify(readsbBody(rows, latest)),
      lastOkAt: latest,
      coverage: null,
      truncated: read.truncated || all.length > maxRows,
    };
  }

  async function readBounded(requestT) {
    // the slot stays taken until the ES call settles; the client's own
    // deadline (DEFAULT_ES_TIMEOUT_MS covers connect, headers AND body)
    // always ends it, so a stuck call cannot hold it forever
    if (active >= 1) throw new HistoryUnavailableError('military_read_limit');
    active += 1;
    let timer = null;
    const read = readEs(requestT).then(
      (answer) => {
        active -= 1;
        return answer;
      },
      (error) => {
        active -= 1;
        throw error;
      },
    );
    const timedOut = Symbol('deadline');
    try {
      return await Promise.race([
        read,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(timedOut), readDeadlineMs);
        }),
      ]);
    } catch (error) {
      if (error === timedOut)
        throw new HistoryUnavailableError('military_read_deadline');
      // a fresh error carrying only the allowlisted reason: the original
      // may hold upstream text (a URL or key) in its message
      if (
        error instanceof HistoryUnavailableError &&
        loggableReason(error) !== 'military_es_error'
      )
        throw new HistoryUnavailableError(loggableReason(error));
      throw new HistoryUnavailableError('military_es_unavailable');
    } finally {
      clearTimeout(timer);
    }
  }

  async function read() {
    const t = now();
    if (cached && t < cached.expiresAt) return cached.answer;
    if (failed && t < failed.expiresAt) {
      logFailure(failed.error);
      throw new HistoryUnavailableError('military_es_unavailable');
    }
    if (!pending) {
      pending = readBounded(t).then(
        (answer) => {
          pending = null;
          failed = null;
          cached = {
            expiresAt: now() + (answer ? cacheMs : negativeMs),
            answer,
          };
          return answer;
        },
        (error) => {
          pending = null;
          failed = { expiresAt: now() + failureMs, error };
          logFailure(error);
          throw error instanceof HistoryUnavailableError
            ? error
            : new HistoryUnavailableError('military_es_unavailable');
        },
      );
    }
    return pending;
  }

  return { read, lookbackMs };
}

/** The bridge's injected `esFallback` reader for military, or null. */
export function militaryEsFallbackFromEnv(
  env = {},
  { now, fetchImpl, log } = {},
) {
  const config = militaryEsConfigFromEnv(env);
  if (!config) return null;
  const es = createHistoryEsClient({
    ...config.es,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return createMilitaryEsFallback({
    es,
    ...(now ? { now } : {}),
    log: typeof log === 'function' ? log : (line) => console.warn(line),
  });
}
