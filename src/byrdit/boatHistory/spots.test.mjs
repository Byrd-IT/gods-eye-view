import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULTS,
  GULF_BBOX,
  computeSpots,
  distanceNm,
  homePosition,
  inBand,
  segmentVisits,
  thinTrack,
} from './spots.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2025, 5, 8, 12, 0, 0);
// Live shapes from Annie Girl 369112000 on 2025-06-08: stopped at her dock,
// drifting/fishing near 30.2181,-87.5539 at 12:11.
const DOCK = { lat: 30.27593, lon: -87.56916 };
const DRIFT = { lat: 30.2181, lon: -87.5539 };
const NM = 1 / 60; // one nautical mile of latitude in degrees

/** One AIS report. */
function report(t, lat, lon, sog) {
  return { t, lat, lon, sog };
}

/** A stopped run: `count` reports `stepMinutes` apart at one place. */
function stoppedRun(startMs, count, stepMinutes, place = DOCK, sog = 0) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    rows.push(
      report(startMs + i * stepMinutes * MIN, place.lat, place.lon, sog),
    );
  }
  return rows;
}

test('distanceNm: one degree of latitude is 60.04 nm', () => {
  const oneDegree = distanceNm(30, -87, 31, -87);
  assert.ok(
    Math.abs(oneDegree - 60.04) <= 0.1,
    `expected 60.04 nm +/- 0.1, got ${oneDegree}`,
  );
  assert.equal(distanceNm(30.27593, -87.56916, 30.27593, -87.56916), 0);
  assert.equal(
    Math.round(distanceNm(30, -87, 31, -87) * 1e6),
    Math.round(distanceNm(31, -87, 30, -87) * 1e6),
    'distance is symmetric',
  );
  assert.ok(Number.isNaN(distanceNm(30, -87, null, -87)));
  // A tenth of a minute of latitude is 0.1 nm.
  assert.ok(Math.abs(distanceNm(30, -87, 30 + 0.1 * NM, -87) - 0.1) < 1e-3);
});

test('inBand: stopped and band modes, inclusive edges, non-finite sog is out', () => {
  const stopped = { mode: 'stopped', stopMaxKn: 0.25 };
  assert.equal(inBand(0, stopped), true);
  assert.equal(inBand(0.1, stopped), true);
  assert.equal(inBand(0.25, stopped), true, 'edge is inclusive');
  assert.equal(inBand(0.26, stopped), false);
  assert.equal(inBand(0.1, { mode: 'stopped', stopMaxKn: 0.5 }), true);
  assert.equal(inBand(0.5, { mode: 'stopped' }), false, 'default 0.25 kn');
  assert.equal(inBand(0.25, { mode: 'stopped' }), true);

  const band = { mode: 'band', minKn: 0.5, maxKn: 1.5 };
  assert.equal(inBand(0.5, band), true, 'lower edge is inclusive');
  assert.equal(inBand(1.5, band), true, 'upper edge is inclusive');
  assert.equal(inBand(0.7, band), true);
  assert.equal(inBand(0.49, band), false);
  assert.equal(inBand(1.51, band), false);
  assert.equal(inBand(0, band), false);

  for (const bad of [Number.NaN, null, undefined, '', 'abc', {}, []]) {
    assert.equal(inBand(bad, stopped), false, `stopped: ${String(bad)}`);
    assert.equal(inBand(bad, band), false, `band: ${String(bad)}`);
  }
});

test('segmentVisits: a 40 min stop of three reports 20 min apart is one visit', () => {
  const rows = stoppedRun(T0, 3, 20);
  const visits = segmentVisits(rows, { mode: 'stopped' });
  assert.equal(visits.length, 1);
  assert.equal(visits[0].minutes, 40);
  assert.equal(visits[0].n, 3);
  assert.equal(visits[0].start, T0);
  assert.equal(visits[0].end, T0 + 40 * MIN);
  assert.ok(Math.abs(visits[0].lat - DOCK.lat) < 1e-9);
  assert.ok(Math.abs(visits[0].lon - DOCK.lon) < 1e-9);
});

