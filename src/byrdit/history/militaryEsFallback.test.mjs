import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MILITARY_ES_FLAG,
  MILITARY_ES_MAX_ROWS,
  createMilitaryEsFallback,
  militaryEsConfigFromEnv,
  militaryEsFallbackFromEnv,
} from './militaryEsFallback.js';
import {
  collectorBridgePlugin,
  createCollectorBridge,
} from './collectorBridge.js';
import { BRIDGE_FEEDS } from './feeds.js';
import { HistoryUnavailableError } from './historyEs.js';
import { feedDisplayState } from './staleness.js';

/**
 * t_c3225889 (owner "gev should be pulled from es"): /api/military answers
 * from the newest RECORDED snapshot in gev-history-military when the
 * collector's own copy is stale or the collector is down; never from
 * adsb.lol; the collector's answer is kept when ES has nothing newer.
 */

const T0 = Date.UTC(2026, 11, 22, 12, 0, 0);

function doc(hex, ts, extra = {}) {
  return {
    hex,
    '@timestamp': ts,
    location: { lat: 31.5, lon: -97.1 },
    callsign: `CS${hex}`,
    registration: 'R1',
    type: 'C17',
    db_flags: 1,
    on_ground: false,
    baro_alt_m: 3048,
    geo_alt_m: 3100,
    velocity_ms: 205.8,
    track_deg: 90,
    vert_rate_ms: 0,
    squawk: '1234',
    source: 'adsb.lol',
    ...extra,
  };
}

/** A fake reader client over an in-memory doc list. */
function fakeEs(docs, { fail = null } = {}) {
  const calls = { search: 0, searchAll: 0, bodies: [] };
  return {
    calls,
    async search(_index, body) {
      calls.search += 1;
      calls.bodies.push(body);
      if (fail) throw fail;
      const lte = body.query.range['@timestamp'].lte;
      const hit = docs
        .filter((d) => d['@timestamp'] <= lte)
        .sort((a, b) => b['@timestamp'] - a['@timestamp'])[0];
      return {
        hits: {
          hits: hit ? [{ _source: { '@timestamp': hit['@timestamp'] } }] : [],
        },
      };
    },
    async searchAll(_index, spec) {
      calls.searchAll += 1;
      calls.bodies.push(spec);
      if (fail) throw fail;
      const { gte, lte } = spec.query.bool.filter[0].range['@timestamp'];
      const hits = docs
        .filter((d) => d['@timestamp'] >= gte && d['@timestamp'] <= lte)
        .sort((a, b) => b['@timestamp'] - a['@timestamp'])
        .map((d) => ({ _source: d }));
      return { hits, total: hits.length, truncated: false, pages: 1 };
    },
  };
}

function reader(docs, opts = {}) {
  const clock = { now: T0 };
  const es = fakeEs(docs, opts);
  return {
    clock,
    es,
    fb: createMilitaryEsFallback({
      es,
      now: () => clock.now,
      log: opts.log ?? null,
      readDeadlineMs: opts.readDeadlineMs ?? 8_000,
    }),
  };
}

test('flag and reader-key settings gate the reader', () => {
  assert.equal(militaryEsConfigFromEnv({}), null);
  assert.equal(
    militaryEsConfigFromEnv({
      GEV_HISTORY_ES_URL: 'https://es.example',
      GEV_HISTORY_ES_API_KEY: 'k',
    }),
    null,
    'no flag, no reader',
  );
  assert.equal(militaryEsFallbackFromEnv({ [MILITARY_ES_FLAG]: '1' }), null);
  assert.equal(militaryEsFallbackFromEnv({ [MILITARY_ES_FLAG]: '0' }), null);
});

test('newest position per aircraft, readsb envelope, true time', async () => {
  const newest = T0 - 3 * 86_400_000;
  const { fb } = reader([
    doc('aaa111', newest - 60_000),
    doc('aaa111', newest - 5_000, { location: { lat: 32, lon: -98 } }),
    doc('bbb222', newest),
    doc('ccc333', newest - 2 * 3_600_000), // outside the 10 min window
  ]);
  const answer = await fb.read();
  assert.equal(answer.lastOkAt, newest);
  const body = JSON.parse(answer.body);
  assert.equal(body.now, newest);
  assert.equal(body.total, 2);
  assert.deepEqual(body.ac.map((r) => r.hex).sort(), ['aaa111', 'bbb222']);
  const a = body.ac.find((r) => r.hex === 'aaa111');
  assert.equal(a.lat, 32, 'the newest position wins');
  assert.equal(a.flight, 'CSaaa111');
  assert.equal(a.dbFlags, 1);
  assert.equal(a.alt_baro, 10000);
  assert.equal(a.seen_pos, 5);
});

