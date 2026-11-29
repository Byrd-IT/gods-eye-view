// Byrd-IT boat history: one history run (card t_18bdc983).
//
// These tests pin the rules the design contract states for the run and nothing
// else: the two AIS streams are queried separately and never as the comma pair,
// every query carries an mmsi list AND an @timestamp range, the report counts
// come from each stream alone, overlapping reports are collapsed, one run per
// user, ten per minute, and an identical body is answered from the cache.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_LIMITS,
  STREAMS,
  createHistoryJob,
  reportTime,
} from './historyJob.js';

const BODY = {
  mmsi: ['369112000', '367162710'],
  from: '2026-01-01',
  to: '2026-01-31',
  band: { mode: 'stopped', stopMaxKn: 0.5 },
  minMinutes: 10,
  clusterNm: 0.2,
  homeNm: 2,
  area: { kind: 'gulf' },
};

/** The pure modules the panel owns, stubbed: this is the run's own test. */
const MODULES = {
  computeSpots: () => ({ spots: [], boats: {} }),
  thinTrack: () => [],
};

function hit(mmsi, iso, lat, lon, sog) {
  return {
    _source: { '@timestamp': iso, mmsi, location: { lat, lon }, sog_kn: sog },
  };
}

/** A fake read-only client that records every call it is given. */
function fakeEs(handlers = {}) {
  const calls = [];
  return {
    calls,
    async search(index, body) {
      calls.push({ kind: 'count', index, body });
      if (handlers.search) return handlers.search(index, body);
      return { aggregations: { boats: { buckets: [] } } };
    },
    async searchAll(index, body) {
      calls.push({ kind: 'positions', index, body });
      if (handlers.searchAll) return handlers.searchAll(index, body);
      return { hits: [], truncated: false };
    },
  };
}

const isBoatsError = (code, status) => (error) =>
  error?.code === code && (status === undefined || error.status === status);

test('each stream is queried alone, with an mmsi list AND a timestamp range', async () => {
  assert.deepEqual(
    { ...STREAMS },
    {
      noaa: 'gev-history-vessels-noaa',
      live: 'gev-history-vessels',
    },
  );
  const es = fakeEs();
  const job = createHistoryJob({ es, ...MODULES });
  await job.run(BODY, { user: 'alice' });

  const indices = es.calls.map((call) => call.index);
  assert.equal(
    indices.filter((index) => index === STREAMS.noaa).length,
    2,
    'one positions query and one count query on the archive',
  );
  assert.equal(
    indices.filter((index) => index === STREAMS.live).length,
    2,
    'one positions query and one count query on the live stream',
  );
  for (const index of indices) {
    assert.ok(!index.includes(','), `never the comma pair: ${index}`);
  }
  for (const call of es.calls) {
    const filters = call.body.query.bool.filter;
    assert.ok(
      filters.some((filter) => Array.isArray(filter?.terms?.mmsi)),
      `${call.kind} filters the mmsi list`,
    );
    assert.ok(
      filters.some((filter) => filter?.range?.['@timestamp']),
      `${call.kind} filters the time range`,
    );
  }
  const positions = es.calls.find((call) => call.kind === 'positions');
  assert.deepEqual(positions.body._source, [
    '@timestamp',
    'mmsi',
    'location',
    'sog_kn',
  ]);
  // live 2026-11-28: a time-sorted PIT over a year timed out; rows are
  // sorted per boat in the job instead
  assert.deepEqual(positions.body.sort, []);
  assert.equal(positions.body.maxRows, 400_000);
});

test('report counts come from each stream separately', async () => {
  const es = fakeEs({
    search: (index) =>
      index === STREAMS.noaa
        ? {
            aggregations: {
              boats: {
                buckets: [
                  { key: '369112000', doc_count: 12, inArea: { doc_count: 9 } },
                  { key: '367162710', doc_count: 2, inArea: { doc_count: 0 } },
                ],
              },
            },
          }
        : {
            aggregations: {
              boats: {
                buckets: [
                  { key: '369112000', doc_count: 3, inArea: { doc_count: 1 } },
                ],
              },
            },
          },
  });
  const job = createHistoryJob({ es, ...MODULES });
  const result = await job.run(BODY, { user: 'alice' });
  const byMmsi = new Map(result.boats.map((boat) => [boat.mmsi, boat]));
  assert.deepEqual(byMmsi.get('369112000').reports, {
    noaa: 12,
    live: 3,
    inArea: 10,
  });
  assert.deepEqual(byMmsi.get('367162710').reports, {
    noaa: 2,
    live: 0,
    inArea: 0,
  });
});