test('segmentVisits: minMinutes 60 drops the same 40 min stop', () => {
  const rows = stoppedRun(T0, 3, 20);
  assert.deepEqual(
    segmentVisits(rows, { mode: 'stopped' }, { minMinutes: 60 }),
    [],
  );
});

test('segmentVisits: a 45 min gap between in-band reports splits the run', () => {
  const rows = [
    report(T0, DOCK.lat, DOCK.lon, 0),
    report(T0 + 20 * MIN, DOCK.lat, DOCK.lon, 0),
    report(T0 + 65 * MIN, DOCK.lat, DOCK.lon, 0),
  ];
  const visits = segmentVisits(rows, { mode: 'stopped' });
  assert.equal(visits.length, 1, 'the lone late report is under 10 minutes');
  assert.equal(visits[0].minutes, 20);
  assert.equal(visits[0].start, T0);
  assert.equal(visits[0].end, T0 + 20 * MIN);
});

test('segmentVisits: an out-of-band report in the middle splits the run', () => {
  const rows = [
    report(T0, DOCK.lat, DOCK.lon, 0),
    report(T0 + 10 * MIN, DOCK.lat, DOCK.lon, 0),
    report(T0 + 20 * MIN, DOCK.lat, DOCK.lon, 8),
    report(T0 + 30 * MIN, DOCK.lat, DOCK.lon, 0),
    report(T0 + 40 * MIN, DOCK.lat, DOCK.lon, 0),
  ];
  const visits = segmentVisits(rows, { mode: 'stopped' });
  assert.equal(visits.length, 2);
  assert.deepEqual(
    visits.map((visit) => [visit.minutes, visit.n]),
    [
      [10, 2],
      [10, 2],
    ],
  );
});

test('segmentVisits: a drift of 0.6 nm from the first report splits the run', () => {
  const near = { lat: DOCK.lat + 0.3 * NM, lon: DOCK.lon };
  const far = { lat: DOCK.lat + 0.6 * NM, lon: DOCK.lon };
  const rows = [
    report(T0, DOCK.lat, DOCK.lon, 0),
    report(T0 + 10 * MIN, near.lat, near.lon, 0),
    report(T0 + 25 * MIN, far.lat, far.lon, 0),
    report(T0 + 35 * MIN, far.lat, far.lon, 0),
  ];
  const visits = segmentVisits(rows, { mode: 'stopped' });
  assert.equal(visits.length, 2, 'two visits, not one drifting run');
  assert.deepEqual(
    visits.map((visit) => visit.minutes),
    [10, 10],
  );
  assert.ok(Math.abs(visits[0].lat - (DOCK.lat + 0.15 * NM)) < 1e-9);
  assert.ok(Math.abs(visits[1].lat - far.lat) < 1e-9);
  // driftSplitNm 1.0 keeps the same reports as one 35 min visit.
  const loose = segmentVisits(rows, { mode: 'stopped' }, { driftSplitNm: 1 });
  assert.equal(loose.length, 1);
  assert.equal(loose[0].minutes, 35);
});

test('segmentVisits: unsorted input gives the same answer', () => {
  const rows = [
    report(T0, DOCK.lat, DOCK.lon, 0),
    report(T0 + 10 * MIN, DOCK.lat, DOCK.lon, 0),
    report(T0 + 20 * MIN, DOCK.lat, DOCK.lon, 8),
    report(T0 + 30 * MIN, DOCK.lat, DOCK.lon, 0),
    report(T0 + 40 * MIN, DOCK.lat, DOCK.lon, 0),
  ];
  const shuffled = [rows[3], rows[0], rows[4], rows[2], rows[1]];
  assert.deepEqual(
    segmentVisits(shuffled, { mode: 'stopped' }),
    segmentVisits(rows, { mode: 'stopped' }),
  );
  // The caller's array is not reordered in place.
  assert.deepEqual(shuffled, [rows[3], rows[0], rows[4], rows[2], rows[1]]);
  // Reports without a usable position or time are dropped, not fatal.
  const dirty = [
    ...rows,
    report(T0 + 5 * MIN, null, -87, 0),
    { lat: 1, lon: 2 },
  ];
  assert.equal(segmentVisits(dirty, { mode: 'stopped' }).length, 2);
});

