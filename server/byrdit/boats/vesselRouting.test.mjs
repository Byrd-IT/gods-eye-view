// Three-stream vessel routing (t_b70503ac) — the boat-tool readers.
//
// POST /api/byrdit/boats/history and GET /api/byrdit/boats/directory/search
// (?reports=1) read each position index ALONE (the comma pair 504s at the
// proxy). With a verified NOAA range they must read the weekly stream
// outside [start, cutoff), the quarterly stream inside it, and the live
// stream always — while the answer keeps its `reports: {noaa, live}` shape
// (noaa is the sum of the weekly and quarterly counts).

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHistoryJob } from './historyJob.js';
import { createBoatsHandler } from './handler.js';
import { createStore } from './store.js';
import { vesselRoutingFromEnv, VESSEL_ROUTING_ENV } from '../../../src/byrdit/history/vesselRouting.js';

const TRUSTED = '10.10.99.102';
const NOW = Date.UTC(2026, 11, 4, 6, 0, 0);
const CUT = '2020-04-05T16:13:46.000Z';
const ENV = { [VESSEL_ROUTING_ENV]: CUT };
const ACTIVE = vesselRoutingFromEnv(ENV, { now: NOW });

const MODULES = {
  computeSpots: () => ({ spots: [], boats: {} }),
  thinTrack: () => [],
};

const BODY = {
  mmsi: ['369112000'],
  from: '2020-01-01',
  to: '2020-12-31',
  band: { mode: 'stopped', stopMaxKn: 0.5 },
  minMinutes: 10,
  clusterNm: 0.2,
  homeNm: 2,
  area: { kind: 'gulf' },
};

const WEEKLY = 'gev-history-vessels-noaa';
const QUARTERLY = 'gev-quarterly-vessels-noaa';
const LIVE = 'gev-history-vessels';

function hit(mmsi, at, sog) {
  return {
    _source: {
      '@timestamp': at,
      mmsi,
      location: { lat: 29, lon: -94 },
      sog_kn: sog,
    },
  };
}

/** A recording read-only client (no ES semantics needed here). */
function fakeEs(handlers = {}) {
  const calls = [];
  return {
    calls,
    async search(index, body, options) {
      calls.push({ kind: 'search', index, body, options });
      return handlers.search
        ? handlers.search(index, body)
        : { aggregations: { boats: { buckets: [] } } };
    },
    async searchAll(index, body, options) {
      calls.push({ kind: 'searchAll', index, body, options });
      return handlers.searchAll
        ? handlers.searchAll(index, body)
        : { hits: [], truncated: false };
    },
  };
}

/** Filter clauses of a body's bool query, as JSON. */
const filtersOf = (call) => call.body.query.bool.filter;

test('history run: verified range reads weekly + quarterly + live, one index per query', async () => {
  const es = fakeEs({
    searchAll: (index) => ({
      hits: [hit('369112000', index === QUARTERLY ? '2020-03-01T00:00:00.000Z' : '2020-05-01T00:00:00.000Z', 0.2)],
      truncated: false,
    }),
    search: () => ({
      aggregations: {
        boats: {
          buckets: [{ key: '369112000', doc_count: 3, inArea: { doc_count: 1 } }],
        },
      },
    }),
  });
  const job = createHistoryJob({ es, ...MODULES, vesselRouting: ACTIVE });
  const answer = await job.run(BODY, { user: 'alice' });

  assert.deepEqual(
    es.calls.map((c) => [c.kind, c.index]),
    [
      ['searchAll', WEEKLY],
      ['search', WEEKLY],
      ['searchAll', QUARTERLY],
      ['search', QUARTERLY],
      ['searchAll', LIVE],
      ['search', LIVE],
    ],
    'weekly, quarterly, live — each on its own',
  );
  for (const call of es.calls) {
    assert.deepEqual(
      call.options,
      { requireAllIndices: true },
      `${call.kind} ${call.index} must fail closed`,
    );
  }
  assert.deepEqual(answer.boats[0].reports, {
    noaa: 6,
    live: 3,
    inArea: 3,
  });

  const [weeklyPos, weeklyCount, quartPos, quartCount, livePos, liveCount] =
    es.calls;
  for (const [call, count] of [
    [weeklyPos, 4],
    [weeklyCount, 3],
    [quartPos, 4],
    [quartCount, 3],
  ]) {
    assert.equal(
      filtersOf(call).length,
      count,
      `${call.index} carries a routing clause`,
    );
  }
  assert.equal(filtersOf(livePos).length, 3, 'live keeps mmsi + time + box');
  assert.equal(filtersOf(liveCount).length, 2, 'live count query is unchanged');
  // weekly: below the start OR at/after the cutoff, with no lower bound
  assert.deepEqual(filtersOf(weeklyPos)[3].bool.should, [
    { range: { '@timestamp': { lt: Date.parse('2020-01-05T16:13:46.000Z'), format: 'epoch_millis' } } },
    { range: { '@timestamp': { gte: Date.parse(CUT), format: 'epoch_millis' } } },
  ]);
  // quarterly: exactly the verified range
  assert.deepEqual(filtersOf(quartPos)[3], {
    range: {
      '@timestamp': {
        gte: Date.parse('2020-01-05T16:13:46.000Z'),
        lt: Date.parse(CUT),
        format: 'epoch_millis',
      },
    },
  });
});

