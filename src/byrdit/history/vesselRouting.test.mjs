// Three-stream vessel routing (t_b70503ac) — /api/history readers.
//
// The contract under test:
//   - the LIVE stream is read on every request and is never time-bounded;
//   - NOAA outside the verified range [2020-01-05T16:13:46Z, cutoff) comes
//     from the weekly stream and inside it from the quarterly stream;
//   - no pre-2020 clamping;
//   - one search spans the three streams (a bool filter on _index and
//     @timestamp), so count / sort / collapse / maxRows semantics stay whole.
//
// The fake Elasticsearch below is `_index`-aware: documents live under real
// data-stream backing names, which is what a search sees.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryApi } from './historyApi.js';
import {
  NOAA_ARCHIVE_START,
  NOAA_ARCHIVE_START_MS,
  VESSEL_MANIFEST_VERSION,
  VESSEL_ROUTING_ENV,
  VESSEL_STREAMS,
  VesselRoutingError,
  backingPatterns,
  backingWildcard,
  noaaInsideClause,
  noaaOutsideClause,
  noaaSourcePlan,
  parseVesselRouting,
  requiredStreamNames,
  streamIndexClause,
  verifiedVesselManifest,
  vesselIndexExpression,
  vesselRoutingClause,
  vesselRoutingFromEnv,
  vesselSourcePlan,
  withVesselRouting,
} from './vesselRouting.js';
import { HISTORY_INDICES } from './historyEs.js';

const NOW = Date.UTC(2026, 11, 4, 6, 0, 0);
const START = NOAA_ARCHIVE_START_MS;
const CUT = Date.parse('2020-04-05T16:13:46.000Z');
const iso = (ms) => new Date(ms).toISOString();
const ENV = {
  GEV_HISTORY_ES_URL: 'https://es.example.test',
  GEV_HISTORY_ES_API_KEY: 'reader-key-value',
};
const Q2_END = Date.parse('2020-07-05T16:13:46.000Z');
const VALID_MANIFEST = {
  version: 1,
  archiveStart: NOAA_ARCHIVE_START,
  verifiedThrough: iso(CUT),
  quarters: [
    {
      id: '2020Q1',
      from: NOAA_ARCHIVE_START,
      to: iso(CUT),
      verified: true,
    },
  ],
};

const LIVE = '.ds-gev-history-vessels-2026.11.30-000001';
const WEEK = '.ds-gev-history-vessels-noaa-';
const QUART = '.ds-gev-quarterly-vessels-noaa-';

/** One position doc. */
const v = (at, mmsi, sog, lat = 29, lon = -94) => ({
  '@timestamp': iso(at),
  mmsi,
  location: { lat, lon },
  sog_kn: sog,
  cog_deg: 10,
  source: 'test',
});

// weekly before 2020, weekly inside the verified range (the copy that must
// disappear once a quarter is verified), weekly after it, quarterly inside
// and a stale quarterly copy outside, live in a backing and in a plain index.
const T_1995 = Date.parse('1995-06-01T00:00:00.000Z');
const T_Q_IN = Date.parse('2020-03-09T00:00:00.000Z');
const T_W_IN_COPY = Date.parse('2020-03-09T00:04:00.000Z');
const T_W_IN_OTHER = Date.parse('2020-03-10T00:00:00.000Z');
const T_W_OUT = Date.parse('2020-04-20T00:00:00.000Z');
const T_W_OUT_PLAIN = Date.parse('2020-04-25T00:00:00.000Z');
const T_Q_STALE_OUT = Date.parse('2020-04-20T00:04:00.000Z');
const T_W_2026 = Date.parse('2026-12-01T12:00:00.000Z');
const T_LIVE = Date.parse('2026-12-01T11:58:00.000Z');
const T_LIVE_PLAIN = Date.parse('2026-12-02T00:00:00.000Z');

const DATA = {
  [`${WEEK}1995.05.29-000001`]: [v(T_1995, '366000001', 3)],
  [`${WEEK}2020.03.02-000001`]: [
    v(T_W_IN_COPY, '366000001', 4.9),
    v(T_W_IN_OTHER, '366000001', 6),
  ],
  [`${WEEK}2020.04.13-000001`]: [v(T_W_OUT, '366000001', 5)],
  'gev-history-vessels-noaa': [v(T_W_OUT_PLAIN, '366000001', 5.5)],
  [`${WEEK}2026.11.30-000001`]: [v(T_W_2026, '366000001', 7)],
  [`${QUART}2020.01.05-000001`]: [
    v(T_Q_IN, '366000001', 4),
    // a stale copy outside the verified range must never be read
    v(T_Q_STALE_OUT, '366000001', 9),
  ],
  [LIVE]: [v(T_LIVE, '366000001', 12), v(T_LIVE, '366000002', 1.5)],
  'gev-history-vessels': [v(T_LIVE_PLAIN, '366000001', 8)],
};

// ------------------------------------------------------------------ fake ES
const get = (doc, field) => field.split('.').reduce((o, k) => o?.[k], doc);
const dateOf = (value) => (typeof value === 'number' ? value : Date.parse(value));

