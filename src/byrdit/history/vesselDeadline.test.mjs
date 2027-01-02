/**
 * t_85f317d7: the vessel history reads get a 45 s ES deadline.
 *
 * A vessel slice / track is a collapse / doc-value read over the 35 M-doc AIS
 * streams and takes up to tens of seconds on cold data, past the client's 10 s default. The
 * client raises — never lowers — its own deadline to a per-read `timeoutMs`
 * (search / searchAll), the vessel reads pass VESSEL_ES_TIMEOUT_MS on EVERY
 * request (PIT open, each page, the sampling request, the close) and every
 * other feed's options object is exactly what it was (no timeoutMs key).
 *
 * The fetch double answers a DATA request after 150 ms while the client's own
 * deadline is 50 ms: only a read that asked for a longer one can succeed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as historyEs from './historyEs.js';
import { createLatestSlices } from './historyLatest.js';
import { createTrackService } from './historyTrack.js';

const { createHistoryEsClient, HistoryUnavailableError, HISTORY_INDICES: IDX } =
  historyEs;
const ORIGIN = 'https://es.example.test';
const T = Date.parse('2026-10-13T19:46:40Z');
const HOUR = 3_600_000;

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/** The reader's own identity answer (fast: it is not a data read). */
const WHO = {
  authentication_type: 'api_key',
  api_key: { name: 'gev-history-reader' },
};

/**
 * A fake ES whose DATA requests answer after `delayMs`. Each request is
 * recorded with whether its signal was aborted and whether it answered at
 * all, so a request that kept the short client deadline shows up.
 */
function slowEs({ delayMs = 150 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method ?? 'GET';
    const call = { path, method, aborted: false, answered: false };
    calls.push(call);
    init.signal?.addEventListener?.('abort', () => {
      call.aborted = true;
    });
    if (path === '/_security/_authenticate') {
      call.answered = true;
      return jsonResponse(WHO);
    }
    await new Promise((r) => setTimeout(r, delayMs));
    call.answered = true;
    if (method === 'POST' && path.endsWith('/_pit'))
      return jsonResponse({ id: 'pit-1' });
    if (method === 'DELETE' && path === '/_pit')
      return jsonResponse({ succeeded: true });
    if (path.endsWith('/_search'))
      return jsonResponse({
        took: 1,
        timed_out: false,
        _shards: { total: 3, successful: 3, failed: 0 },
        hits: { total: { value: 0 }, hits: [] },
      });
    return jsonResponse({});
  };
  return {
    calls,
    fetchImpl,
    data: () => calls.filter((c) => c.path !== '/_security/_authenticate'),
  };
}

const clientOf = (fake, timeoutMs) =>
  createHistoryEsClient({
    url: ORIGIN,
    apiKey: 'k',
    timeoutMs,
    fetchImpl: fake.fetchImpl,
  });

const isTimeout = (error) =>
  error instanceof HistoryUnavailableError && error.reason === 'es_timeout';

test('a vessel read that outlives the client deadline answers when the read asks for a longer one', async () => {
  const fake = slowEs();
  const es = clientOf(fake, 50);
  // the client's own 50 ms deadline: a 150 ms data request cannot finish
  await assert.rejects(
    es.search(IDX.vessels, { query: { match_all: {} } }),
    isTimeout,
  );
  assert.equal(fake.data().at(-1).aborted, true, 'aborted at 50 ms');
  // the same request with a per-read deadline does finish
  const answer = await es.search(
    IDX.vessels,
    { query: { match_all: {} } },
    { timeoutMs: 1000 },
  );
  assert.deepEqual(answer.hits.hits, []);
  const raised = fake.data().at(-1);
  assert.equal(raised.answered, true);
  assert.equal(raised.aborted, false, '150 ms is inside the read deadline');
  // a deadline below the client's is never a shortening
  await assert.rejects(
    es.search(IDX.vessels, { query: { match_all: {} } }, { timeoutMs: 5 }),
    isTimeout,
  );
});

