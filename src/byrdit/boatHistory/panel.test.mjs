/**
 * The BOAT HISTORY card: the shared list and its ticks, the history form and
 * the exact request it sends, the results and their honest lines, the drawn
 * GeoJSON being replaced, use as marks, GPX, save as trip, and destroy.
 *
 * A tiny happy-dom document stands in for the page; the client and the map
 * are fakes. No network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import {
  BODY_ID,
  GEO_FILE_NAME,
  HONEST_LINES,
  SELECT_DELAY_MS,
  WATCH_EVENT,
  WATCH_HANDLE,
  initBoatHistory,
} from './panel.js';

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const BOAT = {
  mmsi: '369112000',
  name: 'Annie Girl',
  addedBy: 'seed',
  addedAt: '2026-11-01T00:00:00.000Z',
  canRemove: false,
};

const HARBOUR_RULE =
  "Stops within 1 nm of each boat's most-used stopped spot are left out (GEV has no harbour polygons)";
const SCORE_RULE = '(visits + hours) x (1 + 0.5 x (boats - 1))';

function historyAnswer(overrides = {}) {
  return {
    spots: [
      {
        id: 'spot-1',
        rank: 1,
        lat: 29.1234567,
        lon: -88.9876543,
        visits: 4,
        hours: 2.25,
        boats: ['369112000'],
        boatCount: 1,
        first: Date.UTC(2026, 0, 1),
        last: Date.UTC(2026, 0, 2),
        score: 6.25,
      },
    ],
    boats: [
      {
        mmsi: '369112000',
        reports: { noaa: 100, live: 20, inArea: 110 },
        visits: 4,
        excludedHome: 9,
        home: { lat: 30.2, lon: -88.1, hours: 3 },
      },
    ],
    track: [
      [
        [-88.9, 29.1, 0],
        [-88.95, 29.15, 600_000],
      ],
    ],
    truncated: false,
    rules: {
      band: { mode: 'stopped', stopMaxKn: 0.25 },
      minMinutes: 10,
      maxGapMinutes: 30,
      driftSplitNm: 0.5,
      clusterNm: 0.1,
      homeNm: 1,
      score: SCORE_RULE,
      harbour: HARBOUR_RULE,
    },
    timings: { esMs: 12, computeMs: 3, totalMs: 40, rows: 120 },
    ...overrides,
  };
}

function setup({
  me,
  list,
  select,
  remove,
  history,
  removeLayer,
  flyTo,
  viewRect,
  fetchImpl,
  prompt,
  draw,
  collapsed = false,
} = {}) {
  const window = new Window({ url: 'http://localhost/' });
  const document = window.document;
  document.body.innerHTML = `<div id="boat-history-panel"></div><div id="${BODY_ID}"></div>`;
  if (collapsed) {
    // The rail's card, collapsed, with the header control the visitor presses.
    const card = document.getElementById('boat-history-panel');
    card.className = 'panel-collapsible collapsed';
    const button = document.createElement('button');
    button.className = 'panel-collapse-btn';
    button.addEventListener('click', () => card.classList.toggle('collapsed'));
    card.append(button);
  }
  if (prompt !== undefined) window.prompt = prompt;
  const calls = { select: [], remove: [], history: [], draw: [] };
  const client = {
    me: async () => me ?? { user: 'brandon', admin: false, directory: 'ready' },
    list: async () =>
      list ?? { boats: [BOAT], selected: ['369112000'], removed: [] },
    select: async (mmsi) => {
      calls.select.push(mmsi);
      if (select) return select(mmsi);
      return { selected: mmsi };
    },
    remove: async (mmsi) => {
      calls.remove.push(mmsi);
      if (remove) return remove(mmsi);
      return true;
    },
    add: async (boat) => ({
      boat: { ...BOAT, ...boat, canRemove: true },
      existed: false,
    }),
    addMany: async (boats) => ({ added: boats, existed: [], refused: [] }),
    facets: async () => ({ status: 'ready', types: [], flags: [] }),
    search: async () => ({ status: 'ready', boats: [], total: 0 }),
    history: async (body) => {
      calls.history.push(body);
      if (typeof history === 'function') return history(body);
      return history ?? historyAnswer();
    },
  };
  const drawCalls = [];
  let nextId = 1;
  const panel = initBoatHistory({
    document,
    client,
    draw: async (file) => {
      drawCalls.push(file);
      calls.draw.push(file.name);
      if (draw) return draw(file);
      return [{ name: file.name, ok: true, id: `import-${nextId++}` }];
    },
    removeLayer:
      removeLayer ??
      ((id) => {
        calls.draw.push(`remove:${id}`);
        return true;
      }),
    flyTo: flyTo ?? (() => true),
    viewRect: viewRect ?? (() => [-88.5, 29.5, -87.5, 30.5]),
    fetchImpl,
  });
  const fire = (node, type, init) => {
    const Ctor =
      type === 'keydown'
        ? (window.KeyboardEvent ?? window.Event)
        : window.Event;
    node.dispatchEvent(new Ctor(type, init));
  };
  const pick = (selector) => document.querySelector(selector);
  const run = async () => {
    pick('[data-bh-action="run"]').click();
    await wait(20);
  };
  return { window, document, panel, calls, drawCalls, fire, pick, run };
}

test('the shared list shows the adder, the date and Remove only when allowed', async () => {
  const removable = {
    ...BOAT,
    mmsi: '367162710',
    name: 'Lady D',
    addedBy: 'brandon',
    addedAt: '2026-11-20T15:00:00.000Z',
    canRemove: true,
  };
  const { document } = setup({
    list: { boats: [BOAT, removable], selected: ['369112000'], removed: [] },
  });
  await wait();
  const rows = [...document.querySelectorAll('[data-bh-boat]')];
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /Annie Girl/);
  assert.match(rows[0].textContent, /369112000 · added by seed on 2026-11-01/);
  assert.equal(rows[0].querySelector('[data-bh-remove]'), null);
  assert.match(rows[1].textContent, /added by brandon on 2026-11-20/);
  assert.ok(rows[1].querySelector('[data-bh-remove="367162710"]'));
  assert.equal(
    rows[0].querySelector('[data-bh-tick]').checked,
    true,
    'the saved selection is ticked',
  );
  assert.equal(rows[1].querySelector('[data-bh-tick]').checked, false);
});

test('Remove asks the client and drops the row', async () => {
  const removable = { ...BOAT, canRemove: true, addedBy: 'brandon' };
  const { document, calls } = setup({
    list: { boats: [removable], selected: [], removed: [] },
  });
  await wait();
  document.querySelector('[data-bh-remove="369112000"]').click();
  await wait();
  assert.deepEqual(calls.remove, ['369112000']);
  assert.equal(document.querySelector('[data-bh-boat]'), null);
});

test('ticking a boat saves the selection once, after the pause', async () => {
  const { document, calls, fire } = setup({
    list: {
      boats: [BOAT, { ...BOAT, mmsi: '367162710', name: 'Lady D' }],
      selected: ['369112000'],
      removed: [],
    },
  });
  await wait();
  const tick = document.querySelector('[data-bh-tick="367162710"]');
  tick.checked = true;
  fire(tick, 'change');
  await wait(SELECT_DELAY_MS - 100);
  assert.deepEqual(calls.select, [], 'nothing before the pause');
  await wait(180);
  assert.deepEqual(calls.select, [['369112000', '367162710']]);
});

test('Run sends the stopped body with the map view box', async () => {
  const { calls, document, run } = setup();
  await wait();
  await run();
  assert.equal(calls.history.length, 1);
  const body = calls.history[0];
  const from = document.querySelector('[data-bh-field="from"]').value;
  const to = document.querySelector('[data-bh-field="to"]').value;
  const spanDays = Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86_400_000,
  );
  assert.equal(spanDays, 365, 'a year of history by default');
  assert.deepEqual(body, {
    mmsi: ['369112000'],
    from,
    to,
    band: { mode: 'stopped', stopMaxKn: 0.25 },
    minMinutes: 10,
    clusterNm: 0.1,
    homeNm: 1,
    area: { kind: 'view', bbox: [-88.5, 29.5, -87.5, 30.5] },
  });
});

test('Run sends the speed band and the Gulf when those are chosen', async () => {
  const { calls, fire, document, run } = setup();
  await wait();
  const band = document.querySelector('[data-bh-mode="band"]');
  band.checked = true;
  fire(band, 'change');
  for (const [key, value] of [
    ['minKn', '2'],
    ['maxKn', '6.5'],
  ]) {
    const input = document.querySelector(`[data-bh-field="${key}"]`);
    input.value = value;
    fire(input, 'input');
  }
  const gulf = document.querySelector('[data-bh-area="gulf"]');
  gulf.checked = true;
  fire(gulf, 'change');
  await run();
  const body = calls.history[0];
  assert.deepEqual(body.band, { mode: 'band', minKn: 2, maxKn: 6.5 });
  assert.deepEqual(body.area, { kind: 'gulf', bbox: [-98, 17.5, -80, 31] });
});

test('the track boat rides in the body only when one is chosen', async () => {
  const { calls, fire, document, run } = setup({
    list: {
      boats: [BOAT, { ...BOAT, mmsi: '367162710', name: 'Lady D' }],
      selected: ['369112000', '367162710'],
      removed: [],
    },
  });
  await wait();
  const track = document.querySelector('[data-bh-field="trackMmsi"]');
  assert.deepEqual(
    [...track.querySelectorAll('option')].map((option) => option.value),
    ['', '367162710', '369112000'],
  );
  track.value = '367162710';
  fire(track, 'change');
  await run();
  assert.equal(calls.history[0].trackMmsi, '367162710');
});

test('an unknown map view falls back to the Gulf and says so', async () => {
  const { calls, document, run } = setup({ viewRect: () => null });
  await wait();
  await run();
  assert.deepEqual(calls.history[0].area, {
    kind: 'gulf',
    bbox: [-98, 17.5, -80, 31],
  });
  assert.match(
    document.querySelector('[data-bh-map-note]').textContent,
    /Map view unknown - using the Gulf/,
  );
});

test('Run does nothing until a boat is ticked, and says why', async () => {
  const { calls, document, run } = setup({
    list: { boats: [BOAT], selected: [], removed: [] },
  });
  await wait();
  await run();
  assert.deepEqual(calls.history, []);
  assert.match(
    document.querySelector('.gev-bh-status').textContent,
    /Tick at least one boat/,
  );
});

test('results carry the per-boat counts, the honest lines and the timings', async () => {
  const { document, run } = setup();
  await wait();
  await run();
  const line = document.querySelector(
    '[data-bh-boat-line="369112000"]',
  ).textContent;
  assert.equal(
    line,
    'Annie Girl: 120 reports (noaa 100, live 20), 110 in area, 4 visits, 9 left out at home',
  );
  const honest = [...document.querySelectorAll('.gev-bh-honest-line')].map(
    (node) => node.textContent,
  );
  assert.ok(honest.includes('Data covers US waters only before 2026-10-12'));
  assert.ok(
    honest.includes(
      'Boats that report rarely or switch the transponder off show little',
    ),
  );
  assert.ok(honest.includes(HARBOUR_RULE));
  assert.ok(honest.includes(`Spot score: ${SCORE_RULE}`));
  assert.ok(honest.includes('No depth layer in GEV yet'));
  const notes = [...document.querySelectorAll('.gev-bh-note')].map(
    (node) => node.textContent,
  );
  assert.ok(
    notes.includes('Timings: ES 12 ms, compute 3 ms, total 40 ms, 120 reports'),
  );

  const spot = document.querySelector('[data-bh-spot="1"]');
  assert.ok(spot);
  assert.match(spot.textContent, /1\. 29\.12346, -88\.98765/);
  assert.match(
    spot.textContent,
    /4 visits · 2h 15m · 1 boat · 2026-01-01–2026-01-02/,
  );
});

test('a spot row opens its card and flies to it', async () => {
  const flown = [];
  const { document, run } = setup({ flyTo: (spot) => flown.push(spot) });
  await wait();
  await run();
  document.querySelector('[data-bh-spot="1"]').click();
  const card = document.querySelector('.gev-bh-card');
  assert.equal(card.hidden, false);
  assert.match(card.textContent, /Spot #1 at 29\.12346, -88\.98765/);
  assert.match(card.textContent, /4 visits, 2\.25 hours, 1 boat/);
  assert.match(card.textContent, /Boats: Annie Girl/);
  assert.match(card.textContent, /First 2026-01-01, last 2026-01-02/);
  assert.match(card.textContent, /Depth: not available/);
  assert.deepEqual(flown, [{ lat: 29.1234567, lon: -88.9876543 }]);
});

test('the run draws one GeoJSON file and removes the previous one', async () => {
  const { calls, drawCalls, run } = setup();
  await wait();
  await run();
  await run();
  assert.equal(drawCalls.length, 2);
  assert.equal(drawCalls[0].name, GEO_FILE_NAME);
  const geo = JSON.parse(await drawCalls[1].text());
  assert.equal(geo.type, 'FeatureCollection');
  // review r2: the new layer is drawn before the old one is taken away
  assert.deepEqual(calls.draw, [
    GEO_FILE_NAME,
    GEO_FILE_NAME,
    'remove:import-1',
  ]);
});

test('a failed draw keeps the previous layer and says the map could not draw', async () => {
  let fail = false;
  const { calls, run, pick } = setup({
    draw: async (file) =>
      fail
        ? [{ name: file.name, ok: false, error: 'too-many' }]
        : [{ name: file.name, ok: true, id: 'import-a' }],
  });
  await wait();
  await run();
  fail = true;
  await run();
  assert.deepEqual(calls.draw, [GEO_FILE_NAME, GEO_FILE_NAME]);
  assert.match(
    pick('[data-bh-status]')?.textContent ?? document_status(pick),
    /could not draw/,
  );
});

test('more than ten ticked boats are refused before any request, with the count', async () => {
  const boats = Array.from({ length: 11 }, (_, i) => ({
    ...BOAT,
    mmsi: String(369112000 + i),
    name: `Boat ${i}`,
  }));
  const { calls, run, pick } = setup({
    list: {
      boats,
      selected: boats.map((boat) => boat.mmsi),
      removed: [],
    },
  });
  await wait();
  await run();
  assert.equal(calls.history.length, 0);
  assert.match(
    pick('[data-bh-status]')?.textContent ?? document_status(pick),
    /at most 10 boats.*11 ticked/,
  );
});

/** The card's status line, wherever the card keeps it. */
function document_status(pick) {
  return (
    pick('.gev-bh-status')?.textContent ??
    pick('[data-bh-run-status]')?.textContent ??
    ''
  );
}

