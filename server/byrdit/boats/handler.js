// Byrd-IT: HTTP API of the boat history tool, /api/byrdit/boats/*.
//
//   GET    /me                     { user, admin, directory }
//   GET    /list                   ?removed=1 (admin)  { boats, selected, removed? }
//   POST   /list                   { mmsi, name? }      201 { boat } | 200 { boat, existed }
//   POST   /list/bulk              { boats: [...] }     { added, existed, refused }
//   DELETE /list/:mmsi                                  soft delete
//   PUT    /selection              { mmsi: [...] }      { selected }
//   GET    /directory/search       ?q=&type=&flag=&lenMin=&lenMax=&seenSince=
//                                  &area=view|gulf&bbox=w,s,e,n&reports=1
//                                  &sort=&dir=&limit=
//   GET    /directory/facets       { status, types, flags }
//   POST   /history                { mmsi, from, to, band, minMinutes,
//                                    clusterNm, homeNm, area, trackMmsi? }
//
// Identity is the saved-trips rule: libraryIdentity() — the X-GEV-User header
// Nginx Proxy Manager sets from the login, honoured only when the TCP peer is a
// trusted proxy. Without that identity (GEV opened by direct LAN address) the
// caller is 'local' and is never the admin. Every write needs the header
// X-Requested-With: gev and, when the browser sends an Origin, an Origin host
// equal to the Host header (the plan library's rule).
//
// The list lives in files under GEV_BOATS_DIR; the directory and the history
// numbers come from the read-only history ES client. ES answers never reach the
// caller: the directory status is the only thing said about the index, and a
// failure is 503 { error: 'history_unavailable' } plus one log line with a
// short code.

import {
  HISTORY_INDICES,
  HistoryUnavailableError,
  createHistoryEsClient,
  esConfigFromEnv,
} from '../../../src/byrdit/history/historyEs.js';
import { libraryIdentity } from '../planLibrary/identity.js';
import { admitsStateChange } from '../planLibrary/api.js';
import {
  directoryBody,
  directoryReportQuery,
  directoryStatusOf,
  esUnreadable,
  parseDirectoryQuery,
  parseDirectoryReportCounts,
} from './esQueries.js';
import { createHistoryJob } from './historyJob.js';
import {
  vesselRoutingFromEnv,
  vesselSourcePlan,
} from '../../../src/byrdit/history/vesselRouting.js';
import { BoatsError, createStore, defaultRoot } from './store.js';

export const API_PREFIX = '/api/byrdit/boats';
/** A history or list body is small; a book of 10 boats is ~1 KiB. */
export const MAX_BODY_BYTES = 65_536;
/** Reports counted per directory hit: the page is at most 100 rows. */
export const REPORT_WINDOW_DAYS = 365;
/**
 * Directory searches with `reports=1` per user per minute: each one runs a
 * terms aggregation on both position streams, so typing in the finder with
 * the box ticked must not turn into a stream of them.
 */
export const REPORT_SEARCHES_PER_MINUTE = 20;

const UNAVAILABLE = 'Boat history is not available right now';
const SHORT_CODE = /^[a-z0-9_]{1,40}$/;
/** A directory row is only usable when it names a real vessel. */
const MMSI = /^\d{9}$/;
/** The rate windows are one minute wide. */
const RATE_WINDOW_MS = 60_000;

/**
 * Drop every window with nothing left inside it: a caller who stops asking
 * must not be remembered for ever, or the map only grows.
 * @param {Map<string, number[]>} windows
 * @param {number} at
 */
function pruneWindows(windows, at) {
  for (const [user, stamps] of windows) {
    const kept = stamps.filter((stamp) => at - stamp < RATE_WINDOW_MS);
    if (!kept.length) windows.delete(user);
    else if (kept.length !== stamps.length) windows.set(user, kept);
  }
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) {
        // Drain (keep nothing) so the 413 can reach the client, but only up
        // to one more limit's worth: an endless body is cut off.
        size += chunk.length;
        if (size > limit * 2) req.destroy();
        return;
      }
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(new BoatsError('too-large', 'The request is too large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('not an object');
        }
        resolve(value);
      } catch {
        reject(new BoatsError('bad-json', 'The request body is not JSON'));
      }
    });
    req.on('error', () => reject(new BoatsError('aborted', 'Request aborted')));
  });
}