test('every request of a vessel searchAll gets the read deadline (PIT open, pages, close)', async () => {
  const fake = slowEs();
  const es = clientOf(fake, 50);
  const all = await es.searchAll(
    IDX.vessels,
    { query: { match_all: {} }, maxRows: 10, pageSize: 5 },
    { requireAllIndices: true, timeoutMs: 1000 },
  );
  assert.deepEqual(all.hits, []);
  // the close is fire-and-forget: let it land before reading the ledger
  await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(
    fake.data().map((c) => `${c.method} ${c.path}`),
    [
      `POST /${IDX.vessels}/_pit`,
      'POST /_search',
      'DELETE /_pit',
    ],
  );
  for (const call of fake.data())
    assert.ok(
      call.answered && !call.aborted,
      `${call.method} ${call.path} kept the read deadline`,
    );
});

/** A client double that answers empty and records each read's options. */
function recordingEs() {
  const calls = [];
  return {
    calls,
    async search(index, body, options) {
      calls.push({ index, body, options });
      return {
        took: 1,
        timed_out: false,
        _shards: { total: 3, successful: 3, failed: 0 },
        hits: { total: { value: 0 }, hits: [] },
      };
    },
    async searchAll(index, body, options) {
      calls.push({ index, body, options });
      return { hits: [], total: 0, truncated: false, pages: 1 };
    },
  };
}

const timeoutOf = (call) => call.options?.timeoutMs;

test('the vessel reads pass 45000: a vessel slice and a ship track', async () => {
  assert.equal(historyEs.VESSEL_ES_TIMEOUT_MS, 45_000);
  const es = recordingEs();
  const slices = createLatestSlices({ es });
  const slice = await slices.sliceVessels({ t: T, maxRows: 100 });
  assert.equal(slice.body.rowCount ?? slice.body.rows.length, 0);
  assert.ok(es.calls.length >= 1, 'the collapse read ran');
  for (const call of es.calls) {
    assert.equal(
      timeoutOf(call),
      45_000,
      `${call.index} slice read asks the 45 s deadline`,
    );
    assert.equal(call.options.requireAllIndices, true);
  }
  const tracks = createTrackService({ es });
  const before = es.calls.length;
  await tracks.track({
    feed: 'vessels',
    id: '366123456',
    from: T - 24 * HOUR,
    to: T,
    minGapSec: 240,
  });
  const ship = es.calls.slice(before);
  assert.ok(ship.length >= 1);
  for (const call of ship)
    assert.equal(timeoutOf(call), 45_000, 'the ship track asks 45 s');
});

test('only the vessel reads are given a deadline: an aircraft track and a transit slice keep their options', async () => {
  const es = recordingEs();
  const tracks = createTrackService({ es });
  await tracks.track({
    feed: 'aircraft',
    id: 'a1b472',
    from: T - 6 * HOUR,
    to: T,
    minGapSec: 60,
  });
  await tracks.track({
    feed: 'transit',
    feedId: 'capmetro',
    vehicleId: '42',
    from: T - HOUR,
    to: T,
    minGapSec: 60,
  });
  assert.equal(es.calls.length, 3, 'two aircraft streams + one transit');
  for (const call of es.calls)
    assert.equal(
      Object.hasOwn(call.options ?? {}, 'timeoutMs'),
      false,
      `${call.index} keeps the options it had`,
    );
  const slices = createLatestSlices({ es });
  const before = es.calls.length;
  await slices.sliceTransit({ t: T, maxRows: 100 });
  const transit = es.calls.slice(before);
  assert.ok(transit.length >= 1);
  // the feeds aggregation read hands no options at all
  assert.equal(transit[0].options, undefined);
  for (const call of transit)
    assert.equal(Object.hasOwn(call.options ?? {}, 'timeoutMs'), false);
  // and the vessel read of the same service does ask one: the deadline is
  // the vessel reads' alone
  const beforeShip = es.calls.length;
  await tracks.track({
    feed: 'vessels',
    id: '366123456',
    from: T - HOUR,
    to: T,
    minGapSec: 240,
  });
  assert.ok(es.calls.length > beforeShip);
  for (const call of es.calls.slice(beforeShip))
    assert.equal(timeoutOf(call), 45_000);
});