test('pressing Find boats twice leaves exactly one finder on the page', async () => {
  const { document } = setup();
  await wait();
  const find = document.querySelector('[data-bh-action="find"]');
  find.click();
  find.click();
  assert.equal(
    document.querySelectorAll('[data-bh-finder-dialog]').length,
    1,
    'the first pop-up was taken away, not left behind',
  );
  assert.equal(document.querySelectorAll('[data-bh-finder]').length, 1);
});

test('use as marks sets the window handle, fires the event and counts the spots', async () => {
  const { window, document, run } = setup();
  await wait();
  await run();
  const events = [];
  window.addEventListener(WATCH_EVENT, (event) => events.push(event.detail));
  document.querySelector('[data-bh-action="marks"]').click();
  const handle = window[WATCH_HANDLE];
  assert.ok(handle, 'the trip planner reads this handle');
  assert.equal(typeof handle.marks, 'function');
  assert.equal(typeof handle.spots, 'function');
  assert.equal(typeof handle.subscribe, 'function');
  const marks = handle.marks();
  assert.equal(marks.length, 1);
  assert.equal(marks[0].name, 'Boat spot #1');
  assert.equal(marks[0].source, 'boatWatch');
  assert.equal(handle.spots().length, 1);
  const seen = [];
  const unsubscribe = handle.subscribe(({ marks: next }) =>
    seen.push(next.length),
  );
  assert.equal(typeof unsubscribe, 'function');
  document.querySelector('[data-bh-action="marks"]').click();
  assert.deepEqual(seen, [1], 'a subscriber hears each send');
  unsubscribe();
  assert.equal(events.length, 2);
  assert.equal(events[0].marks.length, 1);
  assert.equal(
    document.querySelector('.gev-bh-status').textContent,
    'Sent 1 spot to the trip planner as boat-watch marks',
  );
});