test('segmentVisits: a single in-band report is no visit', () => {
  assert.deepEqual(
    segmentVisits([report(T0, DOCK.lat, DOCK.lon, 0)], { mode: 'stopped' }),
    [],
  );
});

test('homePosition: 20 h at the dock beats 2 h offshore', () => {
  const dock = stoppedRun(T0, 61, 20); // 0 .. 20 h, every 20 min
  const offshore = stoppedRun(T0 + 30 * HOUR, 7, 20, {
    lat: DOCK.lat + 3 * NM,
    lon: DOCK.lon,
  });
  const home = homePosition([...dock, ...offshore]);
  assert.ok(home, 'two hours offshore plus twenty at the dock is enough');
  assert.ok(Math.abs(home.lat - DOCK.lat) < 1e-4);
  assert.ok(Math.abs(home.lon - DOCK.lon) < 1e-4);
  assert.equal(home.hours, 20);
});

test('homePosition: under an hour of stopped time is null', () => {
  assert.equal(homePosition(stoppedRun(T0, 3, 20)), null); // 40 min
  assert.equal(homePosition([]), null);
  assert.equal(homePosition(null), null);
  // Moving the whole time (out of the stopped band) is also null.
  assert.equal(
    homePosition(stoppedRun(T0, 5, 20, DOCK, 8), { stopMaxKn: 0.25 }),
    null,
  );
});

test('computeSpots: visits within homeNm of home are excluded and counted', () => {
  const dock = stoppedRun(T0, 61, 20); // 20 h at the dock -> home
  const trip = stoppedRun(
    T0 + 30 * HOUR,
    3,
    20,
    DRIFT, // 3.5 nm offshore, well outside homeNm
  );
  const result = computeSpots({ 369112000: [...dock, ...trip] });
  const boat = result.boats['369112000'];
  assert.equal(boat.excludedHome, 1, 'the 20 h dock stay is left out');
  assert.equal(boat.visits, 1);
  assert.equal(boat.home.hours, 20);
  assert.equal(result.totalVisits, 1);
  assert.equal(result.spots.length, 1);
  assert.ok(Math.abs(result.spots[0].lat - DRIFT.lat) < 1e-9);
  // Under an hour of stops there is no home, so nothing is excluded.
  const short = computeSpots({
    369112000: [
      ...stoppedRun(T0, 2, 20),
      ...stoppedRun(T0 + 30 * HOUR, 2, 20, DRIFT),
    ],
  });
  assert.equal(short.boats['369112000'].home, null);
  assert.equal(short.boats['369112000'].excludedHome, 0);
  assert.equal(short.spots.length, 2);
});

test('computeSpots: a stopped band uses its own stopMaxKn to find home', () => {
  // Moored at the dock but reporting 0.4 kn: outside the 0.25 kn default.
  const dock = stoppedRun(T0, 61, 20, DOCK, 0.4); // 20 h at the dock
  const trip = stoppedRun(T0 + 30 * HOUR, 3, 20, DRIFT); // 40 min offshore
  const rows = { 369112000: [...dock, ...trip] };

  const wide = computeSpots(rows, {
    band: { mode: 'stopped', stopMaxKn: 0.5 },
  });
  const boat = wide.boats['369112000'];
  assert.ok(boat.home, 'the wider stopped band finds the dock');
  assert.equal(boat.home.hours, 20);
  assert.ok(Math.abs(boat.home.lat - DOCK.lat) < 1e-9);
  assert.equal(boat.excludedHome, 1, 'the dock stay is left out');
  assert.equal(boat.visits, 1);
  assert.equal(wide.spots.length, 1);
  assert.ok(Math.abs(wide.spots[0].lat - DRIFT.lat) < 1e-9);

  // The default 0.25 kn band calls neither stay a stop, so there is no home.
  const tight = computeSpots(rows, { band: { mode: 'stopped' } });
  assert.equal(tight.boats['369112000'].home, null);
  assert.equal(tight.boats['369112000'].excludedHome, 0);
  assert.equal(tight.boats['369112000'].visits, 1);
  assert.equal(tight.spots.length, 1);
});

