// Byrd-IT boat history: the HTTP API (/api/byrdit/boats, card t_18bdc983).
//
// These tests drive the middleware the way Vite does — a fake req, a fake res —
// and pin the rules the design contract states for the server and nothing else:
// the identity rule, the CSRF rule, the list routes' status codes, the body
// limit, the validated history body, the directory status and search shape, the
// 503 on an ES failure, and the rule that no error ever echoes what ES said.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBoatsHandler } from './handler.js';
import { createStore } from './store.js';

const TRUSTED = '10.10.99.102';
const LAN = '192.168.7.44';
const RESPONSE_TIMEOUT_MS = 5000;
const DIR = 'gev-history-vessel-directory';

/** The pure modules the handler injects, stubbed: this is the server's test. */
const MODULES = {
  computeSpots: () => ({ spots: [], boats: {} }),
  thinTrack: () => [],
  normalizeDoc: (hit) => hit?._source ?? {},
};

function tmpRoot() {
  return path.join(mkdtempSync(path.join(os.tmpdir(), 'boats-')), 'data');
}

/**
 * A fake read-only history client that records every call. `handlers` may
 * override the answer of `search` (index + body) and `searchAll`.
 */
function fakeEs(handlers = {}) {
  const calls = [];
  return {
    calls,
    async search(index, body) {
      calls.push({ kind: 'search', index, body });
      if (handlers.search) return handlers.search(index, body);
      return {
        _shards: { total: 1, successful: 1 },
        hits: { total: { value: 0 }, hits: [] },
      };
    },
    async searchAll(index, body) {
      calls.push({ kind: 'searchAll', index, body });
      if (handlers.searchAll) return handlers.searchAll(index, body);
      return { hits: [], truncated: false };
    },
  };
}

/** The middleware, with a private store root and a fixed env. */
function makeHandler({
  root = tmpRoot(),
  env = {},
  es,
  normalizeDoc,
  history,
  now,
} = {}) {
  return createBoatsHandler({
    store: createStore({ root }),
    env: { GEV_TRUSTED_PROXIES: TRUSTED, GEV_BOATS_DIR: root, ...env },
    es,
    history,
    now,
    normalizeDoc: normalizeDoc ?? MODULES.normalizeDoc,
    loadModules: async () => MODULES,
  });
}

function fakeRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    end(text) {
      this.body = String(text ?? '');
      this.settle();
    },
  };
  res.settled = new Promise((resolve) => {
    res.settle = resolve;
  });
  return res;
}

/**
 * One request through the middleware. A body is emitted as data + end, the
 * answer is captured from the fake res.
 */