test('Download GPX writes a .gpx file and revokes the object URL', async () => {
  const { window, document, run } = setup();
  await wait();
  await run();
  const created = [];
  const revoked = [];
  const saved = [];
  window.URL.createObjectURL = (blob) => {
    created.push(blob);
    return 'blob:bh-test';
  };
  window.URL.revokeObjectURL = (url) => revoked.push(url);
  window.HTMLAnchorElement.prototype.click = function click() {
    saved.push({
      href: this.getAttribute('href'),
      download: this.getAttribute('download'),
    });
  };
  document.querySelector('[data-bh-action="gpx"]').click();
  await wait(5);
  assert.equal(created.length, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].href, 'blob:bh-test');
  assert.match(
    saved[0].download,
    /^Boat-watch spots \d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.gpx$/,
  );
  assert.deepEqual(revoked, ['blob:bh-test']);
  assert.match(
    document.querySelector('.gev-bh-status').textContent,
    /Downloaded Boat-watch spots .*\.gpx/,
  );
});

test('Save as trip posts a GPX to the trips API and reports a 404 honestly', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return {
      ok: false,
      status: 404,
      json: async () => ({ error: 'not-found' }),
    };
  };
  const { document, run } = setup({
    fetchImpl,
    prompt: () => '  Annie Girl spots  ',
  });
  await wait();
  await run();
  document.querySelector('[data-bh-action="save"]').click();
  await wait(20);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/byrdit/trips');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers['x-requested-with'], 'gev');
  assert.equal(requests[0].init.headers['content-type'], 'application/json');
  assert.equal(requests[0].init.credentials, 'same-origin');
  const body = JSON.parse(requests[0].init.body);
  assert.deepEqual(Object.keys(body).sort(), ['content', 'format', 'name']);
  assert.equal(body.name, 'Annie Girl spots');
  assert.equal(body.format, 'gpx');
  assert.match(body.content, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.equal(
    document.querySelector('.gev-bh-status').textContent,
    'Saved trips are not on this server yet',
  );
});