test('computeSpots: two boats at one hole outrank a busier single boat', () => {
  // Boat 1 and boat 2 each stop 30 min at P1, 0.05 nm apart -> one spot,
  // boatCount 2, visits 2, hours 1.00, score (2 + 1) * (1 + 0.5) = 4.5.
  // Boat 3 stops three times for 20 min at P2 -> one spot, visits 3,
  // hours 1.00, score (3 + 1) * (1 + 0.5 * 0) = 4.
  const P1 = DRIFT;
  const P1_FRIEND = { lat: P1.lat + 0.05 * NM, lon: P1.lon };
  const P2 = { lat: 30.16, lon: -87.5 };
  const boats = {
    111111111: [
      ...stoppedRun(T0, 7, 20, { lat: 30.2, lon: -87.6 }), // dock, home
      report(T0 + 10 * HOUR, P1.lat, P1.lon, 0),
      report(T0 + 10 * HOUR + 30 * MIN, P1.lat, P1.lon, 0),
    ],
    222222222: [
      ...stoppedRun(T0, 7, 20, { lat: 30.35, lon: -87.65 }), // dock, home
      report(T0 + 12 * HOUR, P1_FRIEND.lat, P1_FRIEND.lon, 0),
      report(T0 + 12 * HOUR + 30 * MIN, P1_FRIEND.lat, P1_FRIEND.lon, 0),
    ],
    333333333: [
      ...stoppedRun(T0, 7, 20, { lat: 30.4, lon: -87.8 }), // dock, home
      ...stoppedRun(T0 + 10 * HOUR, 2, 20, P2),
      ...stoppedRun(T0 + 11 * HOUR, 2, 20, P2),
      ...stoppedRun(T0 + 12 * HOUR, 2, 20, P2),
    ],
  };
  const { spots, totalVisits } = computeSpots(boats);

  assert.equal(spots.length, 2, 'the two P1 stops are ONE spot');
  const [top, second] = spots;
  assert.equal(top.rank, 1);
  assert.equal(top.id, 'spot-1');
  assert.equal(top.boatCount, 2);
  assert.equal(top.visits, 2);
  assert.equal(top.hours, 1);
  assert.deepEqual(top.boats, ['111111111', '222222222']);
  assert.equal(top.score, 4.5);
  assert.deepEqual(top.perBoat['111111111'], { visits: 1, hours: 0.5 });
  assert.deepEqual(top.perBoat['222222222'], { visits: 1, hours: 0.5 });

  assert.equal(second.rank, 2);
  assert.equal(second.boatCount, 1);
  assert.equal(second.visits, 3);
  assert.equal(second.hours, 1);
  assert.equal(second.score, 4);
  assert.equal(second.first, T0 + 10 * HOUR);
  assert.equal(second.last, T0 + 12 * HOUR + 20 * MIN);
  assert.equal(totalVisits, 5);
});