test('nothing recorded: null', async () => {
  const { fb } = reader([]);
  assert.equal(await fb.read(), null);
});

test('future-dated docs are ignored (bad clock)', async () => {
  const { fb } = reader([
    doc('aaa111', T0 + 3_600_000),
    doc('bbb222', T0 - 1000),
  ]);
  const answer = await fb.read();
  assert.equal(answer.lastOkAt, T0 - 1000);
});

test('row cap marks the answer truncated', async () => {
  const docs = Array.from({ length: MILITARY_ES_MAX_ROWS + 5 }, (_, i) =>
    doc(i.toString(16).padStart(6, '0'), T0 - 1000 - i),
  );
  const { fb } = reader(docs);
  const answer = await fb.read();
  assert.equal(JSON.parse(answer.body).ac.length, MILITARY_ES_MAX_ROWS);
  assert.equal(answer.truncated, true);
});

test('answers and failures are cached; one read per window', async () => {
  const { fb, es, clock } = reader([doc('aaa111', T0 - 1000)]);
  await Promise.all([fb.read(), fb.read(), fb.read()]);
  assert.equal(es.calls.search, 1, 'concurrent reads share one ES read');
  clock.now += 10_000;
  await fb.read();
  assert.equal(es.calls.search, 1, 'cached for 30 s');
  clock.now += 31_000;
  await fb.read();
  assert.equal(es.calls.search, 2);

  const bad = reader([], { fail: new HistoryUnavailableError('es_503') });
  await assert.rejects(() => bad.fb.read());
  await assert.rejects(() => bad.fb.read());
  assert.equal(bad.es.calls.search, 1, 'a failure is remembered 10 s');
  bad.clock.now += 11_000;
  await assert.rejects(() => bad.fb.read());
  assert.equal(bad.es.calls.search, 2);
});

test('a failure logs one fixed reason, never the error message', async () => {
  const lines = [];
  const SECRET = 'https://user:pass@es.internal/?api_key=SYNTHKEY123456';
  const err = new HistoryUnavailableError(SECRET);
  err.message = SECRET;
  const { fb } = reader([], { fail: err, log: (l) => lines.push(l) });
  await assert.rejects(() => fb.read());
  const text = lines.join('\n');
  assert.match(
    text,
    /military ES fallback unavailable \(military_es_unavailable\)/,
  );
  for (const part of ['SYNTHKEY', 'pass@', 'es.internal', 'api_key'])
    assert.equal(text.includes(part), false, part);
  const plain = reader([], {
    fail: new Error(SECRET),
    log: (l) => lines.push(l),
  });
  await assert.rejects(() => plain.fb.read());
  assert.equal(lines.join('\n').includes('SYNTHKEY'), false);
});

test('a thrown error never carries upstream text', async () => {
  const SECRET = 'https://user:pass@es.internal/?api_key=SYNTHKEY123456';
  const err = new HistoryUnavailableError('es_503');
  err.message = SECRET;
  const { fb } = reader([], { fail: err });
  await assert.rejects(
    () => fb.read(),
    (e) => {
      assert.equal(e.reason, 'es_503');
      assert.equal(e.message, 'history_unavailable');
      assert.equal(String(e.stack).includes('SYNTHKEY'), false);
      return true;
    },
  );
});

test('a read past its deadline fails closed', async () => {
  const slow = {
    search: () => new Promise(() => {}),
    searchAll: () => new Promise(() => {}),
  };
  const fb = createMilitaryEsFallback({ es: slow, readDeadlineMs: 20 });
  await assert.rejects(() => fb.read(), /history_unavailable/);
});

// ---- the bridge ----------------------------------------------------------

const COLLECTOR_BODY = JSON.stringify({
  ac: [{ hex: 'old001', lat: 1, lon: 2, seen_pos: 1 }],
  now: T0 - 3 * 86_400_000,
  total: 1,
});

function collectorAnswer({ lastOk, stale, reason = 'upstream_error' }) {
  return () =>
    new Response(COLLECTOR_BODY, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'X-Feed-Source': 'adsb.lol',
        'X-Feed-Cache': stale ? 'STALE' : 'HIT',
        'X-Feed-Age-Ms': String(T0 - lastOk),
        'X-Feed-Last-OK': String(lastOk),
        ...(stale ? { 'X-Feed-Reason': reason } : {}),
        'X-Collector-Role': 'active',
      },
    });
}