test('Save as trip falls back to the default name when the browser has no prompt', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return {
      ok: false,
      status: 404,
      json: async () => ({ error: 'not-found' }),
    };
  };
  const { document, run } = setup({ fetchImpl });
  assert.equal(
    document.defaultView.prompt,
    undefined,
    'the page may have no prompt at all',
  );
  await wait();
  await run();
  document.querySelector('[data-bh-action="save"]').click();
  await wait(20);
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].init.body);
  assert.match(
    body.name,
    /^Boat-watch spots \d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}$/,
  );
  assert.equal(body.format, 'gpx');
  assert.equal(
    document.querySelector('.gev-bh-status').textContent,
    'Saved trips are not on this server yet',
  );
});

test('Save as trip names any other failure by its code only', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 500,
    json: async () => ({ error: 'trip_too_large', message: 'content 6 MB' }),
  });
  const { document, run } = setup({ fetchImpl, prompt: () => 'Trip' });
  await wait();
  await run();
  document.querySelector('[data-bh-action="save"]').click();
  await wait(20);
  const status = document.querySelector('.gev-bh-status').textContent;
  assert.equal(status, 'Could not save the trip (trip_too_large)');
  assert.equal(status.includes('6 MB'), false);
});

test('a failed run is named by its code, never by the reply text', async () => {
  const { document, run } = setup({
    history: async () => {
      const error = new Error('es 504 at proxy gev-history-vessels-noaa');
      error.code = 'history_unavailable';
      throw error;
    },
  });
  await wait();
  await run();
  const status = document.querySelector('.gev-bh-status').textContent;
  assert.equal(status, 'History failed (history_unavailable)');
  assert.equal(status.includes('gev-history-vessels-noaa'), false);
  assert.equal(document.querySelector('[data-bh-spot]'), null);
});