test('history run: no verified range keeps the historical two-stream queries', async () => {
  const es = fakeEs();
  const job = createHistoryJob({ es, ...MODULES });
  await job.run(BODY, { user: 'alice' });

  assert.deepEqual(
    es.calls.map((c) => [c.kind, c.index]),
    [
      ['searchAll', WEEKLY],
      ['search', WEEKLY],
      ['searchAll', LIVE],
      ['search', LIVE],
    ],
  );
  for (const call of es.calls) {
    assert.ok(!call.index.includes(','), 'never the comma pair');
    assert.deepEqual(call.options, { requireAllIndices: true });
    // mmsi + time (+ box on the positions query); no routing clause
    assert.ok(filtersOf(call).length <= 3);
    assert.ok(
      !JSON.stringify(call.body).includes('quarterly'),
      'the quarterly stream is never named',
    );
  }
});

test('history run: a failed required stream read rejects, never a partial answer', async () => {
  const es = fakeEs({
    searchAll: (index) => {
      if (index === QUARTERLY) {
        throw Object.assign(new Error('missing quarterly'), {
          reason: 'es_404',
        });
      }
      return { hits: [], truncated: false };
    },
  });
  const job = createHistoryJob({ es, ...MODULES, vesselRouting: ACTIVE });
  await assert.rejects(
    () => job.run(BODY, { user: 'alice' }),
    (error) => error.reason === 'es_404',
  );
});

// ---------------------------------------------------------------- handler
function tmpRoot() {
  return path.join(mkdtempSync(path.join(os.tmpdir(), 'boats-')), 'data');
}

function makeHandler({ es, routing = ACTIVE } = {}) {
  return createBoatsHandler({
    store: createStore({ root: tmpRoot() }),
    env: { GEV_TRUSTED_PROXIES: TRUSTED },
    es,
    now: () => NOW,
    vesselRouting: routing,
    normalizeDoc: (hitDoc) => hitDoc?._source ?? {},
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
  res.settled = new Promise((resolve) => (res.settle = resolve));
  return res;
}

async function request(handler, { method = 'GET', url, body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {
    host: 'gev.example',
    'x-requested-with': 'gev',
    'x-gev-user': 'alice',
  };
  req.socket = { remoteAddress: TRUSTED };
  req.destroy = () => {};
  const res = fakeRes();
  handler(req, res, () => res.settle());
  if (body !== undefined) {
    setImmediate(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  }
  let timer;
  await Promise.race([
    res.settled,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('no answer')), 5000);
    }),
  ]);
  clearTimeout(timer);
  return {
    status: res.statusCode,
    body: res.body,
    json: res.body ? JSON.parse(res.body) : null,
  };
}