test('reports closer than a second are collapsed before the spot pass', async () => {
  const seen = [];
  const job = createHistoryJob({
    es: fakeEs({
      searchAll: (index) =>
        index === STREAMS.noaa
          ? {
              hits: [
                hit('369112000', '2026-01-02T10:00:00.000Z', 29, -95, 0.2),
                hit('369112000', '2026-01-02T10:00:00.400Z', 29.001, -95, 0.2),
                hit('369112000', '2026-01-02T10:05:00.000Z', 29.002, -95, 0.2),
              ],
              truncated: false,
            }
          : { hits: [], truncated: false },
    }),
    computeSpots: (rows) => {
      seen.push(rows.get('369112000').length);
      return { spots: [], boats: {} };
    },
    thinTrack: () => [],
  });
  const result = await job.run(BODY, { user: 'alice' });
  assert.deepEqual(seen, [2]);
  assert.equal(result.timings.rows, 2);
});

test('the eleventh run in a minute is refused with 429 rate', async () => {
  let clock = 1_000_000;
  const job = createHistoryJob({ es: fakeEs(), ...MODULES, now: () => clock });
  for (let i = 0; i < HISTORY_LIMITS.perUserPerMinute; i += 1) {
    const result = await job.run(BODY, { user: 'alice' });
    assert.ok(result);
    clock += 1000;
  }
  await assert.rejects(
    job.run(BODY, { user: 'alice' }),
    isBoatsError('rate', 429),
  );
  const other = await job.run(BODY, { user: 'bob' });
  assert.ok(other, 'another user has their own window');
  clock += 61_000;
  const later = await job.run(BODY, { user: 'alice' });
  assert.ok(later, 'a minute later the window is clear');
});

test('a rate window with nothing left inside it is dropped', async () => {
  let clock = 1_000_000;
  const job = createHistoryJob({ es: fakeEs(), ...MODULES, now: () => clock });
  await job.run(BODY, { user: 'alice' });
  await job.run(BODY, { user: 'bob' });
  assert.equal(job.rateWindowSize(), 2);
  clock += 61_000;
  await job.run(BODY, { user: 'alice' });
  assert.equal(
    job.rateWindowSize(),
    1,
    'a user whose minute has passed is not remembered for ever',
  );
});

test('a second run for the same user is 429 busy until the first finishes', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const es = fakeEs({
    searchAll: async () => {
      await gate;
      return { hits: [], truncated: false };
    },
  });
  const job = createHistoryJob({ es, ...MODULES });
  const first = job.run(BODY, { user: 'alice' });
  const bob = job.run({ ...BODY, to: '2026-03-01' }, { user: 'bob' });
  await assert.rejects(
    job.run({ ...BODY, to: '2026-02-01' }, { user: 'alice' }),
    isBoatsError('busy', 429),
    'one run per user',
  );
  await assert.rejects(
    job.run({ ...BODY, to: '2026-04-01' }, { user: 'carol' }),
    isBoatsError('busy', 429),
    'two runs in the whole process',
  );
  release();
  assert.ok(await first);
  assert.ok(await bob);
  const after = await job.run({ ...BODY, to: '2026-02-01' }, { user: 'alice' });
  assert.ok(after, 'the slot is free again');
});

test('an identical body is answered from the cache with no new ES call', async () => {
  const es = fakeEs();
  const job = createHistoryJob({ es, ...MODULES });
  const first = await job.run(BODY, { user: 'alice' });
  const calls = es.calls.length;
  const second = await job.run(BODY, { user: 'alice' });
  assert.equal(second, first);
  assert.equal(es.calls.length, calls, 'the second run never touched ES');
  const reordered = await job.run(
    { ...BODY, mmsi: [...BODY.mmsi].reverse() },
    { user: 'alice' },
  );
  assert.equal(reordered, first, 'the mmsi order is not part of the key');
  assert.equal(es.calls.length, calls);
  assert.equal(job.cacheSize(), 1);
});