test('destroy empties the card and takes its window handle away', async () => {
  const { window, document, panel, run } = setup();
  await wait();
  await run();
  document.querySelector('[data-bh-action="marks"]').click();
  assert.ok(window[WATCH_HANDLE]);
  panel.destroy();
  assert.equal(window[WATCH_HANDLE], undefined);
  assert.equal(document.getElementById(BODY_ID).textContent, '');
  // The Escape listener went with it: a keydown now changes nothing.
  document.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Escape' }),
  );
  assert.equal(document.getElementById(BODY_ID).textContent, '');
  panel.destroy();
});

test('destroy takes the drawn layer off the map as well', async () => {
  const { document, panel, calls, run } = setup();
  await wait();
  await run();
  assert.deepEqual(calls.draw, [GEO_FILE_NAME], 'one layer is drawn');
  panel.destroy();
  assert.deepEqual(
    calls.draw,
    [GEO_FILE_NAME, 'remove:import-1'],
    'the drawn layer was removed, not just forgotten',
  );
  assert.equal(panel.state.drawnId, null);
  // Nothing drawn, nothing to remove: a second destroy is harmless.
  panel.destroy();
  assert.equal(calls.draw.length, 2);
});

test('the honest lines are the design’s own words', () => {
  assert.deepEqual(
    [...HONEST_LINES],
    [
      'Data covers US waters only before 2026-10-12',
      'Boats that report rarely or switch the transponder off show little',
      'No depth layer in GEV yet',
    ],
  );
});