test('computeSpots: visits 0.3 nm apart with clusterNm 0.1 are two spots', () => {
  const home = { lat: 30.28, lon: -87.62 };
  const a = { lat: 30.16, lon: -87.5 };
  const b = { lat: 30.16 + 0.3 * NM, lon: -87.5 };
  const rows = [
    ...stoppedRun(T0, 7, 20, home),
    ...stoppedRun(T0 + 10 * HOUR, 2, 20, a),
    ...stoppedRun(T0 + 12 * HOUR, 2, 20, b),
  ];
  const { spots } = computeSpots({ 111111111: rows });
  assert.equal(spots.length, 2);
  assert.equal(spots[0].visits, 1);
  assert.equal(spots[1].visits, 1);
  // clusterNm 0.5 merges the same two visits.
  const merged = computeSpots({ 111111111: rows }, { clusterNm: 0.5 });
  assert.equal(merged.spots.length, 1);
  assert.equal(merged.spots[0].visits, 2);
});

test('computeSpots: ranks follow score, then visits, then hours, then first', () => {
  // One boat, home at the dock, three holes 0.6 nm apart.
  // X: 3 visits x 20 min  -> visits 3, hours 1.00, score 3 + 1 = 4
  // Z: 2 visits x 60 min  -> visits 2, hours 2.00, score 2 + 2 = 4 (earlier)
  // Y: 2 visits x 60 min  -> visits 2, hours 2.00, score 2 + 2 = 4 (later)
  const home = { lat: 30.28, lon: -87.62 };
  const X = { lat: 30.2, lon: -87.5 };
  const Y = { lat: 30.21, lon: -87.5 };
  const Z = { lat: 30.22, lon: -87.5 };
  const rows = [
    ...stoppedRun(T0, 7, 20, home),
    ...stoppedRun(T0 + 10 * HOUR, 2, 20, X),
    ...stoppedRun(T0 + 11 * HOUR, 2, 20, X),
    ...stoppedRun(T0 + 13 * HOUR, 2, 20, X),
    ...stoppedRun(T0 + 20 * HOUR, 3, 30, Z),
    ...stoppedRun(T0 + 22 * HOUR, 3, 30, Z),
    ...stoppedRun(T0 + 26 * HOUR, 3, 30, Y),
    ...stoppedRun(T0 + 28 * HOUR, 3, 30, Y),
  ];
  const { spots } = computeSpots({ 111111111: rows });
  assert.equal(spots.length, 3);
  assert.deepEqual(
    spots.map((spot) => [spot.rank, spot.id, spot.visits, spot.hours]),
    [
      [1, 'spot-1', 3, 1],
      [2, 'spot-2', 2, 2],
      [3, 'spot-3', 2, 2],
    ],
  );
  assert.equal(spots[0].score, 4);
  assert.equal(spots[1].score, 4);
  assert.equal(spots[2].score, 4);
  assert.ok(spots[1].first < spots[2].first, 'earlier spot first on a tie');
  assert.ok(Math.abs(spots[1].lat - Z.lat) < 1e-9);
  assert.ok(Math.abs(spots[2].lat - Y.lat) < 1e-9);
});

test('computeSpots: maxSpots caps the ranked list', () => {
  const home = { lat: 30.28, lon: -87.62 };
  const rows = [...stoppedRun(T0, 7, 20, home)];
  for (let i = 0; i < 5; i += 1) {
    // Later holes are longer stops, so they score higher.
    rows.push(
      ...stoppedRun(T0 + (10 + i) * HOUR, 2 + i, 20, {
        lat: 30.2 + i * 0.01,
        lon: -87.5,
      }),
    );
  }
  const capped = computeSpots({ 111111111: rows }, { maxSpots: 2 });
  assert.equal(capped.spots.length, 2);
  assert.deepEqual(
    capped.spots.map((spot) => spot.rank),
    [1, 2],
  );
  assert.equal(capped.totalVisits, 5, 'totalVisits still counts every visit');
  assert.equal(computeSpots({ 111111111: rows }).spots.length, 5);
});