test('the run refuses an over-long mmsi list, an over-long span and to before from', async () => {
  const es = fakeEs();
  const job = createHistoryJob({ es, ...MODULES });
  await assert.rejects(
    job.run(
      {
        ...BODY,
        mmsi: Array.from({ length: 11 }, (_, i) => String(900000000 + i)),
      },
      { user: 'alice' },
    ),
    isBoatsError('bad-request', 400),
  );
  await assert.rejects(
    job.run(
      { ...BODY, from: '2025-01-01', to: '2026-01-02' },
      { user: 'alice' },
    ),
    isBoatsError('bad-request', 400),
  );
  await assert.rejects(
    job.run({ ...BODY, to: '2025-12-31' }, { user: 'alice' }),
    isBoatsError('bad-request', 400),
  );
  assert.equal(job.cacheSize(), 0);
  assert.equal(es.calls.length, 0, 'a refused body never reaches ES');
});

test('a map view inside the Gulf pulls the Gulf (to find home) and asks spots for the view only', async () => {
  const seen = [];
  const es = fakeEs();
  const job = createHistoryJob({
    es,
    computeSpots: (rows, params) => {
      seen.push(params);
      return { spots: [], boats: {} };
    },
    thinTrack: () => [],
  });
  const view = [-88.0, 29.5, -87.0, 30.2];
  await job.run(
    { ...BODY, area: { kind: 'view', bbox: view } },
    { user: 'alice' },
  );
  const box = (call) =>
    call.body.query.bool.filter.find((filter) => filter.geo_bounding_box)
      ?.geo_bounding_box?.location;
  for (const call of es.calls.filter((c) => c.kind === 'positions')) {
    assert.deepEqual(box(call), {
      top_left: { lat: 31, lon: -98 },
      bottom_right: { lat: 17.5, lon: -80 },
    });
  }
  for (const call of es.calls.filter((c) => c.kind === 'count')) {
    const inArea =
      call.body.aggs.boats.aggs.inArea.filter.geo_bounding_box.location;
    assert.deepEqual(inArea, {
      top_left: { lat: 30.2, lon: -88 },
      bottom_right: { lat: 29.5, lon: -87 },
    });
  }
  assert.deepEqual(seen[0].areaBox, view);

  // a view outside the Gulf is pulled as it is
  es.calls.length = 0;
  const atlantic = [-76, 34, -75, 35];
  await job.run(
    { ...BODY, area: { kind: 'view', bbox: atlantic } },
    { user: 'bob' },
  );
  for (const call of es.calls.filter((c) => c.kind === 'positions')) {
    assert.deepEqual(box(call), {
      top_left: { lat: 35, lon: -76 },
      bottom_right: { lat: 34, lon: -75 },
    });
  }
});

test('report times are read as epoch ms (how the streams answer) and as ISO', async () => {
  assert.equal(reportTime(1748736158000), 1748736158000);
  assert.equal(reportTime('1748736158000'), 1748736158000);
  assert.equal(reportTime('2025-06-01T00:02:38.000Z'), 1748736158000);
  assert.ok(Number.isNaN(reportTime(null)));
  assert.ok(Number.isNaN(reportTime('')));
  assert.ok(Number.isNaN(reportTime({})));

  // the live shape end to end: numeric @timestamp rows reach computeSpots
  let given = null;
  const es = fakeEs({
    searchAll: (index) =>
      index === STREAMS.noaa
        ? {
            hits: [
              {
                _source: {
                  '@timestamp': 1748736158000,
                  mmsi: '369112000',
                  location: { lat: 30.27593, lon: -87.56915 },
                  sog_kn: 0,
                },
              },
              {
                _source: {
                  '@timestamp': 1748737238000,
                  mmsi: '369112000',
                  location: { lat: 30.27593, lon: -87.56916 },
                  sog_kn: 0,
                },
              },
            ],
            truncated: false,
          }
        : { hits: [], truncated: false },
  });
  const job = createHistoryJob({
    es,
    computeSpots: (rows) => {
      given = rows;
      return { spots: [], boats: {} };
    },
    thinTrack: () => [],
  });
  const answer = await job.run(BODY, { user: 'alice' });
  assert.equal(given.get('369112000').length, 2);
  assert.equal(given.get('369112000')[0].t, 1748736158000);
  assert.equal(answer.timings.rows, 2);
});