test('apply writes the known form keys into the inputs and the radios', async () => {
  const { calls, panel, pick } = setup();
  await wait();
  const applied = panel.apply({
    from: '2026-01-01',
    to: '2026-02-01',
    mode: 'band',
    minKn: 2,
    maxKn: 8,
    area: 'gulf',
    nonsense: 'ignored',
  });
  assert.equal(pick('[data-bh-field="from"]').value, '2026-01-01');
  assert.equal(pick('[data-bh-field="to"]').value, '2026-02-01');
  assert.equal(pick('[data-bh-field="minKn"]').value, '2');
  assert.equal(pick('[data-bh-field="maxKn"]').value, '8');
  assert.equal(pick('[data-bh-mode="band"]').checked, true);
  assert.equal(pick('[data-bh-mode="stopped"]').checked, false);
  assert.equal(pick('[data-bh-area="gulf"]').checked, true);
  assert.equal(pick('[data-bh-area="view"]').checked, false);
  assert.deepEqual(Object.keys(applied).sort(), [
    'area',
    'from',
    'maxKn',
    'minKn',
    'mode',
    'to',
  ]);
  assert.equal(panel.state.values.from, '2026-01-01');
  assert.equal(panel.state.values.mode, 'band');
  assert.equal(panel.state.values.area, 'gulf');
  assert.equal(Object.hasOwn(panel.state.values, 'nonsense'), false);
  // The card sends what apply wrote, as numbers and as the chosen radios.
  pick('[data-bh-action="run"]').click();
  await wait(20);
  assert.equal(calls.history.length, 1);
  assert.equal(calls.history[0].from, '2026-01-01');
  assert.equal(calls.history[0].to, '2026-02-01');
  assert.deepEqual(calls.history[0].band, { mode: 'band', minKn: 2, maxKn: 8 });
  assert.deepEqual(calls.history[0].area, {
    kind: 'gulf',
    bbox: [-98, 17.5, -80, 31],
  });
});

test('apply ignores a mode or area the card does not have', async () => {
  const { panel } = setup();
  await wait();
  panel.apply({ mode: 'warp', area: 'moon' });
  assert.equal(panel.state.values.mode, 'stopped');
  assert.equal(panel.state.values.area, 'view');
});

test('tick adds and removes only boats that are on the shared list', async () => {
  const { panel, calls, document } = setup({
    list: {
      boats: [BOAT, { ...BOAT, mmsi: '367162710', name: 'Lady D' }],
      selected: [],
      removed: [],
    },
  });
  await wait();
  assert.deepEqual(await panel.tick(['367162710', '999999999'], true), [
    '367162710',
  ]);
  assert.deepEqual(calls.select, [['367162710']]);
  assert.equal(
    document.querySelector('[data-bh-tick="367162710"]').checked,
    true,
  );
  assert.deepEqual(await panel.tick('367162710', false), []);
  assert.deepEqual(calls.select, [['367162710'], []]);
  assert.equal(
    document.querySelector('[data-bh-tick="367162710"]').checked,
    false,
  );
});