function parseTarget(req) {
  if (req.url === undefined) return null;
  try {
    const url = new URL(req.url, 'http://local');
    decodeURIComponent(url.pathname);
    return url;
  } catch {
    return null;
  }
}

/** A raw (unparsed) target that belongs to this API. */
function isBoatsTarget(raw) {
  if (typeof raw !== 'string') return false;
  return /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)?\/api\/byrdit\/boats(?=[/?#]|$)/.test(
    raw,
  );
}

/** Per-request ES deadline for the boat history reads (ms). */
export const BOATS_ES_TIMEOUT_MS = 30_000;

/**
 * The history reader's own configuration (same URL, same reader key), with a
 * longer per-request deadline: one PIT page of a year of three boats' reports
 * can take longer than the 10 s the slider's small reads use. Never shorter
 * than what the environment set.
 * @param {{ timeoutMs?: number }} config
 */
export function boatsEsConfig(config) {
  const set = Number(config?.timeoutMs);
  return {
    ...config,
    timeoutMs: Math.max(Number.isFinite(set) ? set : 0, BOATS_ES_TIMEOUT_MS),
  };
}

/**
 * Who is calling: the proxy login when a trusted proxy set it, else 'local'.
 * An untrusted peer never gets to name itself.
 * @param {import('node:http').IncomingMessage} req
 * @param {object} env
 */
export function callerOf(req, env = process.env) {
  const who = libraryIdentity(req, env);
  return who
    ? { user: who.user, admin: who.admin }
    : { user: 'local', admin: false };
}

/**
 * The log line for an ES failure: a short fixed code only, never a message, an
 * URL or a key. A reason that is not a short code is logged as 'unknown'.
 * @param {any} error
 */
function logEs(error) {
  const reason = String(error?.reason ?? '');
  console.error('boats es:', SHORT_CODE.test(reason) ? reason : 'unknown');
}

/**
 * @param {{
 *   store?: ReturnType<typeof createStore>,
 *   es?: object|null,
 *   history?: ReturnType<typeof createHistoryJob>,
 *   normalizeDoc?: (hit: object) => object,
 *   loadModules?: () => Promise<{ computeSpots: Function,
 *     thinTrack: Function, normalizeDoc: Function }>,
 *   env?: object,
 *   now?: () => number,
 * }} [deps]
 * @returns {(req, res, next) => void}
 */