test('a view that only partly overlaps the Gulf pulls the union box (so home is found)', async () => {
  const seen = [];
  const es = fakeEs();
  const job = createHistoryJob({
    es,
    computeSpots: (rows, params) => {
      seen.push(params);
      return { spots: [], boats: {} };
    },
    thinTrack: () => [],
  });
  // runs from the Gulf coast inland: only its south half meets the Gulf
  const view = [-88.0, 29.5, -87.0, 32.0];
  await job.run(
    { ...BODY, area: { kind: 'view', bbox: view } },
    { user: 'alice' },
  );
  const box = (call) =>
    call.body.query.bool.filter.find((filter) => filter.geo_bounding_box)
      ?.geo_bounding_box?.location;
  const positions = es.calls.filter((call) => call.kind === 'positions');
  assert.equal(positions.length, 2);
  for (const call of positions) {
    assert.deepEqual(
      box(call),
      {
        top_left: { lat: 32, lon: -98 },
        bottom_right: { lat: 17.5, lon: -80 },
      },
      'the fetch box is the union of the view and the Gulf',
    );
  }
  // the counts and the spots stay on the view
  for (const call of es.calls.filter((c) => c.kind === 'count')) {
    assert.deepEqual(
      call.body.aggs.boats.aggs.inArea.filter.geo_bounding_box.location,
      {
        top_left: { lat: 32, lon: -88 },
        bottom_right: { lat: 29.5, lon: -87 },
      },
    );
  }
  assert.deepEqual(seen[0].areaBox, view);

  // a view wholly outside the Gulf is still pulled as it is
  es.calls.length = 0;
  const pacific = [-125, 32, -124, 33];
  await job.run(
    { ...BODY, area: { kind: 'view', bbox: pacific } },
    { user: 'bob' },
  );
  for (const call of es.calls.filter((c) => c.kind === 'positions')) {
    assert.deepEqual(box(call), {
      top_left: { lat: 33, lon: -125 },
      bottom_right: { lat: 32, lon: -124 },
    });
  }
});

test('a view run clips the track to the view; a Gulf run keeps every point', async () => {
  const reports = [
    hit('369112000', '2026-01-02T10:00:00.000Z', 29.9, -87.5, 8),
    hit('369112000', '2026-01-02T10:10:00.000Z', 32.0, -87.5, 8),
    hit('369112000', '2026-01-02T10:20:00.000Z', 29.95, -87.4, 8),
    hit('369112000', '2026-01-02T10:30:00.000Z', 29.9, -90.0, 8),
  ];
  const es = fakeEs({
    searchAll: (index) =>
      index === STREAMS.noaa
        ? { hits: reports, truncated: false }
        : { hits: [], truncated: false },
  });
  // the panel's thinTrack, as a stub: one point per report, so what the run
  // hands it is what the answer carries (its gap breaks are pinned by spots.js)
  const thinTrack = (list) =>
    list.map((report) => ({ t: report.t, lat: report.lat, lon: report.lon }));
  const view = [-88.0, 29.5, -87.0, 30.2];
  const viewJob = createHistoryJob({
    es,
    computeSpots: MODULES.computeSpots,
    thinTrack,
  });
  const viewAnswer = await viewJob.run(
    {
      ...BODY,
      mmsi: ['369112000'],
      area: { kind: 'view', bbox: view },
      trackMmsi: '369112000',
    },
    { user: 'alice' },
  );
  assert.equal(viewAnswer.track.length, 2, 'only the reports inside the view');
  for (const point of viewAnswer.track) {
    assert.ok(
      point.lon >= view[0] &&
        point.lon <= view[2] &&
        point.lat >= view[1] &&
        point.lat <= view[3],
      `every track point lies inside the view: ${point.lat},${point.lon}`,
    );
  }

  const gulfJob = createHistoryJob({
    es,
    computeSpots: MODULES.computeSpots,
    thinTrack,
  });
  const gulfAnswer = await gulfJob.run(
    {
      ...BODY,
      mmsi: ['369112000'],
      area: { kind: 'gulf' },
      trackMmsi: '369112000',
    },
    { user: 'alice' },
  );
  assert.equal(gulfAnswer.track.length, 4, 'the Gulf run keeps all four');
});