function createFakeEs(
  data,
  {
    forceTotal = null,
    failedShards = 0,
    timedOut = false,
    incompleteShards = false,
  } = {},
) {
  const calls = [];
  const pits = new Map();
  let pitSeq = 0;

  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const shards = () => {
    const total = incompleteShards ? 2 : 1;
    return {
      total,
      successful: total - failedShards - (incompleteShards ? 1 : 0),
      skipped: 0,
      failed: failedShards,
    };
  };

  /** Backing index names a stream token resolves to (exact or wildcard). */
  function namesOf(token) {
    return token.endsWith('*')
      ? Object.keys(data).filter((k) => k.startsWith(token.slice(0, -1)))
      : // a data-stream name resolves to its own backing indices (a
        // backing is `.ds-<stream>-<yyyy.MM.dd>-<gen>`), as ES does
        Object.keys(data).filter((k) => {
          if (k === token) return true;
          const prefix = `.ds-${token}-`;
          if (!k.startsWith(prefix)) return false;
          return /^\d{4}\.\d{2}\.\d{2}-\d+$/.test(k.slice(prefix.length));
        });
  }

  /** Expression tokens that resolve to no index at all. */
  function missingTokens(expression) {
    return expression
      .split(',')
      .filter((token) => !token.endsWith('*') && namesOf(token).length === 0);
  }

  /** All hits of an index expression (names, or `prefix*`). */
  function hitsOf(expression) {
    return expression.split(',').flatMap((token) => {
      const names = namesOf(token);
      return names.flatMap((name) =>
        (data[name] ?? []).map((doc, i) => ({
          _index: name,
          _id: `${name}#${i}`,
          _source: doc,
        })),
      );
    });
  }

  const valueOf = (hit, field) =>
    field === '_index' ? hit._index : get(hit._source, field);

  function matches(hit, q) {
    if (!q || q.match_all) return true;
    if (q.bool) {
      const should = q.bool.should ?? [];
      return (
        (q.bool.filter ?? []).every((f) => matches(hit, f)) &&
        !(q.bool.must_not ?? []).some((f) => matches(hit, f)) &&
        (should.length === 0 ||
          should.filter((f) => matches(hit, f)).length >=
            (q.bool.minimum_should_match ?? 1))
      );
    }
    if (q.term) {
      const [[field, want]] = Object.entries(q.term);
      const value = valueOf(hit, field);
      return value === (want?.value ?? want);
    }
    if (q.terms) {
      const [[field, want]] = Object.entries(q.terms);
      return want.includes(valueOf(hit, field));
    }
    if (q.prefix) {
      const [[field, spec]] = Object.entries(q.prefix);
      const prefix = typeof spec === 'string' ? spec : spec.value;
      const value = valueOf(hit, field);
      if (value === undefined || value === null) return false;
      return String(value)
        .toLowerCase()
        .startsWith(String(prefix).toLowerCase());
    }
    if (q.wildcard) {
      const [[field, spec]] = Object.entries(q.wildcard);
      const pattern = typeof spec === 'string' ? spec : spec.value;
      const value = valueOf(hit, field);
      if (value === undefined || value === null) return false;
      const asRegex = String(pattern)
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
      return new RegExp(`^${asRegex}$`).test(String(value));
    }
    if (q.regexp) {
      const [[field, spec]] = Object.entries(q.regexp);
      const pattern = typeof spec === 'string' ? spec : spec.value;
      const value = valueOf(hit, field);
      if (value === undefined || value === null) return false;
      return new RegExp(pattern).test(String(value));
    }
    if (q.range) {
      const [[field, r]] = Object.entries(q.range);
      const raw = get(hit._source, field);
      if (raw === undefined) return false;
      const value = field === '@timestamp' || r.format ? dateOf(raw) : raw;
      return (
        (r.gt === undefined || value > r.gt) &&
        (r.gte === undefined || value >= r.gte) &&
        (r.lt === undefined || value < r.lt) &&
        (r.lte === undefined || value <= r.lte)
      );
    }
    throw new Error(`fake ES: unsupported query ${JSON.stringify(q)}`);
  }

  function sortHits(hits, sort = []) {
    let out = hits.map((h, i) => ({ ...h, order: i }));
    for (const clause of [...sort].reverse()) {
      const [[field, dir]] = Object.entries(clause);
      if (field === '_shard_doc') continue;
      out = [...out].sort((a, b) => {
        const av = field === '@timestamp' ? dateOf(get(a._source, field)) : valueOf(a, field);
        const bv = field === '@timestamp' ? dateOf(get(b._source, field)) : valueOf(b, field);
        const c = av < bv ? -1 : av > bv ? 1 : 0;
        return dir === 'desc' ? -c : c;
      });
    }
    return out;
  }

  const sortKey = (hit) => [dateOf(get(hit._source, '@timestamp')), hit.order];
  const compareSort = (a, b) => (a[0] - b[0]) || (a[1] - b[1]);

  function aggregate(aggs, hits) {
    const out = {};
    for (const [name, spec] of Object.entries(aggs)) {
      if (spec.terms) {
        const groups = new Map();
        for (const h of hits) {
          const key = get(h._source, spec.terms.field);
          if (key === undefined) continue;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(h);
        }
        out[name] = {
          buckets: [...groups]
            .sort((a, b) => b[1].length - a[1].length)
            .slice(0, spec.terms.size)
            .map(([key, group]) => ({
              key,
              doc_count: group.length,
              ...(spec.aggs ? aggregate(spec.aggs, group) : {}),
            })),
        };
      } else if (spec.filter) {
        const group = hits.filter((h) => matches(h, spec.filter));
        out[name] = {
          doc_count: group.length,
          ...(spec.aggs ? aggregate(spec.aggs, group) : {}),
        };
      } else if (spec.date_histogram) {
        const dh = spec.date_histogram;
        const msOf = (t) => Number(/^(\d+)ms$/.exec(t ?? '0ms')[1]);
        const interval = msOf(dh.fixed_interval);
        const offset = msOf(dh.offset);
        const groups = new Map();
        for (const h of hits) {
          const t = dateOf(get(h._source, dh.field));
          const key = Math.floor((t - offset) / interval) * interval + offset;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(h);
        }
        out[name] = {
          buckets: [...groups]
            .sort((a, b) => a[0] - b[0])
            .filter(([, group]) => group.length >= (dh.min_doc_count ?? 0))
            .map(([key, group]) => ({
              key,
              doc_count: group.length,
              ...(spec.aggs ? aggregate(spec.aggs, group) : {}),
            })),
        };
      } else if (spec.top_hits) {
        const keep = Array.isArray(spec.top_hits._source)
          ? spec.top_hits._source
          : null;
        out[name] = {
          hits: {
            hits: sortHits(group(hits), spec.top_hits.sort)
              .slice(0, spec.top_hits.size ?? 3)
              .map((h) => ({
                _index: h._index,
                _id: h._id,
                _source: keep
                  ? Object.fromEntries(
                      Object.entries(h._source).filter(([k]) => keep.includes(k)),
                    )
                  : h._source,
              })),
          },
        };
      } else if (spec.max) {
        const values = hits.map((h) => get(h._source, spec.max.field));
        out[name] = { value: values.length ? Math.max(...values) : null };
      } else {
        throw new Error(`fake ES: unsupported agg ${name}`);
      }
    }
    return out;
  }
  // top_hits receives the already-grouped hits; identity keeps it readable
  const group = (hits) => hits.map((h) => h);

  function search(expression, body) {
    let hits = hitsOf(expression).filter((h) => matches(h, body.query));
    hits = sortHits(hits, body.sort);
    if (body.collapse) {
      const seen = new Set();
      hits = hits.filter((h) => {
        const key = get(h._source, body.collapse.field);
        if (key === undefined || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    const total = forceTotal ?? hits.length;
    const page = hits.slice(0, body.size ?? 10);
    return {
      took: 1,
      timed_out: timedOut,
      _shards: shards(),
      hits: {
        total: { value: total, relation: 'eq' },
        hits: page.map((h) => ({
          _index: h._index,
          _id: h._id,
          _source: h._source,
          sort: sortKey(h),
        })),
      },
      ...(body.aggs ? { aggregations: aggregate(body.aggs, hits) } : {}),
    };
  }

  /** PIT page (what the real client's searchAll sends to /_search). */
  function pitPage(expression, body) {
    let hits = hitsOf(expression)
      .filter((h) => matches(h, body.query))
      .map((h, i) => ({ ...h, order: i }))
      .sort((a, b) => compareSort(sortKey(a), sortKey(b)));
    const total = forceTotal ?? hits.length;
    if (body.search_after) {
      hits = hits.filter(
        (h) => compareSort(sortKey(h), body.search_after) > 0,
      );
    }
    return {
      took: 1,
      timed_out: timedOut,
      _shards: shards(),
      pit_id: body.pit.id,
      hits: {
        total: { value: total, relation: 'eq' },
        hits: hits.slice(0, body.size).map((h) => ({
          _index: h._index,
          _id: h._id,
          _source: h._source,
          sort: sortKey(h),
        })),
      },
    };
  }

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({
      method: init.method ?? 'GET',
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      body,
    });
    if (u.pathname === '/_security/_authenticate') {
      return reply({
        authentication_type: 'api_key',
        api_key: { name: 'gev-history-reader' },
      });
    }
    const ignoreUnavailable =
      u.searchParams.get('ignore_unavailable') === 'true';
    const missing = (expression) => {
      const gone = missingTokens(expression);
      if (ignoreUnavailable || gone.length === 0) return null;
      return reply(
        {
          error: {
            type: 'index_not_found_exception',
            reason: `no such index [${gone[0]}]`,
          },
        },
        404,
      );
    };
    if (u.pathname.endsWith('/_pit') && init.method === 'POST') {
      const expression = decodeURIComponent(u.pathname.slice(1, -5));
      const failed = missing(expression);
      if (failed) return failed;
      const id = `pit-${++pitSeq}`;
      pits.set(id, expression);
      return reply({ id });
    }
    if (u.pathname === '/_pit' && init.method === 'DELETE') {
      pits.delete(body.id);
      return reply({ succeeded: true });
    }
    if (u.pathname === '/_search' && body?.pit) {
      const failed = missing(pits.get(body.pit.id));
      if (failed) return failed;
      return reply(pitPage(pits.get(body.pit.id), body));
    }
    if (u.pathname.endsWith('/_search')) {
      const expression = decodeURIComponent(u.pathname.slice(1, -8));
      const failed = missing(expression);
      if (failed) return failed;
      return reply(search(expression, body));
    }
    return reply({}, 404);
  }

  const searches = () => calls.filter((c) => c.path.endsWith('/_search'));
  const searchesOn = (expression) =>
    calls.filter(
      (c) => c.path === `/${expression}/_search` || c.path === '/_search',
    );
  return { calls, fetchImpl, searches, searchesOn };
}

function makeApi(env = ENV, data = DATA, opts = {}) {
  const fake = createFakeEs(data, opts.fake);
  const api = createHistoryApi({
    env,
    fetchImpl: fake.fetchImpl,
    now: () => NOW,
    log: () => {},
    allow: () => true,
  });
  return { api, fake };
}

/** One request through the middleware the way Vite mounts it. */
async function call(api, path) {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = String(value);
    },
    end(text) {
      this.body = String(text ?? '');
      this.resolve();
    },
  };
  const done = new Promise((resolve) => (res.resolve = resolve));
  let nexted = false;
  api(
    {
      url: path,
      method: 'GET',
      headers: { host: 'localhost' },
      socket: { remoteAddress: '127.0.0.1' },
    },
    res,
    () => {
      nexted = true;
      res.resolve();
    },
  );
  await done;
  return {
    status: nexted ? 'next' : res.statusCode,
    headers: res.headers,
    body: res.body,
    json: res.body ? JSON.parse(res.body) : null,
  };
}

const ACTIVE = { ...ENV, [VESSEL_ROUTING_ENV]: iso(CUT) };
const TRACK = (from, to) =>
  `/api/history/track?feed=vessels&id=366000001&from=${from}&to=${to}`;

// ------------------------------------------------------------------- config
test('start instant is the verified NOAA archive start', () => {
  assert.equal(NOAA_ARCHIVE_START, '2020-01-05T16:13:46.000Z');
  assert.equal(NOAA_ARCHIVE_START_MS, 1578240826000);
  assert.equal(Date.parse(NOAA_ARCHIVE_START), START);
});

test('routing config: unset or empty means no verified range', () => {
  assert.equal(parseVesselRouting(undefined), null);
  assert.equal(parseVesselRouting(null), null);
  assert.equal(parseVesselRouting('   '), null);
  assert.equal(vesselRoutingFromEnv({}), null);
});

test('routing config: cutoff == start is the initial state (inactive)', () => {
  const routing = parseVesselRouting(NOAA_ARCHIVE_START, { now: NOW });
  assert.deepEqual(
    { startMs: routing.startMs, cutoffMs: routing.cutoffMs, active: routing.active },
    { startMs: START, cutoffMs: START, active: false },
  );
});

test('routing config: the exact Q1 manifest boundary is active', () => {
  const routing = parseVesselRouting(iso(CUT), { now: NOW });
  assert.equal(routing.active, true);
  assert.equal(routing.startMs, START);
  assert.equal(routing.cutoffMs, CUT);
  assert.equal(routing.quarter, '2020Q1');
  assert.equal(routing.manifestVersion, VESSEL_MANIFEST_VERSION);
  const noMillis = parseVesselRouting('2020-04-05T16:13:46Z', { now: NOW });
  assert.equal(noMillis.active, true);
  assert.equal(noMillis.cutoffMs, CUT);
});

test('manifest: Q1 is the only verified quarter and its exact end is the boundary', () => {
  const verified = verifiedVesselManifest();
  assert.deepEqual(
    verified.boundaries.map((quarter) => [quarter.id, quarter.fromMs, quarter.toMs]),
    [['2020Q1', START, CUT]],
  );
  assert.equal(verified.throughMs, CUT);
});

test('routing config refuses every instant that is not an exact manifest boundary', () => {
  for (const value of [
    '2020-02-01T00:00:00.000Z', // inside Q1
    '2020-04-05T16:13:45.999Z', // 1 ms before the boundary
    '2020-04-05T16:13:47.000Z', // 1 s after the boundary
    iso(Q2_END), // Q2 is not verified yet
    '2026-01-01T00:00:00.000Z', // far beyond the manifest
  ]) {
    assert.throws(
      () => parseVesselRouting(value, { now: NOW }),
      (error) =>
        error instanceof VesselRoutingError &&
        /not the exact end of a verified quarter/.test(error.message),
      value,
    );
  }
});

test('routing config refuses a malformed, gapped or unverified manifest', () => {
  const cases = [
    [null, /must be an object/],
    [{ ...VALID_MANIFEST, version: 2 }, /version must be/],
    [{ ...VALID_MANIFEST, archiveStart: '2020-01-06T00:00:00.000Z' }, /archiveStart must be/],
    [{ ...VALID_MANIFEST, quarters: [] }, /no verified quarters/],
    [
      {
        ...VALID_MANIFEST,
        quarters: [{ ...VALID_MANIFEST.quarters[0], verified: false }],
      },
      /not marked verified/,
    ],
    [
      {
        ...VALID_MANIFEST,
        quarters: [
          VALID_MANIFEST.quarters[0],
          { id: '2020Q2', from: '2020-04-06T00:00:00.000Z', to: iso(Q2_END), verified: true },
        ],
      },
      /does not start at the previous quarter's end/,
    ],
    [
      {
        ...VALID_MANIFEST,
        verifiedThrough: '2020-04-06T00:00:00.000Z',
      },
      /verifiedThrough does not match/,
    ],
  ];
  for (const [manifest, reason] of cases) {
    assert.throws(
      () => parseVesselRouting(iso(CUT), { now: NOW, manifest }),
      (error) => error instanceof VesselRoutingError && reason.test(error.message),
      String(reason),
    );
  }
});

test('routing config accepts a manifest with a verified Q2 boundary', () => {
  const twoQuarters = {
    ...VALID_MANIFEST,
    verifiedThrough: iso(Q2_END),
    quarters: [
      VALID_MANIFEST.quarters[0],
      { id: '2020Q2', from: iso(CUT), to: iso(Q2_END), verified: true },
    ],
  };
  const routing = parseVesselRouting(iso(Q2_END), {
    now: NOW,
    manifest: twoQuarters,
  });
  assert.equal(routing.active, true);
  assert.equal(routing.cutoffMs, Q2_END);
  assert.equal(routing.quarter, '2020Q2');
});

test('routing config refuses malformed, pre-start and future cutoffs', () => {
  for (const [value, reason] of [
    ['2020-04-05', /ISO instant/],
    ['2020-04-05T16:13:46+00:00', /ISO instant/],
    ['2019-12-31T00:00:00Z', /before the NOAA archive start/],
    ['2030-01-01T00:00:00Z', /in the future/],
  ]) {
    assert.throws(
      () => parseVesselRouting(value, { now: NOW }),
      (error) => error instanceof VesselRoutingError && reason.test(error.message),
      value,
    );
  }
});

test('index expression: legacy pair until a quarter is verified, then all three', () => {
  assert.equal(vesselIndexExpression(null), 'gev-history-vessels,gev-history-vessels-noaa');
  assert.equal(
    vesselIndexExpression(parseVesselRouting(NOAA_ARCHIVE_START, { now: NOW })),
    'gev-history-vessels,gev-history-vessels-noaa',
  );
  assert.equal(
    vesselIndexExpression(parseVesselRouting(iso(CUT), { now: NOW })),
    HISTORY_INDICES.vesselsAll,
  );
  assert.equal(
    HISTORY_INDICES.vesselsAll,
    'gev-history-vessels,gev-history-vessels-noaa,gev-quarterly-vessels-noaa',
  );
});

test('backing patterns name the plain index and the exact backing shape', () => {
  assert.deepEqual(backingPatterns('gev-history-vessels-noaa'), [
    'gev-history-vessels-noaa',
    '.ds-gev-history-vessels-noaa-????.??.??-??????',
  ]);
  assert.equal(
    backingWildcard('gev-history-vessels'),
    '.ds-gev-history-vessels-????.??.??-??????',
  );
});

test('stream _index clauses are disjoint: no branch matches another branch', () => {
  const names = [
    'gev-history-vessels',
    'gev-history-vessels-noaa',
    'gev-quarterly-vessels-noaa',
    '.ds-gev-history-vessels-2026.11.30-000001',
    '.ds-gev-history-vessels-2020.03.09-001234',
    '.ds-gev-history-vessels-noaa-2020.03.09-000409',
    '.ds-gev-history-vessels-noaa-2020.03.09-0004090',
    '.ds-gev-quarterly-vessels-noaa-2020.01.05-000001',
    // adversarial siblings a prefix match would have caught
    '.ds-gev-history-vessels-archive-2026.11.30-000001',
    '.ds-gev-history-vessels-noaa-extra-2020.03.09-000409',
    '.ds-gev-history-vessels-old.raw',
    '.ds-gev-quarterly-vessels-noaa-other-2020.01.05-000001',
    'gev-history-vessels-noaa-quarterly',
    'other-index',
  ];
  const clauseMatches = (clause, name) =>
    clause.bool.should.some((branch) => {
      const term = branch.term?._index;
      if (term !== undefined) return name === term;
      const pattern = branch.wildcard?._index?.value;
      if (pattern === undefined) return false;
      const asRegex = String(pattern)
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
      return new RegExp(`^${asRegex}$`).test(name);
    });
  const clauses = {
    live: streamIndexClause(VESSEL_STREAMS.live),
    weekly: streamIndexClause(VESSEL_STREAMS.weekly),
    quarterly: streamIndexClause(VESSEL_STREAMS.quarterly),
  };
  for (const name of names) {
    const hits = Object.entries(clauses)
      .filter(([, clause]) => clauseMatches(clause, name))
      .map(([stream]) => stream);
    assert.ok(hits.length <= 1, `${name} matched ${hits.join(' + ')}`);
  }
  assert.deepEqual(
    names.filter((name) => clauseMatches(clauses.live, name)),
    ['gev-history-vessels', '.ds-gev-history-vessels-2026.11.30-000001', '.ds-gev-history-vessels-2020.03.09-001234'],
  );
  assert.ok(clauseMatches(clauses.weekly, '.ds-gev-history-vessels-noaa-2020.03.09-000409'));
  assert.ok(!clauseMatches(clauses.live, '.ds-gev-history-vessels-noaa-2020.03.09-000409'));
  assert.ok(clauseMatches(clauses.quarterly, '.ds-gev-quarterly-vessels-noaa-2020.01.05-000001'));
});

// ------------------------------------------------------------------- clauses
test('routing clause is one bool filter: live any time, weekly outside, quarterly inside', () => {
  const routing = parseVesselRouting(iso(CUT), { now: NOW });
  assert.deepEqual(vesselRoutingClause(routing), {
    bool: {
      should: [
        {
          bool: {
            should: [
              { term: { _index: 'gev-history-vessels' } },
              { wildcard: { _index: { value: backingWildcard('gev-history-vessels') } } },
            ],
            minimum_should_match: 1,
          },
        },
        {
          bool: {
            filter: [
              {
                bool: {
                  should: [
                    { term: { _index: 'gev-history-vessels-noaa' } },
                    { wildcard: { _index: { value: backingWildcard('gev-history-vessels-noaa') } } },
                  ],
                  minimum_should_match: 1,
                },
              },
              {
                bool: {
                  should: [
                    {
                      range: {
                        '@timestamp': { lt: START, format: 'epoch_millis' },
                      },
                    },
                    {
                      range: {
                        '@timestamp': { gte: CUT, format: 'epoch_millis' },
                      },
                    },
                  ],
                  minimum_should_match: 1,
                },
              },
            ],
          },
        },
        {
          bool: {
            filter: [
              {
                bool: {
                  should: [
                    { term: { _index: 'gev-quarterly-vessels-noaa' } },
                    { wildcard: { _index: { value: backingWildcard('gev-quarterly-vessels-noaa') } } },
                  ],
                  minimum_should_match: 1,
                },
              },
              {
                range: {
                  '@timestamp': {
                    gte: START,
                    lt: CUT,
                    format: 'epoch_millis',
                  },
                },
              },
            ],
          },
        },
      ],
      minimum_should_match: 1,
    },
  });
});

test('routing clause is absent while inactive; the filter list is untouched', () => {
  const routing = parseVesselRouting(NOAA_ARCHIVE_START, { now: NOW });
  assert.equal(vesselRoutingClause(routing), null);
  assert.equal(vesselRoutingClause(null), null);
  const filter = [{ term: { mmsi: '366000001' } }];
  assert.equal(withVesselRouting(filter, routing), filter);
});

test('no pre-2020 clamping: the weekly lower branch has no lower bound', () => {
  const routing = parseVesselRouting(iso(CUT), { now: NOW });
  const outside = noaaOutsideClause(routing);
  const below = outside.bool.should[0].range['@timestamp'];
  assert.deepEqual(below, { lt: START, format: 'epoch_millis' });
  assert.equal('gte' in below, false);
  assert.deepEqual(noaaInsideClause(routing), {
    range: { '@timestamp': { gte: START, lt: CUT, format: 'epoch_millis' } },
  });
});

test('boat-tool source plan: weekly always, quarterly only with a verified range', () => {
  assert.deepEqual(noaaSourcePlan(null), [
    { index: VESSEL_STREAMS.weekly, filter: null },
  ]);
  assert.deepEqual(vesselSourcePlan(null), [
    { name: 'noaa', index: VESSEL_STREAMS.weekly, filter: null },
    { name: 'live', index: VESSEL_STREAMS.live, filter: null },
  ]);
  const routing = parseVesselRouting(iso(CUT), { now: NOW });
  assert.deepEqual(noaaSourcePlan(routing), [
    { index: VESSEL_STREAMS.weekly, filter: noaaOutsideClause(routing) },
    { index: VESSEL_STREAMS.quarterly, filter: noaaInsideClause(routing) },
  ]);
  assert.deepEqual(
    vesselSourcePlan(routing).map((s) => [s.name, s.index]),
    [
      ['noaa', VESSEL_STREAMS.weekly],
      ['noaa', VESSEL_STREAMS.quarterly],
      ['live', VESSEL_STREAMS.live],
    ],
  );
});

test('required streams: two while inactive, all three once a quarter is verified', () => {
  assert.deepEqual(requiredStreamNames(null), [
    VESSEL_STREAMS.live,
    VESSEL_STREAMS.weekly,
  ]);
  assert.deepEqual(
    requiredStreamNames(parseVesselRouting(NOAA_ARCHIVE_START, { now: NOW })),
    [VESSEL_STREAMS.live, VESSEL_STREAMS.weekly],
  );
  assert.deepEqual(
    requiredStreamNames(parseVesselRouting(iso(CUT), { now: NOW })),
    [VESSEL_STREAMS.live, VESSEL_STREAMS.weekly, VESSEL_STREAMS.quarterly],
  );
});

// -------------------------------------------------------------- /track reads
test('/track routes one PIT search across the three streams (active)', async () => {
  const { api, fake } = makeApi(ACTIVE);
  const r = await call(api, TRACK(iso(Date.parse('2020-03-08T00:00:00Z')), iso(Date.parse('2020-03-12T00:00:00Z'))));
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(
    r.json.path.map((p) => new Date(p[0] * 1000).toISOString()),
    [iso(T_Q_IN)],
    'the weekly copy inside the verified range is not read',
  );
  assert.equal(r.headers['x-history-read'], '1');
  const pit = fake.calls.find((c) => c.method === 'POST' && c.path.endsWith('/_pit'));
  assert.equal(pit.path, '/gev-history-vessels,gev-history-vessels-noaa,gev-quarterly-vessels-noaa/_pit');
  assert.equal(pit.query.ignore_unavailable, 'false');
  assert.equal(pit.query.allow_no_indices, 'false');
  assert.equal(
    fake.searches().length,
    1,
    'one search, not one per stream',
  );
  const search = fake.searches()[0];
  assert.equal(search.query.allow_partial_search_results, 'false');
  const body = search.body;
  assert.deepEqual(
    body.query.bool.filter[2],
    vesselRoutingClause(parseVesselRouting(iso(CUT), { now: NOW })),
  );
});

const STREAM_NAMES = [VESSEL_STREAMS.live, VESSEL_STREAMS.weekly, VESSEL_STREAMS.quarterly];
const withoutStream = (stream) =>
  Object.fromEntries(
    Object.entries(DATA).filter(
      ([name]) => name !== stream && !name.startsWith(`.ds-${stream}-`),
    ),
  );

test('/track fails closed for each missing required stream (active)', async () => {
  for (const stream of STREAM_NAMES) {
    const { api, fake } = makeApi(ACTIVE, withoutStream(stream));
    const r = await call(
      api,
      TRACK('2020-03-08T00:00:00.000Z', '2020-03-12T00:00:00.000Z'),
    );
    assert.equal(r.status, 503, `${stream}: ${r.body}`);
    assert.deepEqual(r.json, { error: 'history_unavailable' });
    assert.ok(
      fake.calls.some((c) => c.query?.ignore_unavailable === 'false'),
      `${stream}: the read asked ES to fail on a missing index`,
    );
  }
});

test('/track fails closed on partial shard results or a timed-out search', async () => {
  for (const fakeOptions of [
    { failedShards: 1 },
    { timedOut: true },
    { incompleteShards: true },
  ]) {
    const { api } = makeApi(ACTIVE, DATA, { fake: fakeOptions });
    const r = await call(
      api,
      TRACK('2020-03-08T00:00:00.000Z', '2020-03-12T00:00:00.000Z'),
    );
    assert.equal(r.status, 503, JSON.stringify(fakeOptions));
    assert.deepEqual(r.json, { error: 'history_unavailable' });
  }
});

test('/track still tolerates a missing quarterly stream while routing is inactive', async () => {
  const { api } = makeApi(ENV, withoutStream(VESSEL_STREAMS.quarterly));
  const r = await call(
    api,
    TRACK('2020-03-08T00:00:00.000Z', '2020-03-12T00:00:00.000Z'),
  );
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(
    r.json.path.map((p) => new Date(p[0] * 1000).toISOString()),
    [iso(T_W_IN_COPY), iso(T_W_IN_OTHER)],
  );
});

test('/track keeps serving pre-2020 weekly positions (no clamping)', async () => {
  const { api } = makeApi(ACTIVE);
  const r = await call(api, TRACK('1995-05-30T00:00:00.000Z', '1995-06-02T00:00:00.000Z'));
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(
    r.json.path.map((p) => new Date(p[0] * 1000).toISOString()),
    [iso(T_1995)],
  );
});

test('/track reads weekly after the cutoff and never the stale quarterly copy', async () => {
  const { api } = makeApi(ACTIVE);
  const r = await call(api, TRACK('2020-04-15T00:00:00.000Z', '2020-05-05T00:00:00.000Z'));
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(
    r.json.path.map((p) => new Date(p[0] * 1000).toISOString()),
    [iso(T_W_OUT), iso(T_W_OUT_PLAIN)],
    'both weekly shapes (backing and plain index) are kept; the quarterly copy outside the range is not',
  );
});

test('/track always includes the live stream, also after the cutoff', async () => {
  const { api } = makeApi(ACTIVE);
  const r = await call(api, TRACK('2026-11-30T00:00:00.000Z', '2026-12-03T00:00:00.000Z'));
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(
    r.json.path.map((p) => new Date(p[0] * 1000).toISOString()),
    [iso(T_LIVE), iso(T_W_2026), iso(T_LIVE_PLAIN)],
  );
  assert.ok(r.json.sources.includes('test'));
});

test('/track without a verified range is the historical two-stream read', async () => {
  const { api, fake } = makeApi(ENV);
  const r = await call(api, TRACK('2020-03-08T00:00:00.000Z', '2020-03-12T00:00:00.000Z'));
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(
    r.json.path.map((p) => new Date(p[0] * 1000).toISOString()),
    [iso(T_W_IN_COPY), iso(T_W_IN_OTHER)],
    'the quarterly stream is not read and both weekly copies are still served',
  );
  const pit = fake.calls.find((c) => c.method === 'POST' && c.path.endsWith('/_pit'));
  assert.equal(pit.path, '/gev-history-vessels,gev-history-vessels-noaa/_pit');
  assert.equal(fake.searches()[0].body.query.bool.filter.length, 2);
});

test('/track sampling keeps the routing filter (same query, one agg request)', async () => {
  // total > TRACK_READ_MAX makes /track sample the whole range instead
  const { api, fake } = makeApi(ACTIVE, DATA, { fake: { forceTotal: 60_000 } });
  const r = await call(api, TRACK('2020-04-15T00:00:00.000Z', '2020-05-05T00:00:00.000Z'));
  assert.equal(r.status, 200, r.body);
  assert.equal(r.headers['x-history-sampled'], '1');
  const searches = fake.searches();
  assert.equal(searches.length, 2, 'stop-when-over page + one sampling search');
  assert.deepEqual(searches[1].body.query, searches[0].body.query);
  assert.ok(searches[1].body.aggs.t.date_histogram);
});

// -------------------------------------------------------------- /slice reads
const SLICE = (t) => `/api/history/slice?feed=vessels&t=${t}`;
const rowOf = (r, mmsi) => r.json.rows.find((row) => row.mmsi === mmsi);

test('/slice chooses the newest position across the routed streams (active)', async () => {
  const { api, fake } = makeApi(ACTIVE);
  const r = await call(api, SLICE(iso(Date.parse('2020-03-09T00:05:00Z'))));
  assert.equal(r.status, 200, r.body);
  const row = rowOf(r, '366000001');
  assert.equal(row.speed, 4, 'quarterly doc wins; the weekly copy inside the range is not read');
  assert.equal(r.json.rows.length, 1);
  const search = fake.calls.find((c) => c.path.endsWith('/_search'));
  assert.equal(search.query.ignore_unavailable, 'false');
  assert.equal(search.query.allow_partial_search_results, 'false');
});

test('/slice after the cutoff reads the weekly stream (active)', async () => {
  const { api } = makeApi(ACTIVE);
  const r = await call(api, SLICE(iso(Date.parse('2020-04-20T00:05:00Z'))));
  assert.equal(r.status, 200, r.body);
  assert.equal(rowOf(r, '366000001').speed, 5, 'weekly wins; the quarterly copy outside the range is not read');
});

test('/slice before 2020 reads the weekly stream unclamped (active)', async () => {
  const { api } = makeApi(ACTIVE);
  const r = await call(api, SLICE(iso(Date.parse('1995-06-01T00:05:00Z'))));
  assert.equal(r.status, 200, r.body);
  assert.equal(rowOf(r, '366000001').speed, 3);
});

test('/slice preserves the live stream beside the weekly one (active)', async () => {
  const { api } = makeApi(ACTIVE);
  const r = await call(api, SLICE(iso(Date.parse('2026-12-01T12:01:00Z'))));
  assert.equal(r.status, 200, r.body);
  assert.equal(rowOf(r, '366000001').speed, 7, 'weekly newest wins for mmsi 1');
  assert.equal(rowOf(r, '366000002').speed, 1.5, 'a live-only vessel is still returned');
  assert.equal(r.json.rows.length, 2);
});

test('/slice without a verified range keeps the two-stream read', async () => {
  const { api, fake } = makeApi(ENV);
  const r = await call(api, SLICE(iso(Date.parse('2020-03-09T00:05:00Z'))));
  assert.equal(r.status, 200, r.body);
  assert.equal(rowOf(r, '366000001').speed, 4.9, 'weekly copy served; the quarterly index is not searched');
  assert.ok(!fake.calls.some((c) => c.path.includes('quarterly')));
  const search = fake.calls.find((c) => c.path.endsWith('/_search'));
  assert.equal(
    search.path,
    '/gev-history-vessels,gev-history-vessels-noaa/_search',
  );
});

test('/slice fails closed when a required stream is missing (active)', async () => {
  for (const stream of STREAM_NAMES) {
    const { api } = makeApi(ACTIVE, withoutStream(stream));
    const r = await call(api, SLICE(iso(Date.parse('2020-03-09T00:05:00Z'))));
    assert.equal(r.status, 503, `${stream}: ${r.body}`);
    assert.deepEqual(r.json, { error: 'history_unavailable' });
  }
});