export function createBoatsHandler({
  store,
  es,
  history,
  normalizeDoc,
  loadModules,
  env = process.env,
  now = () => Date.now(),
  /** Verified NOAA range (t_b70503ac); default: from the environment. */
  vesselRouting = undefined,
} = {}) {
  const routing =
    vesselRouting === undefined
      ? vesselRoutingFromEnv(env, { now: now() })
      : vesselRouting;
  // Both are built on first use: a route this process never serves (or a test
  // with its own store and client) never creates the data root or the client.
  let boats = store;
  const getStore = () => {
    boats ??= createStore({ root: defaultRoot(env) });
    return boats;
  };

  let client = es;
  // An injected client (or an explicit null) is used as it is; only an absent
  // one is built from the environment on first use.
  let clientResolved = es !== undefined;
  function getEs() {
    if (!clientResolved) {
      const config = esConfigFromEnv(env);
      client = config ? createHistoryEsClient(boatsEsConfig(config)) : null;
      clientResolved = true;
    }
    return client ?? null;
  }

  let modules = null;
  async function getModules() {
    if (!loadModules) throw new Error('boats wiring: no module loader');
    modules ??= await loadModules();
    return modules;
  }

  let normalize = normalizeDoc ?? null;
  async function getNormalize() {
    if (normalize) return normalize;
    normalize = (await getModules()).normalizeDoc;
    return normalize;
  }

  let job = history ?? null;
  async function getHistory() {
    if (job) return job;
    const es = getEs();
    if (!es) {
      throw new BoatsError('history_unavailable', UNAVAILABLE, 503);
    }
    const pure = await getModules();
    job = createHistoryJob({
      es,
      computeSpots: pure.computeSpots,
      thinTrack: pure.thinTrack,
      vesselRouting: routing,
    });
    return job;
  }

  /**
   * The directory index status, proven by a size-0 search: no shard at all
   * means the index is not built yet, and a 403 means this key may not read it.
   */
  async function directoryStatus() {
    const es = getEs();
    if (!es) return 'off';
    try {
      return directoryStatusOf(
        await es.search(HISTORY_INDICES.vesselDirectory, {
          size: 0,
          track_total_hits: true,
          query: { match_all: {} },
        }),
      );
    } catch (error) {
      if (esUnreadable(error)) return 'unreadable';
      throw error;
    }
  }

  const reportStamps = new Map();
  /** Refuse a user's 21st `reports=1` search inside one minute (429 rate). */
  function admitReportSearch(user) {
    const at = now();
    pruneWindows(reportStamps, at);
    const recent = reportStamps.get(user) ?? [];
    if (recent.length >= REPORT_SEARCHES_PER_MINUTE) {
      throw new BoatsError(
        'rate',
        'Too many directory searches with the reports check: try again in a minute',
        429,
      );
    }
    recent.push(at);
    reportStamps.set(user, recent);
  }

  /** Per-boat report counts inside the box, on each stream separately. */
  async function reportCounts(mmsi, box, sinceMs) {
    const es = getEs();
    const toMs = now();
    const counts = new Map();
    if (!mmsi.length) return counts;
    // t_b70503ac: weekly outside the verified range, quarterly inside it,
    // live always; one index per request (the comma pair 504s at the proxy).
    for (const source of vesselSourcePlan(routing)) {
      const answer = await es.search(
        source.index,
        directoryReportQuery({
          mmsi,
          bbox: box,
          fromMs: sinceMs ?? toMs - REPORT_WINDOW_DAYS * 86_400_000,
          toMs: toMs + 86_400_000,
          routing: source.filter ? [source.filter] : [],
        }),
        { requireAllIndices: true },
      );
      for (const [boat, count] of parseDirectoryReportCounts(answer)) {
        counts.set(boat, (counts.get(boat) ?? 0) + count);
      }
    }
    return counts;
  }

  async function searchDirectory(url, who) {
    const es = getEs();
    if (!es) return { status: 'off', boats: [], total: 0 };
    const query = parseDirectoryQuery(url.searchParams);
    if (query.reports && query.area) admitReportSearch(who.user);
    let answer;
    try {
      answer = await es.search(
        HISTORY_INDICES.vesselDirectory,
        directoryBody(query),
      );
    } catch (error) {
      if (esUnreadable(error)) {
        return { status: 'unreadable', boats: [], total: 0 };
      }
      throw error;
    }
    if (directoryStatusOf(answer) === 'loading') {
      return { status: 'loading', boats: [], total: 0 };
    }
    const normalizeHit = await getNormalize();
    // A hit without a nine-digit mmsi is no vessel: it cannot be counted, shown
    // or asked about, so it never reaches the report pass or the answer.
    let found = (answer?.hits?.hits ?? [])
      .map((hit) => normalizeHit(hit))
      .filter((boat) => MMSI.test(String(boat?.mmsi ?? '')));
    if (query.reports && query.area) {
      const counts = await reportCounts(
        found.map((boat) => boat.mmsi),
        query.area.bbox,
        query.seenSinceMs,
      );
      found = found
        .filter((boat) => counts.has(boat.mmsi))
        .map((boat) => ({ ...boat, reportCount: counts.get(boat.mmsi) }));
    }
    return {
      status: 'ready',
      boats: found,
      // After the reports check the page is what is left: the index total
      // would read as "N of T" boats that reported there, which it is not.
      total:
        query.reports && query.area
          ? found.length
          : (answer?.hits?.total?.value ?? found.length),
    };
  }

  async function directoryFacets() {
    const es = getEs();
    if (!es) return { status: 'off', types: [], flags: [] };
    let answer;
    try {
      answer = await es.search(HISTORY_INDICES.vesselDirectory, {
        size: 0,
        track_total_hits: false,
        query: { match_all: {} },
        aggs: {
          types: { terms: { field: 'type_name', size: 100 } },
          flags: { terms: { field: 'flag', size: 300 } },
        },
      });
    } catch (error) {
      if (esUnreadable(error)) {
        return { status: 'unreadable', types: [], flags: [] };
      }
      throw error;
    }
    if (directoryStatusOf(answer) === 'loading') {
      return { status: 'loading', types: [], flags: [] };
    }
    const buckets = (name) =>
      (answer?.aggregations?.[name]?.buckets ?? []).map((bucket) => ({
        name: String(bucket?.key ?? ''),
        count: Number(bucket?.doc_count) || 0,
      }));
    return {
      status: 'ready',
      types: buckets('types'),
      flags: buckets('flags'),
    };
  }

  async function route(req, res, url, who) {
    const parts = url.pathname
      .slice(API_PREFIX.length)
      .split('/')
      .filter(Boolean);
    const method = req.method;
    const write = method !== 'GET' && method !== 'HEAD';
    if (write && !admitsStateChange(req)) {
      throw new BoatsError('csrf', 'Missing or foreign request origin', 403);
    }

    if (parts[0] === 'me' && parts.length === 1 && method === 'GET') {
      return send(res, 200, {
        user: who.user,
        admin: who.admin === true,
        directory: await directoryStatus(),
      });
    }

    if (parts[0] === 'list') {
      if (parts.length === 1 && method === 'GET') {
        const removed =
          url.searchParams.get('removed') === '1' && who.admin === true;
        return send(
          res,
          200,
          getStore().list(who.user, { admin: who.admin === true, removed }),
        );
      }
      if (parts.length === 1 && method === 'POST') {
        const body = await readBody(req, MAX_BODY_BYTES);
        const { boat, existed } = getStore().add(who.user, body, {
          admin: who.admin === true,
        });
        return existed
          ? send(res, 200, { boat, existed: true })
          : send(res, 201, { boat });
      }
      if (parts.length === 2 && parts[1] === 'bulk' && method === 'POST') {
        const body = await readBody(req, MAX_BODY_BYTES);
        return send(
          res,
          200,
          getStore().addMany(who.user, body.boats, {
            admin: who.admin === true,
          }),
        );
      }
      if (parts.length === 2 && method === 'DELETE') {
        return send(res, 200, {
          removed: true,
          ...getStore().remove(who.user, parts[1], {
            admin: who.admin === true,
          }),
        });
      }
    }

    if (parts[0] === 'selection' && parts.length === 1 && method === 'PUT') {
      const body = await readBody(req, MAX_BODY_BYTES);
      return send(res, 200, getStore().select(who.user, body.mmsi));
    }

    if (parts[0] === 'directory' && parts.length === 2 && method === 'GET') {
      if (parts[1] === 'search')
        return send(res, 200, await searchDirectory(url, who));
      if (parts[1] === 'facets') return send(res, 200, await directoryFacets());
    }

    if (parts[0] === 'history' && parts.length === 1 && method === 'POST') {
      const body = await readBody(req, MAX_BODY_BYTES);
      const runner = await getHistory();
      return send(res, 200, await runner.run(body, who));
    }

    throw new BoatsError('not-found', 'No such route', 404);
  }

  function boatsHandler(req, res, next) {
    const url = parseTarget(req);
    if (url === null) {
      if (req.url !== '//' && !isBoatsTarget(req.url)) return next();
      return send(res, 400, {
        error: 'bad-target',
        message: 'The request target is malformed',
      });
    }
    if (
      url.pathname !== API_PREFIX &&
      !url.pathname.startsWith(`${API_PREFIX}/`)
    ) {
      return next();
    }
    const who = callerOf(req, env);
    route(req, res, url, who).catch((error) => {
      if (error instanceof BoatsError) {
        return send(res, error.status, {
          error: error.code,
          message: error.message,
        });
      }
      if (
        error instanceof HistoryUnavailableError ||
        typeof error?.reason === 'string'
      ) {
        logEs(error);
        return send(res, 503, {
          error: 'history_unavailable',
          message: UNAVAILABLE,
        });
      }
      // Never echo internals (paths, bodies) to the caller or the log.
      console.error('boats error:', error?.code ?? error?.name);
      return send(res, 500, {
        error: 'internal',
        message: 'The boat service failed',
      });
    });
  }

  /** Test helper: how many callers hold a `reports=1` rate window. */
  boatsHandler.reportStampSize = () => reportStamps.size;
  return boatsHandler;
}