function bridge({ answer, esFallback, clock }) {
  return createCollectorBridge({
    name: 'military',
    urls: ['http://collector'],
    fetchImpl: async () => answer(),
    now: () => clock.now,
    log: () => {},
    esFallback,
  });
}

async function get(handler) {
  let done;
  const finished = new Promise((r) => (done = r));
  let nexted = false;
  const res = {
    status: 0,
    headers: {},
    body: null,
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
    },
    end(b) {
      this.body = b;
      done();
    },
  };
  handler({ url: '/', method: 'GET', headers: {} }, res, () => {
    nexted = true;
    done();
  });
  await finished;
  assert.equal(nexted, false, 'never falls through to the upstream plugin');
  return res;
}

const text = (b) => (typeof b === 'string' ? b : new TextDecoder().decode(b));

test('feeds.js: only military asks for the military reader', () => {
  assert.equal(BRIDGE_FEEDS.military.esFallback, 'military');
  assert.equal(BRIDGE_FEEDS.military.esOnStale, true);
});

test('collector STALE and ES newer: ES served, true age, grey chip', async () => {
  const recorded = T0 - 20 * 60_000;
  const { fb } = reader([doc('es0001', recorded)]);
  const clock = { now: T0 };
  const handler = bridge({
    answer: collectorAnswer({ lastOk: T0 - 3 * 86_400_000, stale: true }),
    esFallback: fb,
    clock,
  });
  const res = await get(handler);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(text(res.body)).ac[0].hex, 'es0001');
  assert.equal(res.headers['X-Feed-Cache'], 'STALE');
  assert.equal(res.headers['X-Feed-Bridge'], 'es-fallback');
  assert.equal(res.headers['X-Feed-Age-Ms'], String(T0 - recorded));
  assert.equal(res.headers['X-Feed-Stale-Since'], String(recorded));
  assert.equal(res.headers['X-Feed-Reason'], 'upstream_error');
  assert.equal('X-Flight-Coverage' in res.headers, false);
  assert.equal(feedDisplayState(res).state, 'grey');
});

test('a day-old recorded snapshot is served with its true age (client clears it)', async () => {
  const recorded = T0 - 26 * 3_600_000;
  const { fb } = reader([doc('es0001', recorded)]);
  const handler = bridge({
    answer: collectorAnswer({ lastOk: T0 - 3 * 86_400_000, stale: true }),
    esFallback: fb,
    clock: { now: T0 },
  });
  const res = await get(handler);
  assert.equal(res.headers['X-Feed-Age-Ms'], String(T0 - recorded));
  assert.equal(feedDisplayState(res).state, 'cleared');
});

test('collector STALE and ES not newer: the collector answer is kept', async () => {
  const { fb } = reader([doc('es0001', T0 - 5 * 86_400_000)]);
  const clock = { now: T0 };
  const handler = bridge({
    answer: collectorAnswer({ lastOk: T0 - 3 * 86_400_000, stale: true }),
    esFallback: fb,
    clock,
  });
  const res = await get(handler);
  assert.equal(JSON.parse(text(res.body)).ac[0].hex, 'old001');
  assert.equal(res.headers['X-Feed-Bridge'], 'collector');
  assert.equal(res.headers['X-Feed-Cache'], 'STALE');
});

test('collector STALE and ES empty or failing: the collector answer is kept', async () => {
  for (const opts of [{}, { fail: new HistoryUnavailableError('es_503') }]) {
    const { fb } = reader([], opts);
    const handler = bridge({
      answer: collectorAnswer({ lastOk: T0 - 3 * 86_400_000, stale: true }),
      esFallback: fb,
      clock: { now: T0 },
    });
    const res = await get(handler);
    assert.equal(JSON.parse(text(res.body)).ac[0].hex, 'old001');
  }
});

test('collector fresh: ES is never asked', async () => {
  const { fb, es } = reader([doc('es0001', T0 - 1000)]);
  const handler = bridge({
    answer: collectorAnswer({ lastOk: T0 - 20_000, stale: false }),
    esFallback: fb,
    clock: { now: T0 },
  });
  const res = await get(handler);
  assert.equal(JSON.parse(text(res.body)).ac[0].hex, 'old001');
  assert.equal(es.calls.search, 0);
});