test('setSelection replaces the ticks with exactly the listed boats', async () => {
  const { panel, calls } = setup({
    list: {
      boats: [BOAT, { ...BOAT, mmsi: '367162710', name: 'Lady D' }],
      selected: ['369112000'],
      removed: [],
    },
  });
  await wait();
  assert.deepEqual(await panel.setSelection(['367162710', '111111111']), [
    '367162710',
  ]);
  assert.deepEqual(calls.select, [['367162710']]);
});

test('a run that finds no spots takes the previous layer off the map', async () => {
  let answer = historyAnswer();
  const { calls, panel, run } = setup({ history: () => answer });
  await wait();
  await run();
  assert.deepEqual(calls.draw, [GEO_FILE_NAME], 'the first run drew one layer');
  assert.equal(panel.state.drawnId, 'import-1');
  // Review P3: the second run finds nothing, so the map must not keep
  // showing the first run's spots as if they were this one's answer.
  answer = historyAnswer({ spots: [], boats: [], track: null });
  await run();
  assert.deepEqual(calls.draw, [GEO_FILE_NAME, 'remove:import-1']);
  assert.equal(panel.state.drawnId, null);
});

test('a run with no spots but a track also takes the previous layer off', async () => {
  // The spots file carries the track, so with no spots nothing new is drawn;
  // the earlier run's layer must not stay behind as if it were this answer.
  let answer = historyAnswer();
  const { calls, panel, run } = setup({ history: () => answer });
  await wait();
  await run();
  answer = historyAnswer({ spots: [], boats: [] });
  await run();
  assert.deepEqual(calls.draw, [GEO_FILE_NAME, 'remove:import-1']);
  assert.equal(panel.state.drawnId, null);
});

test('open expands the card through its header control and isOpen reads it back', async () => {
  const { document, panel } = setup({ collapsed: true });
  await wait();
  const card = document.getElementById('boat-history-panel');
  assert.equal(panel.isOpen(), false);
  assert.equal(panel.open(), true);
  assert.equal(card.classList.contains('collapsed'), false);
  assert.equal(panel.isOpen(), true);
  assert.equal(panel.open(), true, 'opening twice changes nothing');
});

test('open clears the collapsed class itself when the card has no header control', async () => {
  const { document, panel } = setup();
  await wait();
  const card = document.getElementById('boat-history-panel');
  card.classList.add('collapsed');
  assert.equal(panel.isOpen(), false);
  assert.equal(panel.open(), true);
  assert.equal(card.classList.contains('collapsed'), false);
});

test('a tick the server refuses is put back, and the caller sees the old ticks', async () => {
  const { panel, document } = setup({
    select: () => {
      throw Object.assign(new Error('synthetic'), { code: 'http' });
    },
  });
  await wait();
  const after = await panel.tick(['369112000'], false);
  assert.deepEqual(after, ['369112000'], 'the untick did not land');
  assert.equal(panel.state.selected.has('369112000'), true);
  const box = document.querySelector('[data-bh-tick="369112000"]');
  assert.equal(box.checked, true, 'the checkbox shows what the server holds');
});

test('a selection the server refuses is put back too', async () => {
  const { panel } = setup({
    select: () => {
      throw Object.assign(new Error('synthetic'), { code: 'http' });
    },
  });
  await wait();
  const after = await panel.setSelection([]);
  assert.deepEqual(after, ['369112000']);
});

test('a tick still waiting in the debounce is saved before a reload reads the list', async () => {
  const { panel, document, calls } = setup();
  await wait();
  const box = document.querySelector('[data-bh-tick="369112000"]');
  box.checked = false;
  box.dispatchEvent(new document.defaultView.Event('change'));
  assert.equal(calls.select.length, 0, 'still in the debounce');
  await panel.load();
  assert.deepEqual(calls.select, [[]], 'saved before the list was read');
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(calls.select.length, 1, 'and not saved a second time');
});