test('computeSpots: band mode finds the drifting run and not the dock', () => {
  const dock = stoppedRun(T0, 61, 20); // 20 h stopped at the dock
  const drifting = [
    report(T0 + 30 * HOUR, DRIFT.lat, DRIFT.lon, 0.7),
    report(T0 + 30 * HOUR + 10 * MIN, DRIFT.lat, DRIFT.lon, 0.8),
    report(T0 + 30 * HOUR + 20 * MIN, DRIFT.lat, DRIFT.lon, 0.8),
    report(T0 + 30 * HOUR + 40 * MIN, DRIFT.lat, DRIFT.lon, 0.9),
  ];
  const { spots, boats } = computeSpots(
    { 369112000: [...dock, ...drifting] },
    { band: { mode: 'band', minKn: 0.5, maxKn: 1.5 } },
  );
  assert.equal(spots.length, 1, 'the dock (0 kn) is outside 0.5-1.5 kn');
  assert.ok(Math.abs(spots[0].lat - DRIFT.lat) < 1e-9);
  assert.ok(Math.abs(spots[0].lon - DRIFT.lon) < 1e-9);
  assert.equal(spots[0].visits, 1);
  assert.equal(spots[0].hours, 0.67); // 40 min
  assert.equal(boats['369112000'].home.hours, 20, 'home is still the dock');
});

test('computeSpots: hours to 2 decimals, first is the earliest start', () => {
  const P = DRIFT;
  const boats = {
    111111111: [
      ...stoppedRun(T0 - 10 * HOUR, 7, 20, { lat: 30.2, lon: -87.6 }),
      report(T0, P.lat, P.lon, 0),
      report(T0 + 20 * MIN, P.lat, P.lon, 0),
    ],
    222222222: [
      ...stoppedRun(T0 - 10 * HOUR, 7, 20, { lat: 30.35, lon: -87.65 }),
      report(T0 + 10 * MIN, P.lat, P.lon, 0),
      report(T0 + 40 * MIN, P.lat, P.lon, 0),
    ],
  };
  const { spots } = computeSpots(boats);
  assert.equal(spots.length, 1);
  const [spot] = spots;
  assert.equal(spot.visits, 2);
  assert.equal(spot.hours, 0.83, '(20 + 30) minutes is 0.83 h');
  assert.equal(spot.first, T0);
  assert.equal(spot.last, T0 + 40 * MIN);
  assert.equal(spot.perBoat['111111111'].hours, 0.33);
  assert.equal(spot.perBoat['222222222'].hours, 0.5);
  assert.equal(spot.score, 4.25, '(2 + 0.83) * (1 + 0.5) = 4.245 -> 4.25');
});

test('computeSpots: empty input is an empty answer', () => {
  assert.deepEqual(computeSpots({}, {}), {
    spots: [],
    boats: {},
    totalVisits: 0,
  });
  assert.deepEqual(computeSpots(new Map(), {}), {
    spots: [],
    boats: {},
    totalVisits: 0,
  });
  assert.deepEqual(computeSpots(null, {}), {
    spots: [],
    boats: {},
    totalVisits: 0,
  });
  assert.deepEqual(computeSpots({ 111111111: [] }, {}).spots, []);
});

test('thinTrack: breaks at gaps, caps points, keeps each segment ends', () => {
  const rows = [];
  for (let i = 0; i < 40; i += 1) {
    rows.push(report(T0 + i * 2 * MIN, 30.2 + i * 0.001, -87.5, 6));
  }
  for (let i = 0; i < 30; i += 1) {
    rows.push(report(T0 + 5 * HOUR + i * 2 * MIN, 30.3, -87.4, 6));
  }
  for (let i = 0; i < 20; i += 1) {
    rows.push(report(T0 + 12 * HOUR + i * 2 * MIN, 30.4, -87.3, 6));
  }
  const segments = thinTrack(rows, {
    maxPoints: 5000,
    breakMinutes: 120,
  });
  assert.equal(segments.length, 3, 'two gaps of hours break the track');
  assert.deepEqual(segments[0][0], [-87.5, 30.2, T0]);
  assert.deepEqual(segments[0][segments[0].length - 1], [
    -87.5,
    30.2 + 39 * 0.001,
    T0 + 78 * MIN,
  ]);
  assert.deepEqual(segments[1][0], [-87.4, 30.3, T0 + 5 * HOUR]);
  assert.deepEqual(segments[2][segments[2].length - 1], [
    -87.3,
    30.4,
    T0 + 12 * HOUR + 38 * MIN,
  ]);

  const thinned = thinTrack(rows, { maxPoints: 25, breakMinutes: 120 });
  const total = thinned.reduce((sum, segment) => sum + segment.length, 0);
  assert.ok(total <= 25, `kept ${total} points of an allowance of 25`);
  assert.equal(thinned.length, 3, 'every segment survives');
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(thinned[i][0], segments[i][0], 'first point kept');
    assert.deepEqual(
      thinned[i][thinned[i].length - 1],
      segments[i][segments[i].length - 1],
      'last point kept',
    );
  }
  assert.deepEqual(thinTrack([], {}), []);
  assert.deepEqual(thinTrack(null, {}), []);
});