test('no reader (flag off): a stale collector answer is relayed unchanged', async () => {
  const handler = bridge({
    answer: collectorAnswer({ lastOk: T0 - 3 * 86_400_000, stale: true }),
    esFallback: undefined,
    clock: { now: T0 },
  });
  const res = await get(handler);
  assert.equal(JSON.parse(text(res.body)).ac[0].hex, 'old001');
  assert.equal(res.headers['X-Feed-Bridge'], 'collector');
});

test('collector down: ES served when the cached copy is gone', async () => {
  const recorded = T0 - 600_000;
  const { fb } = reader([doc('es0001', recorded)]);
  const handler = bridge({
    answer: () => {
      throw new Error('down');
    },
    esFallback: fb,
    clock: { now: T0 },
  });
  const res = await get(handler);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(text(res.body)).ac[0].hex, 'es0001');
  assert.equal(res.headers['X-Feed-Bridge'], 'es-fallback');
  assert.notEqual(res.headers['X-Feed-Reason'], 'es_fallback');
  assert.match(res.headers['X-Feed-Reason'], /^[a-z_=0-9:]+$/);
});

test('collector down and ES empty: the no-snapshot 503, never the upstream', async () => {
  const { fb } = reader([]);
  const handler = bridge({
    answer: () => {
      throw new Error('down');
    },
    esFallback: fb,
    clock: { now: T0 },
  });
  const res = await get(handler);
  assert.equal(res.status, 503);
});

test('collector down, cached copy NEWER than ES: the cached copy is served', async () => {
  const clock = { now: T0 };
  let up = true;
  const { fb } = reader([doc('es0001', T0 - 5 * 86_400_000)]);
  const handler = bridge({
    answer: () => {
      if (!up) throw new Error('down');
      return collectorAnswer({ lastOk: T0 - 2 * 86_400_000, stale: true })();
    },
    esFallback: fb,
    clock,
  });
  await get(handler); // primes the bridge's last-good copy (2 days old)
  up = false;
  clock.now += 60_000;
  const res = await get(handler);
  assert.equal(JSON.parse(text(res.body)).ac[0].hex, 'old001');
  assert.equal(res.headers['X-Feed-Bridge'], 'cache');
});

test('a stale collector answer is remembered even when ES wins: a later outage with ES failing serves it', async () => {
  const clock = { now: T0 };
  let up = true;
  const {
    fb,
    es,
    clock: readerClock,
  } = reader([doc('es0001', T0 - 20 * 60_000)]);
  const handler = bridge({
    answer: () => {
      if (!up) throw new Error('down');
      return collectorAnswer({ lastOk: T0 - 3 * 86_400_000, stale: true })();
    },
    esFallback: fb,
    clock,
  });
  const first = await get(handler);
  assert.equal(first.headers['X-Feed-Bridge'], 'es-fallback');
  up = false;
  const realSearch = es.search;
  es.search = async () => {
    throw new HistoryUnavailableError('es_503');
  };
  clock.now += 3_600_000;
  readerClock.now += 3_600_000; // the reader's own cache has expired
  const second = await get(handler);
  assert.equal(second.status, 200);
  assert.equal(second.headers['X-Feed-Bridge'], 'cache');
  assert.equal(JSON.parse(text(second.body)).ac[0].hex, 'old001');
  es.search = realSearch;
});

test('x-feed-reason of an ES answer stays in the vocabulary', async () => {
  const { fb } = reader([doc('es0001', T0 - 20 * 60_000)]);
  const handler = bridge({
    answer: () =>
      new Response(COLLECTOR_BODY, {
        status: 200,
        headers: {
          'X-Feed-Cache': 'STALE',
          'X-Feed-Last-OK': String(T0 - 3 * 86_400_000),
          'X-Feed-Age-Ms': String(3 * 86_400_000),
        },
      }),
    esFallback: fb,
    clock: { now: T0 },
  });
  const res = await get(handler);
  assert.equal(res.headers['X-Feed-Reason'], 'upstream_error');
});

// ---- the real reader from the environment, through the real client --------

