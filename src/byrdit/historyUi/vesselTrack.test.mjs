/**
 * t_85f317d7: a selected SHIP's recorded track in history mode.
 *
 * The vessels layer asks its source for a track when a ship is selected
 * (/api/vessels/track?mmsi=) and the router answers it, while the feed is
 * answered from history, from /api/history/track over [t-24h, t] with 240 s
 * thinning, adapted to the live {mmsi, samples: [{lat, lon, t}]} shape the
 * vessel source reads (t in epoch SECONDS, rebased by the frame delta). The
 * chip names the 24 h window, and letting the ship go
 * (gev:entity-selection-cleared, the vessels lane) removes it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryRouter } from './historyRouter.js';
import { createLayerChips } from './layerChips.js';
// the whole module: a missing export fails its own test, not the file's link
import * as track from './historyTrackAdapters.js';
import { fakeClock, fakeWindow, jsonResponse } from './fakeDom.mjs';

const {
  TRACK_SPECS,
  VESSEL_TRACK_GAP_MS,
  VESSEL_TRACK_MIN_GAP_S,
  VESSEL_TRACK_WINDOW_MS,
  adaptVesselTrack,
  trackChipText,
  trackIdOf,
} = track;

const ORIGIN = 'https://gev.example';
const NOW = Date.parse('2026-10-14T18:00:00Z');
const T = Date.parse('2026-10-13T19:46:40Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const MMSI = '366123456';
const sec = (ms) => Math.round(ms / 1000);

// ── spec and adapter ──────────────────────────────────────

test('vessels spec: the live /api/vessels/track route, an MMSI id, a 24 h window and 240 s thinning', () => {
  const spec = TRACK_SPECS.vessels;
  assert.equal(spec.feed, 'vessels');
  assert.equal(spec.param, 'mmsi');
  assert.equal(spec.windowMs, 24 * HOUR);
  assert.equal(spec.windowMs, VESSEL_TRACK_WINDOW_MS);
  assert.equal(spec.gapMs, 60 * MIN);
  assert.equal(spec.gapMs, VESSEL_TRACK_GAP_MS);
  assert.equal(spec.minGapSec, VESSEL_TRACK_MIN_GAP_S);
  assert.equal(spec.minGapSec, 240);
  assert.equal(typeof spec.adapt, 'function');
  // flights and military keep their own 6 h / 60 s spec
  for (const id of ['flights', 'military']) {
    assert.equal(TRACK_SPECS[id].windowMs, 6 * HOUR);
    assert.equal(TRACK_SPECS[id].minGapSec, 60);
  }
});

test('the id rule is the live AIS route rule: an MMSI is 5-10 digits, never hex or a word', () => {
  const idOf = (query) =>
    trackIdOf(TRACK_SPECS.vessels, new URL(`${ORIGIN}/api/vessels/track?${query}`));
  assert.equal(idOf(`mmsi=${MMSI}`), MMSI);
  assert.equal(idOf('mmsi=12345'), '12345');
  assert.equal(idOf('mmsi=1234567890'), '1234567890', 'ten digits');
  assert.equal(idOf('mmsi=1234'), null, 'four digits is no MMSI');
  assert.equal(idOf('mmsi=12345678901'), null, 'eleven digits is no MMSI');
  assert.equal(idOf('mmsi=abc123'), null);
  assert.equal(idOf(''), null);
  // the aircraft lanes are unchanged: 6 hex
  const hex = (query) =>
    trackIdOf(TRACK_SPECS.flights, new URL(`${ORIGIN}/api/flights/track?${query}`));
  assert.equal(hex('icao24=a1b472'), 'a1b472');
  assert.equal(hex('icao24=366123456'), null);
});

test('vessel adapter: the live {mmsi, samples: [{lat, lon, t}]} shape, t in seconds moved by the frame delta', () => {
  const deltaMs = NOW - T + 1_234;
  const body = {
    feed: 'vessels',
    id: MMSI,
    path: [
      [sec(T - 2 * HOUR), 54.3, 10.1, null, 180, false, 'aisstream'],
      [sec(T), 54.5, 10.2, null, 181, false, 'noaa'],
    ],
    sources: ['aisstream', 'noaa'],
  };
  const out = adaptVesselTrack(body, { deltaMs });
  assert.deepEqual(out, {
    mmsi: MMSI,
    samples: [
      { lat: 54.3, lon: 10.1, t: sec(T - 2 * HOUR) + deltaMs / 1000 },
      { lat: 54.5, lon: 10.2, t: sec(T) + deltaMs / 1000 },
    ],
  });
  // the newest recorded point lands on the history frame
  assert.equal(out.samples.at(-1).t, sec(T) + deltaMs / 1000);
  assert.deepEqual(adaptVesselTrack({ path: [] }, { deltaMs }), {
    mmsi: null,
    samples: [],
  });
});

// ── the router answers a ship's track ─────────────────────

/** A B10 track answer for a ship: two points, two sources. */
function b10Body(id, to) {
  return {
    feed: 'vessels',
    id,
    icao24: null,
    callsign: null,
    startTime: sec(to - 2 * HOUR),
    endTime: sec(to),
    path: [
      [sec(to - 2 * HOUR), 54.3, 10.1, null, 180, false, 'aisstream'],
      [sec(to), 54.5, 10.2, null, 181, false, 'noaa'],
    ],
    sources: ['aisstream', 'noaa'],
  };
}