async function request(handler, options = {}) {
  const {
    method = 'GET',
    url = '/api/byrdit/boats/me',
    headers = {},
    peer = TRUSTED,
    body,
    text,
  } = options;
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: 'gev.example', 'x-requested-with': 'gev', ...headers };
  req.socket = { remoteAddress: peer };
  req.destroy = () => {};
  const res = fakeRes();
  let next = false;
  handler(req, res, () => {
    next = true;
    res.settle();
  });
  const payload =
    text !== undefined
      ? [Buffer.from(text)]
      : body === undefined
        ? null
        : [Buffer.from(JSON.stringify(body))];
  if (payload) {
    setImmediate(() => {
      for (const chunk of payload) req.emit('data', chunk);
      req.emit('end');
    });
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer for ${method} ${url}`)),
      RESPONSE_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([res.settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try {
    json = res.body ? JSON.parse(res.body) : null;
  } catch {
    json = null;
  }
  return {
    status: res.statusCode,
    body: res.body,
    json,
    headers: res.headers,
    next,
  };
}

const asUser = (user) => ({ 'x-gev-user': user });

const VALID_HISTORY = {
  mmsi: ['369112000'],
  from: '2026-01-01',
  to: '2026-01-31',
  band: { mode: 'stopped', stopMaxKn: 0.5 },
  minMinutes: 10,
  clusterNm: 0.2,
  homeNm: 2,
  area: { kind: 'gulf' },
};

function hit(mmsi, iso, lat, lon, sog) {
  return {
    _source: { '@timestamp': iso, mmsi, location: { lat, lon }, sog_kn: sog },
  };
}

test('identity: the proxy header counts only from a trusted peer', async () => {
  const named = await request(makeHandler(), { headers: asUser('Brandon') });
  assert.deepEqual([named.json.user, named.json.admin], ['brandon', false]);
  const admin = await request(makeHandler(), { headers: asUser('byrdit') });
  assert.deepEqual([admin.json.user, admin.json.admin], ['byrdit', true]);
  const lan = await request(makeHandler(), {
    headers: asUser('byrdit'),
    peer: LAN,
  });
  assert.deepEqual(
    [lan.json.user, lan.json.admin],
    ['local', false],
    'an untrusted peer never names itself',
  );
  const malformed = await request(makeHandler(), {
    headers: asUser('byrdit/../x'),
  });
  assert.equal(malformed.json.user, 'local');
  const anonymous = await request(makeHandler());
  assert.equal(anonymous.json.user, 'local');
  const overridden = await request(
    makeHandler({ env: { GEV_ADMIN_USER: 'ship' } }),
    {
      headers: asUser('ship'),
    },
  );
  assert.equal(overridden.json.admin, true, 'GEV_ADMIN_USER names the admin');
  const notAdmin = await request(
    makeHandler({ env: { GEV_ADMIN_USER: 'ship' } }),
    { headers: asUser('byrdit') },
  );
  assert.equal(notAdmin.json.admin, false);
});

test('csrf: every write needs X-Requested-With: gev and a same origin', async () => {
  const handler = makeHandler();
  const url = '/api/byrdit/boats/list';
  const body = { mmsi: '111111111' };
  const missing = await request(handler, {
    method: 'POST',
    url,
    headers: { 'x-requested-with': 'xml' },
    body,
  });
  assert.equal(missing.status, 403);
  assert.equal(missing.json.error, 'csrf');

  const noHeader = await request(handler, {
    method: 'POST',
    url,
    headers: { 'x-requested-with': null },
    body,
  });
  assert.equal(noHeader.status, 403);
  assert.equal(noHeader.json.error, 'csrf');

  const foreign = await request(handler, {
    method: 'POST',
    url,
    headers: { origin: 'https://evil.example' },
    body,
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.json.error, 'csrf');

  const sameOrigin = await request(handler, {
    method: 'POST',
    url,
    headers: { origin: 'http://gev.example' },
    body,
  });
  assert.equal(sameOrigin.status, 201);

  const deleteForeign = await request(handler, {
    method: 'DELETE',
    url: '/api/byrdit/boats/list/111111111',
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(deleteForeign.status, 403);
});

test('the list starts with the three seed boats, added by seed', async () => {
  const answer = await request(makeHandler(), {
    url: '/api/byrdit/boats/list',
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.json.boats.map((boat) => boat.mmsi),
    ['369112000', '367162710', '303421000'],
  );
  assert.deepEqual(
    answer.json.boats.map((boat) => boat.addedBy),
    ['seed', 'seed', 'seed'],
  );
  assert.deepEqual(answer.json.selected, []);
  assert.equal(answer.json.boats[0].canRemove, false);
});

test('add, duplicate and remove: the adder or the admin', async () => {
  const handler = makeHandler();
  const url = '/api/byrdit/boats/list';
  const add = await request(handler, {
    method: 'POST',
    url,
    headers: asUser('alice'),
    body: { mmsi: '111111111', name: 'Alice Boat' },
  });
  assert.equal(add.status, 201);
  assert.equal(add.json.boat.addedBy, 'alice');
  assert.equal(add.json.boat.canRemove, true);

  const dup = await request(handler, {
    method: 'POST',
    url,
    headers: asUser('bob'),
    body: { mmsi: '111111111' },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.existed, true);

  const byOther = await request(handler, {
    method: 'DELETE',
    url: `${url}/111111111`,
    headers: asUser('bob'),
  });
  assert.equal(byOther.status, 403);
  assert.equal(byOther.json.error, 'forbidden');

  const seedByUser = await request(handler, {
    method: 'DELETE',
    url: `${url}/303421000`,
    headers: asUser('alice'),
  });
  assert.equal(seedByUser.status, 403);

  const byAdder = await request(handler, {
    method: 'DELETE',
    url: `${url}/111111111`,
    headers: asUser('alice'),
  });
  assert.equal(byAdder.status, 200);
  assert.equal(byAdder.json.removed, true);

  const after = await request(handler, {
    url,
    headers: asUser('alice'),
  });
  assert.ok(!after.json.boats.some((boat) => boat.mmsi === '111111111'));

  const seedByAdmin = await request(handler, {
    method: 'DELETE',
    url: `${url}/303421000`,
    headers: asUser('byrdit'),
  });
  assert.equal(seedByAdmin.status, 200);

  const gone = await request(handler, {
    url,
    headers: asUser('byrdit'),
  });
  assert.ok(!gone.json.boats.some((boat) => boat.mmsi === '303421000'));
});

test('a bulk of 51 boats is refused with 400', async () => {
  const handler = makeHandler();
  const boats = Array.from({ length: 51 }, (_, i) => ({
    mmsi: String(800000000 + i),
  }));
  const answer = await request(handler, {
    method: 'POST',
    url: '/api/byrdit/boats/list/bulk',
    body: { boats },
  });
  assert.equal(answer.status, 400);
  assert.equal(answer.json.error, 'bad-request');
  assert.ok(
    !answer.body.includes('800000000'),
    'the body never echoes the list',
  );

  const ok = await request(handler, {
    method: 'POST',
    url: '/api/byrdit/boats/list/bulk',
    body: { boats: boats.slice(0, 2) },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.added.length, 2);
});

test('a body over the limit is refused with 413', async () => {
  const answer = await request(makeHandler(), {
    method: 'POST',
    url: '/api/byrdit/boats/list',
    text: JSON.stringify({ mmsi: '111111111', name: 'x'.repeat(70_000) }),
  });
  assert.equal(answer.status, 413);
  assert.equal(answer.json.error, 'too-large');
  assert.ok(!answer.body.includes('xxxx'));
});

test('the history body is validated and never echoed', async () => {
  const handler = makeHandler({ es: fakeEs() });
  const cases = [
    {
      label: '11 mmsi',
      body: {
        ...VALID_HISTORY,
        mmsi: Array.from({ length: 11 }, (_, i) => String(900000000 + i)),
      },
      echo: '900000005',
    },
    {
      label: 'a span over 366 days',
      body: { ...VALID_HISTORY, from: '2025-01-01', to: '2026-01-02' },
      echo: '2025-01-01',
    },
    {
      label: 'to before from',
      body: { ...VALID_HISTORY, from: '2026-02-01', to: '2026-01-01' },
      echo: '2026-02-01',
    },
    {
      label: 'an unknown band mode',
      body: { ...VALID_HISTORY, band: { mode: 'evilband' } },
      echo: 'evilband',
    },
    {
      label: 'an inverted bbox',
      body: {
        ...VALID_HISTORY,
        area: { kind: 'view', bbox: [-80, 31, -98, 17.5] },
      },
      echo: '-98',
    },
  ];
  for (const item of cases) {
    const answer = await request(handler, {
      method: 'POST',
      url: '/api/byrdit/boats/history',
      body: item.body,
    });
    assert.equal(answer.status, 400, item.label);
    assert.equal(answer.json.error, 'bad-request', item.label);
    assert.ok(
      !answer.body.includes(item.echo),
      `${item.label} echoed its value`,
    );
  }

  const zero = await request(handler, {
    method: 'POST',
    url: '/api/byrdit/boats/history',
    body: { ...VALID_HISTORY, minMinutes: 0 },
  });
  assert.equal(zero.status, 400);
  assert.equal(
    zero.json.message,
    'minMinutes must be a whole number from 1 to 720',
  );
});

test('a history run answers the contract shape and queries each stream alone', async () => {
  const es = fakeEs({
    searchAll: (index) =>
      index === 'gev-history-vessels-noaa'
        ? {
            hits: [
              hit('369112000', '2026-01-02T10:00:00.000Z', 28.9, -95.1, 0.2),
            ],
            truncated: false,
          }
        : { hits: [], truncated: false },
    search: (index) =>
      index === 'gev-history-vessels-noaa'
        ? {
            aggregations: {
              boats: {
                buckets: [
                  { key: '369112000', doc_count: 5, inArea: { doc_count: 3 } },
                ],
              },
            },
          }
        : { aggregations: { boats: { buckets: [] } } },
  });
  const answer = await request(makeHandler({ es }), {
    method: 'POST',
    url: '/api/byrdit/boats/history',
    body: VALID_HISTORY,
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json.boats, [
    {
      mmsi: '369112000',
      reports: { noaa: 5, live: 0, inArea: 3 },
      visits: 0,
      excludedHome: 0,
      outsideArea: 0,
      home: null,
    },
  ]);
  assert.deepEqual(answer.json.spots, []);
  assert.equal(answer.json.track, null);
  assert.equal(answer.json.truncated, false);
  assert.equal(answer.json.rules.band.mode, 'stopped');
  assert.match(answer.json.rules.score, /visits/);
  assert.ok(answer.json.timings.rows >= 1);

  for (const call of es.calls) {
    assert.ok(
      ['gev-history-vessels', 'gev-history-vessels-noaa'].includes(call.index),
      `one index per query: ${call.index}`,
    );
  }
});

test('directory status: ready, loading, unreadable and off', async () => {
  const ready = await request(makeHandler({ es: fakeEs() }));
  assert.equal(ready.json.directory, 'ready');

  const loading = await request(
    makeHandler({ es: fakeEs({ search: () => ({ _shards: { total: 0 } }) }) }),
  );
  assert.equal(loading.json.directory, 'loading');

  const unreadable = await request(
    makeHandler({
      es: fakeEs({
        search: () => {
          const error = new Error('refused');
          error.reason = 'es_403';
          throw error;
        },
      }),
    }),
  );
  assert.equal(unreadable.json.directory, 'unreadable');

  const off = await request(makeHandler());
  assert.equal(off.json.directory, 'off');
});

test('directory search builds the validated, clamped query', async () => {
  const es = fakeEs();
  const url =
    '/api/byrdit/boats/directory/search?q=annie&type=Tug&flag=US&lenMin=30' +
    '&lenMax=55&seenSince=2026-01-02&area=view&bbox=-97,25,-93,30' +
    '&sort=length&dir=desc&limit=500';
  const answer = await request(makeHandler({ es }), { url });
  assert.equal(answer.status, 200);
  assert.equal(answer.json.status, 'ready');

  const call = es.calls.find((entry) => entry.index === DIR);
  const body = call.body;
  assert.equal(body.size, 100, 'the limit is clamped to 100');
  assert.deepEqual(body.sort, [
    { length_ft: { order: 'desc', missing: '_last' } },
  ]);
  const filters = body.query.bool.filter;
  assert.deepEqual(filters[0].bool.should[0], {
    prefix: { name: { value: 'annie', case_insensitive: true } },
  });
  assert.deepEqual(filters[0].bool.should[1], {
    prefix: { 'names.name': { value: 'annie', case_insensitive: true } },
  });
  assert.ok(filters.some((filter) => filter?.term?.type_name === 'Tug'));
  assert.ok(filters.some((filter) => filter?.term?.flag === 'US'));
  assert.ok(
    filters.some(
      (filter) =>
        filter?.range?.length_ft?.gte === 30 &&
        filter?.range?.length_ft?.lte === 55,
    ),
  );
  assert.ok(
    filters.some(
      (filter) => filter?.range?.last_seen?.gte === '2026-01-02T00:00:00.000Z',
    ),
  );
  assert.ok(filters.some((filter) => filter?.geo_bounding_box?.last_position));
});

test('reports=1 keeps only boats with a count above zero', async () => {
  const es = fakeEs({
    search: (index) => {
      if (index === DIR) {
        return {
          _shards: { total: 2 },
          hits: {
            total: { value: 2 },
            hits: [
              { _source: { mmsi: '369112000', name: 'Annie Girl' } },
              { _source: { mmsi: '367162710', name: 'Lady D' } },
            ],
          },
        };
      }
      if (index === 'gev-history-vessels-noaa') {
        return {
          aggregations: {
            boats: { buckets: [{ key: '369112000', doc_count: 7 }] },
          },
        };
      }
      return {
        aggregations: {
          boats: {
            buckets: [
              { key: '369112000', doc_count: 2 },
              { key: '367162710', doc_count: 0 },
            ],
          },
        },
      };
    },
  });
  const answer = await request(makeHandler({ es }), {
    url: '/api/byrdit/boats/directory/search?area=gulf&reports=1',
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(
    answer.json.boats.map((boat) => boat.mmsi),
    ['369112000'],
  );
  assert.equal(answer.json.boats[0].name, 'Annie Girl');
  assert.equal(answer.json.boats[0].reportCount, 9);

  const counts = es.calls.filter(
    (call) => call.kind === 'search' && call.index !== DIR,
  );
  assert.deepEqual(counts.map((call) => call.index).sort(), [
    'gev-history-vessels',
    'gev-history-vessels-noaa',
  ]);
  for (const call of counts) {
    assert.ok(!call.index.includes(','), 'one index per count query');
    const filters = call.body.query.bool.filter;
    assert.ok(filters.some((filter) => Array.isArray(filter?.terms?.mmsi)));
    assert.ok(filters.some((filter) => filter?.range?.['@timestamp']));
  }
});

test('history answers 503 history_unavailable when ES fails', async () => {
  const notConfigured = await request(makeHandler(), {
    method: 'POST',
    url: '/api/byrdit/boats/history',
    body: VALID_HISTORY,
  });
  assert.equal(notConfigured.status, 503);
  assert.equal(notConfigured.json.error, 'history_unavailable');

  const failing = await request(
    makeHandler({
      es: fakeEs({
        searchAll: () => {
          const error = new Error('timed out');
          error.reason = 'es_timeout';
          throw error;
        },
      }),
    }),
    { method: 'POST', url: '/api/byrdit/boats/history', body: VALID_HISTORY },
  );
  assert.equal(failing.status, 503);
  assert.equal(failing.json.error, 'history_unavailable');
});

test('an ES error never leaks its message, URL or key into an answer or a log', async () => {
  const secrets = ['SECRETXYZ', 'SYNTH-abc123', 'user:pw'];
  const thrower = () => {
    const error = new Error(
      'boom Bearer SYNTH-abc123SECRETXYZ https://user:pw@es.example',
    );
    error.reason = 'Bearer SYNTH-abc123SECRETXYZ';
    throw error;
  };
  const logged = [];
  const realError = console.error;
  console.error = (...args) => {
    logged.push(args.map((value) => String(value)).join(' '));
  };
  try {
    const answers = [
      await request(makeHandler({ es: fakeEs({ searchAll: thrower }) }), {
        method: 'POST',
        url: '/api/byrdit/boats/history',
        body: VALID_HISTORY,
      }),
      await request(makeHandler({ es: fakeEs({ search: thrower }) }), {
        url: '/api/byrdit/boats/directory/search?q=annie',
      }),
      await request(makeHandler({ es: fakeEs({ search: thrower }) }), {
        url: '/api/byrdit/boats/directory/facets',
      }),
    ];
    for (const answer of answers) {
      assert.equal(answer.status, 503);
      assert.equal(answer.json.error, 'history_unavailable');
      for (const secret of secrets) {
        assert.ok(!answer.body.includes(secret), `a response held ${secret}`);
      }
    }
    assert.ok(logged.length >= 3, 'every failure is logged once');
    for (const line of logged) {
      for (const secret of secrets) {
        assert.ok(!line.includes(secret), `a log line held ${secret}`);
      }
    }
  } finally {
    console.error = realError;
  }
});

test('reports=1 searches are rate limited per user; plain searches are not', async () => {
  let clock = 1_000_000;
  const es = fakeEs({
    search: (index) =>
      index === DIR
        ? {
            _shards: { total: 1 },
            hits: {
              total: { value: 1 },
              hits: [{ _source: { mmsi: '369112000', name: 'Annie Girl' } }],
            },
          }
        : { aggregations: { boats: { buckets: [] } } },
  });
  const root = tmpRoot();
  const handler = createBoatsHandler({
    store: createStore({ root }),
    env: { GEV_TRUSTED_PROXIES: TRUSTED, GEV_BOATS_DIR: root },
    es,
    normalizeDoc: MODULES.normalizeDoc,
    loadModules: async () => MODULES,
    now: () => clock,
  });
  const ask = (url) => request(handler, { url });
  for (let i = 0; i < 20; i += 1) {
    const ok = await ask(
      '/api/byrdit/boats/directory/search?area=gulf&reports=1',
    );
    assert.equal(ok.status, 200);
  }
  const refused = await ask(
    '/api/byrdit/boats/directory/search?area=gulf&reports=1',
  );
  assert.equal(refused.status, 429);
  assert.equal(refused.json.error, 'rate');
  const plain = await ask('/api/byrdit/boats/directory/search?q=annie');
  assert.equal(plain.status, 200);
  clock += 60_001;
  const again = await ask(
    '/api/byrdit/boats/directory/search?area=gulf&reports=1',
  );
  assert.equal(again.status, 200);
});

test('reports=1 with no directory hits makes no position-stream query', async () => {
  const es = fakeEs({
    search: (index) =>
      index === DIR
        ? { _shards: { total: 1 }, hits: { total: { value: 0 }, hits: [] } }
        : { aggregations: { boats: { buckets: [] } } },
  });
  const answer = await request(makeHandler({ es }), {
    url: '/api/byrdit/boats/directory/search?area=gulf&reports=1&q=zzzz',
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json.boats, []);
  assert.equal(
    es.calls.filter((call) => call.kind === 'search' && call.index !== DIR)
      .length,
    0,
  );
});

test('a directory hit with a missing or broken mmsi is never answered', async () => {
  const es = fakeEs({
    search: (index) =>
      index === DIR
        ? {
            _shards: { total: 1 },
            hits: {
              total: { value: 3 },
              hits: [
                { _source: { mmsi: '369112000', name: 'Annie Girl' } },
                { _source: { name: 'No MMSI At All' } },
                { _source: { mmsi: '369-112-000', name: 'Hyphens' } },
              ],
            },
          }
        : {
            aggregations: {
              boats: { buckets: [{ key: '369112000', doc_count: 3 }] },
            },
          },
  });
  const handler = makeHandler({ es });
  const plain = await request(handler, {
    url: '/api/byrdit/boats/directory/search?q=a',
  });
  assert.equal(plain.status, 200);
  assert.deepEqual(
    plain.json.boats.map((boat) => boat.mmsi),
    ['369112000'],
    'only a nine-digit mmsi is an answer',
  );
  assert.equal(plain.json.total, 3, 'the index total is still the index total');

  es.calls.length = 0;
  const counted = await request(handler, {
    url: '/api/byrdit/boats/directory/search?area=gulf&reports=1',
  });
  assert.equal(counted.status, 200);
  assert.deepEqual(
    counted.json.boats.map((boat) => [boat.mmsi, boat.reportCount]),
    [['369112000', 6]],
    'the two streams are counted separately and added up',
  );
  assert.equal(
    counted.json.total,
    1,
    'after the reports check the total is what is left, not the index total',
  );
  const countCalls = es.calls.filter((call) => call.index !== DIR);
  assert.equal(countCalls.length, 2, 'one count query per stream');
  for (const call of countCalls) {
    const terms = call.body.query.bool.filter.find((filter) =>
      Array.isArray(filter?.terms?.mmsi),
    );
    assert.deepEqual(
      terms.terms.mmsi,
      ['369112000'],
      'only the usable mmsi reaches the position streams',
    );
  }
});

test('a reports=1 stamp with nothing left in the window is dropped', async () => {
  let clock = 1_000_000;
  const es = fakeEs({
    search: (index) =>
      index === DIR
        ? { _shards: { total: 1 }, hits: { total: { value: 0 }, hits: [] } }
        : { aggregations: { boats: { buckets: [] } } },
  });
  const handler = makeHandler({ es, now: () => clock });
  const url = '/api/byrdit/boats/directory/search?area=gulf&reports=1';
  const ask = (user) =>
    request(handler, { url, headers: { 'x-gev-user': user } });
  assert.equal((await ask('alice')).status, 200);
  assert.equal((await ask('bob')).status, 200);
  assert.equal(handler.reportStampSize(), 2);
  clock += 61_000;
  assert.equal((await ask('alice')).status, 200);
  assert.equal(
    handler.reportStampSize(),
    1,
    'a window with nothing inside it is not kept for ever',
  );
});

test('the boat reads use the reader config with a deadline of at least 30 s', async () => {
  const { boatsEsConfig, BOATS_ES_TIMEOUT_MS } = await import('./handler.js');
  assert.equal(BOATS_ES_TIMEOUT_MS, 30_000);
  const base = {
    url: 'https://es.example',
    apiKey: 'k',
    readerKeyName: 'r',
    timeoutMs: 10_000,
  };
  const out = boatsEsConfig(base);
  assert.equal(out.timeoutMs, 30_000);
  assert.equal(out.url, base.url);
  assert.equal(out.apiKey, base.apiKey);
  assert.equal(out.readerKeyName, base.readerKeyName);
  assert.equal(boatsEsConfig({ ...base, timeoutMs: 45_000 }).timeoutMs, 45_000);
  assert.equal(base.timeoutMs, 10_000, 'the shared config is not changed');
});