test('directory reports=1: counts each stream alone and sums the two NOAA reads', async () => {
  const perIndex = {
    [WEEKLY]: 4,
    [QUARTERLY]: 5,
    [LIVE]: 1,
  };
  const es = fakeEs({
    search: (index) =>
      index === 'gev-history-vessel-directory'
        ? {
            _shards: { total: 1, successful: 1 },
            hits: {
              total: { value: 1 },
              hits: [{ _source: { mmsi: '369112000' } }],
            },
          }
        : {
            aggregations: {
              boats: {
                buckets: [{ key: '369112000', doc_count: perIndex[index] }],
              },
            },
          },
  });
  const answer = await request(makeHandler({ es }), {
    url: '/api/byrdit/boats/directory/search?reports=1&area=gulf',
  });
  assert.equal(answer.status, 200, answer.body);
  assert.equal(answer.json.boats[0].reportCount, 10, '4 weekly + 5 quarterly + 1 live');

  const reportCalls = es.calls.filter(
    (c) => c.index !== 'gev-history-vessel-directory',
  );
  assert.deepEqual(
    reportCalls.map((c) => c.index),
    [WEEKLY, QUARTERLY, LIVE],
    'the live stream is always read, also with a verified range',
  );
  for (const call of reportCalls) {
    assert.ok(JSON.stringify(call.body).includes('@timestamp'));
    assert.deepEqual(call.options, { requireAllIndices: true });
  }
  const start = Date.parse('2020-01-05T16:13:46.000Z');
  const weeklyBody = JSON.stringify(reportCalls[0].body);
  const quarterlyBody = JSON.stringify(reportCalls[1].body);
  assert.ok(weeklyBody.includes(`"lt":${start}`), 'weekly is bounded below its start');
  assert.ok(quarterlyBody.includes(`"gte":${start}`), 'quarterly starts at the archive start');
});

test('directory reports=1 without a verified range queries only the two streams', async () => {
  const es = fakeEs({
    search: (index) =>
      index === 'gev-history-vessel-directory'
        ? {
            _shards: { total: 1, successful: 1 },
            hits: {
              total: { value: 1 },
              hits: [{ _source: { mmsi: '369112000' } }],
            },
          }
        : { aggregations: { boats: { buckets: [{ key: '369112000', doc_count: 1 }] } } },
  });
  const answer = await request(makeHandler({ es, routing: null }), {
    url: '/api/byrdit/boats/directory/search?reports=1&area=gulf',
  });
  assert.equal(answer.status, 200, answer.body);
  assert.equal(answer.json.boats[0].reportCount, 2);
  const reportCalls = es.calls.filter(
    (c) => c.index !== 'gev-history-vessel-directory',
  );
  assert.deepEqual(reportCalls.map((c) => c.index), [WEEKLY, LIVE]);
  for (const call of reportCalls) {
    assert.deepEqual(call.options, { requireAllIndices: true });
  }
  assert.ok(
    !es.calls.some((c) => JSON.stringify(c.body).includes('quarterly')),
  );
});

test('directory reports=1 fails closed when a required stream read fails', async () => {
  const es = fakeEs({
    search: (index) => {
      if (index === 'gev-history-vessel-directory') {
        return {
          _shards: { total: 1, successful: 1 },
          hits: {
            total: { value: 1 },
            hits: [{ _source: { mmsi: '369112000' } }],
          },
        };
      }
      if (index === QUARTERLY) {
        throw Object.assign(new Error('missing quarterly'), {
          reason: 'es_404',
        });
      }
      return {
        aggregations: {
          boats: { buckets: [{ key: '369112000', doc_count: 1 }] },
        },
      };
    },
  });
  const answer = await request(makeHandler({ es }), {
    url: '/api/byrdit/boats/directory/search?reports=1&area=gulf',
  });
  assert.equal(answer.status, 503, answer.body);
  assert.equal(answer.json.error, 'history_unavailable');
  assert.equal(answer.json.boats, undefined, 'no partial boat list');
});

test('POST /history threads the verified range into the run', async () => {
  const es = fakeEs();
  const answer = await request(makeHandler({ es }), {
    method: 'POST',
    url: '/api/byrdit/boats/history',
    body: { ...BODY, from: '2020-01-01', to: '2020-12-31' },
  });
  assert.equal(answer.status, 200, answer.body);
  assert.deepEqual(
    es.calls.map((c) => c.index),
    [WEEKLY, WEEKLY, QUARTERLY, QUARTERLY, LIVE, LIVE],
  );
  for (const call of es.calls) {
    assert.deepEqual(call.options, { requireAllIndices: true });
  }
});