function esFetch(docs, seen) {
  return async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    seen.push({
      path,
      method: init.method,
      auth: init.headers.Authorization,
      body,
    });
    const json = (o) =>
      new Response(JSON.stringify(o), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (path === '/_security/_authenticate')
      return json({
        authentication_type: 'api_key',
        api_key: { name: 'gev-history-reader' },
      });
    if (path === '/gev-history-military/_pit') return json({ id: 'pit1' });
    if (path === '/gev-history-military/_search')
      return json({
        hits: {
          hits: docs
            .slice(0, body.size)
            .map((d) => ({ _source: { '@timestamp': d['@timestamp'] } })),
        },
      });
    if (path === '/_search')
      return json({
        pit_id: 'pit1',
        hits: {
          total: { value: docs.length },
          hits: docs.map((d, i) => ({ _source: d, sort: [i] })),
        },
      });
    if (path === '/_pit') return json({ succeeded: true });
    throw new Error(`unexpected ES call ${path}`);
  };
}

const ES_ENV = {
  [MILITARY_ES_FLAG]: '1',
  GEV_HISTORY_ES_URL: 'https://es.example',
  GEV_HISTORY_ES_API_KEY: 'reader-key-synthetic',
};

test('fromEnv: flag + reader key -> the allowlisted index, the reader key, nothing else', async () => {
  const seen = [];
  const fb = militaryEsFallbackFromEnv(ES_ENV, {
    now: () => T0,
    fetchImpl: esFetch([doc('es0001', T0 - 60_000)], seen),
    log: () => {},
  });
  const answer = await fb.read();
  assert.equal(JSON.parse(answer.body).ac[0].hex, 'es0001');
  assert.ok(seen.length >= 4);
  for (const call of seen)
    assert.equal(call.auth, 'ApiKey reader-key-synthetic');
  const indexed = seen
    .filter((c) => c.path.startsWith('/gev-history-'))
    .map((c) => c.path.split('/')[1]);
  assert.deepEqual([...new Set(indexed)], ['gev-history-military']);
});

test('fromEnv: a key that is not the reader key is refused (no search is made)', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    seen.push(path);
    return new Response(
      JSON.stringify({
        authentication_type: 'api_key',
        api_key: { name: 'some-writer-key' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const fb = militaryEsFallbackFromEnv(ES_ENV, {
    now: () => T0,
    fetchImpl,
    log: () => {},
  });
  await assert.rejects(() => fb.read());
  assert.deepEqual(seen, ['/_security/_authenticate']);
});

// ---- plugin wiring ---------------------------------------------------------

function installPlugin(env, collectorFetch) {
  const routes = new Map();
  collectorBridgePlugin({
    env,
    fetchImpl: collectorFetch,
    now: () => T0,
    log: () => {},
  }).configureServer({
    middlewares: { use: (route, handler) => routes.set(route, handler) },
  });
  return routes;
}

test('plugin: military gets the military reader only with the flag; flag off relays the stale collector copy', async (t) => {
  const seen = [];
  t.mock.method(
    globalThis,
    'fetch',
    esFetch([doc('es0001', T0 - 60_000)], seen),
  );
  const collectorFetch = async () =>
    collectorAnswer({ lastOk: T0 - 3 * 86_400_000, stale: true })();
  const base = {
    GEV_BRIDGE_MILITARY: '1',
    GEV_COLLECTOR_URLS: 'http://collector',
  };

  const on = installPlugin({ ...base, ...ES_ENV }, collectorFetch);
  const served = await get(on.get('/api/military'));
  assert.equal(JSON.parse(text(served.body)).ac[0].hex, 'es0001');
  assert.equal(served.headers['X-Feed-Bridge'], 'es-fallback');
  assert.ok(seen.length > 0);

  seen.length = 0;
  const off = installPlugin(
    {
      ...base,
      GEV_HISTORY_ES_URL: ES_ENV.GEV_HISTORY_ES_URL,
      GEV_HISTORY_ES_API_KEY: ES_ENV.GEV_HISTORY_ES_API_KEY,
    },
    collectorFetch,
  );
  const relayed = await get(off.get('/api/military'));
  assert.equal(JSON.parse(text(relayed.body)).ac[0].hex, 'old001');
  assert.equal(seen.length, 0, 'flag off: ES is never asked');

  // the flights flag alone must not give military a reader
  const flightsOnly = installPlugin(
    {
      ...base,
      GEV_BRIDGE_FLIGHTS_ES_FALLBACK: '1',
      GEV_HISTORY_ES_URL: ES_ENV.GEV_HISTORY_ES_URL,
      GEV_HISTORY_ES_API_KEY: ES_ENV.GEV_HISTORY_ES_API_KEY,
    },
    collectorFetch,
  );
  const stillRelayed = await get(flightsOnly.get('/api/military'));
  assert.equal(JSON.parse(text(stillRelayed.body)).ac[0].hex, 'old001');
  assert.equal(seen.length, 0);
});