/** Fake server: vessel slices, /api/history/track, a 404 for anything else. */
function setup() {
  const clock = fakeClock(NOW);
  const calls = [];
  const fetch = async (input) => {
    const url = new URL(String(input?.url ?? input), ORIGIN);
    calls.push(url.pathname + url.search);
    const q = Object.fromEntries(url.searchParams);
    if (url.pathname === '/api/history/slice')
      return jsonResponse(
        { rows: [], source: 'history', status: 'history' },
        { headers: { 'X-History-Source': 'aisstream' } },
      );
    if (url.pathname === '/api/history/track')
      return jsonResponse(b10Body(q.id, Date.parse(q.to)), {
        headers: {
          'X-History-Source': 'aisstream,noaa',
          'X-History-Rows': '2',
        },
      });
    return jsonResponse({}, { status: 404 });
  };
  const win = fakeWindow(`${ORIGIN}/`, fetch);
  const router = createHistoryRouter({
    target: win,
    now: clock.now,
    timers: clock.timers,
    monotonic: clock.monotonic,
  });
  router.install();
  const dm = {
    getEnabledLayerIds: () => new Set(['ais-live-vessels']),
    getAll: () => [{ id: 'ais-live-vessels', name: 'Live Vessels' }],
    subscribe: () => () => {},
  };
  const chips = createLayerChips({
    feedChips: { states: () => [] },
    getRouter: () => router,
    getDataManager: () => dm,
  });
  const trackCalls = () =>
    calls
      .filter((c) => c.startsWith('/api/history/track'))
      .map((c) => Object.fromEntries(new URL(c, ORIGIN).searchParams));
  return { clock, calls, win, router, chips, trackCalls };
}

test('history mode answers /api/vessels/track from /api/history/track over [t-24 h, t], 240 s thinning, chip says 24 h', async () => {
  const { win, router, chips, calls, trackCalls } = setup();
  router.setHistory({ active: true, timeMs: T });
  // a frame of the vessel feed is served first: the track ends where it is
  await win.fetch('/api/vessels?maxRows=100');
  const res = await win.fetch(`/api/vessels/track?mmsi=${MMSI}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.mmsi, MMSI);
  assert.equal(body.samples.length, 2);
  const asked = trackCalls();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].feed, 'vessels');
  assert.equal(asked[0].id, MMSI);
  assert.equal(asked[0].to, new Date(T).toISOString());
  assert.equal(asked[0].from, new Date(T - 24 * HOUR).toISOString());
  assert.equal(asked[0].minGapSec, '240');
  // the recorded points are rebased by the frame delta (fakeClock: NOW)
  const deltaMs = NOW - T;
  assert.equal(body.samples.at(-1).t, sec(T) + deltaMs / 1000);
  assert.equal(body.samples.at(-1).lat, 54.5);
  // what was served is the chip's: the 24 h window
  const tr = router.getState().track;
  assert.equal(tr.id, MMSI);
  assert.equal(tr.windowMs, 24 * HOUR);
  assert.equal(tr.to, T);
  assert.match(trackChipText(tr), /last 24 h/);
  assert.match(trackChipText(tr), /2 points/);
  const chip = chips.states().find((c) => c.feed === 'history-track:vessels');
  assert.ok(chip, 'a TRACK chip for the ship');
  assert.match(chip.chip, /last 24 h/);
  assert.ok(
    !calls.some((c) => c.startsWith('/api/vessels/track')),
    'never the live track',
  );
});

test('a ship is let go through gev:entity-selection-cleared (the vessels lane): its chip goes', async () => {
  const { win, router, chips } = setup();
  router.setHistory({ active: true, timeMs: T });
  await win.fetch('/api/vessels?maxRows=100');
  await win.fetch(`/api/vessels/track?mmsi=${MMSI}`);
  assert.equal(router.getState().track.id, MMSI);
  assert.ok(chips.states().some((c) => c.feed === 'history-track:vessels'));
  // another layer's selection cleared says nothing about the ship
  win.dispatchEvent({
    type: 'gev:entity-selection-cleared',
    detail: { layerId: 'flights', reason: 'blank' },
  });
  assert.equal(router.getState().track.id, MMSI);
  // the vessels lane lets it go (clearSelection -> the context store): an
  // empty id matches the layer's subject
  win.dispatchEvent({
    type: 'gev:entity-selection-cleared',
    detail: { layerId: 'ais-live-vessels', reason: 'deselect' },
  });
  assert.equal(router.getState().track, null);
  assert.equal(
    chips.states().some((c) => c.feed === 'history-track:vessels'),
    false,
  );
});