test('defaults and the Gulf bbox are the contract values', () => {
  assert.deepEqual(DEFAULTS, {
    stopMaxKn: 0.25,
    minKn: 2,
    maxKn: 6,
    minMinutes: 10,
    maxGapMinutes: 30,
    driftSplitNm: 0.5,
    clusterNm: 0.1,
    homeNm: 1.0,
    homeCellNm: 0.25,
    maxSpots: 200,
    trackMaxPoints: 5000,
    trackBreakMinutes: 120,
  });
  assert.ok(Object.isFrozen(DEFAULTS));
  assert.deepEqual(GULF_BBOX, [-98.0, 17.5, -80.0, 31.0]);
});

test('computeSpots: areaBox keeps only visits inside it, but home is found from every report', () => {
  // A long stay at the dock (outside the box) and a shorter offshore stop
  // inside it: the dock is still home, the offshore stop is the one spot.
  const dock = stoppedRun(T0, 40, 15, DOCK); // ~10 h at the dock
  const offshore = { lat: 29.9, lon: -87.6 };
  const fishing = stoppedRun(T0 + 12 * HOUR, 6, 10, offshore); // 50 min
  const box = [-87.8, 29.8, -87.4, 30.0]; // around the offshore stop only
  const out = computeSpots(
    { 369112000: [...dock, ...fishing] },
    { band: { mode: 'stopped', stopMaxKn: 0.25 }, areaBox: box },
  );
  assert.equal(out.spots.length, 1);
  assert.ok(Math.abs(out.spots[0].lat - offshore.lat) < 1e-6);
  const boat = out.boats['369112000'];
  assert.ok(boat.home, 'home found from the dock outside the box');
  assert.ok(
    distanceNm(boat.home.lat, boat.home.lon, DOCK.lat, DOCK.lon) < 0.05,
  );
  assert.equal(boat.excludedHome, 1);
  assert.equal(boat.outsideArea, 0);

  // With only the box's own reports the offshore stop would be "home" and
  // vanish: the reason the job pulls the Gulf for a view inside it.
  const boxOnly = computeSpots(
    { 369112000: fishing },
    { band: { mode: 'stopped', stopMaxKn: 0.25 }, areaBox: box, homeNm: 1 },
  );
  assert.equal(boxOnly.spots.length, 1, 'under an hour of stops is no home');

  // a visit outside the box is counted, never a spot
  const far = computeSpots(
    { 369112000: [...stoppedRun(T0, 6, 10, DRIFT)] },
    { band: { mode: 'stopped', stopMaxKn: 0.25 }, areaBox: box },
  );
  assert.equal(far.spots.length, 0);
  assert.equal(far.boats['369112000'].outsideArea, 1);
});

test('computeSpots: an unusable areaBox is ignored rather than dropping everything', () => {
  const out = computeSpots(
    { 369112000: stoppedRun(T0, 6, 10, DRIFT) },
    { band: { mode: 'stopped', stopMaxKn: 0.25 }, areaBox: [1, 2, 0, 3] },
  );
  assert.equal(out.spots.length, 1);
});
