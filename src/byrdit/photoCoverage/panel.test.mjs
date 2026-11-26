import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument } from '../historyUi/fakeDom.mjs';
import { attachCoveragePanel } from './panel.js';
import { beginScreenSelection } from './screenSelection.js';
import { fakeInput } from '../../testSupport/fakeCoverageInput.mjs';
const model = 's4_today';
const photos = [
  {
    name: 'p.jpg',
    placed: true,
    looks_at_ground: true,
    x: 0,
    y: 0,
    lat: 0,
    lon: 0,
    z: 1,
    thumb: 'thumbs/p.jpg',
    flags: [],
  },
];
const cells = {
  model,
  nx: 1,
  ny: 1,
  x0: 0,
  y0: 0,
  cell_m: 10,
  k: [0],
  photos: [[0]],
};
const ok = (value) => ({ ok: true, json: async () => value });
const tick = () => new Promise((r) => setImmediate(r));
test('no fetch before opt-in; photo selection, discard, and teardown', async () => {
  const doc = fakeDocument(),
    root = doc.createElement('div');
  let requests = [],
    layers = [],
    pick;
  const fetchImpl = async (url) => {
    requests.push(url);
    if (url.endsWith('/model.json'))
      return ok({ id: model, origin: { lat: 0, lon: 0 }, ground_z: 0 });
    if (url.endsWith('/photos.json')) return ok({ model, photos });
    if (url.endsWith('/cells.json')) return ok(cells);
    return ok([]);
  };
  const createLayer = async (x) => {
    pick = x.onPick;
    const layer = {
      dead: false,
      visible: x.state.visibleNames,
      counts: x.state.counts,
      destroy() {
        this.dead = true;
      },
    };
    layers.push(layer);
    return layer;
  };
  const detach = attachCoveragePanel({
    doc,
    container: root,
    viewer: {},
    fetchImpl,
    createLayer,
  });
  assert.equal(requests.length, 0);
  assert(root.textContent.includes('Ground: red 0'));
  const toggle = root.find((n) => n.textContent === 'Show photo coverage');
  toggle.onclick();
  await tick();
  await tick();
  assert.equal(layers.length, 1);
  pick({ type: 'photo', name: 'p.jpg' });
  await tick();
  assert(root.textContent.includes('p.jpg'));
  assert.equal(layers.length, 2);
  const date = root.find((n) => n.getAttribute('aria-label') === 'Flight date');
  date.value = '2026-11-17';
  date.onchange();
  await tick();
  assert.equal(layers.length, 3);
  assert.equal(layers[2].visible.size, 0);
  assert.deepEqual(layers[2].counts, [0]);
  assert(layers[1].dead);
  date.value = '';
  date.onchange();
  await tick();
  assert.equal(layers.length, 4);
  pick({ type: 'photo', name: 'p.jpg' });
  await tick();
  assert.equal(layers.length, 5);
  const discard = root.find((n) => n.textContent === 'Discard');
  discard.onclick();
  await tick();
  assert.equal(layers.length, 6);
  assert(layers[4].dead);
  toggle.onclick();
  assert(layers[5].dead);
  detach();
  assert.equal(root.children.length, 0);
});
test('pitch and date filters read the coverage photo schema', async () => {
  const doc = fakeDocument(),
    root = doc.createElement('div');
  const rows = [
    {
      name: 'iso.jpg',
      placed: true,
      looks_at_ground: true,
      x: 0,
      y: 0,
      gimbal_pitch: -45,
      flight_date: '2026-11-17',
    },
    {
      name: 'compact.jpg',
      placed: true,
      looks_at_ground: true,
      x: 0,
      y: 0,
      gimbal_pitch: -20,
      flight_date: '20261118',
    },
    {
      name: 'legacy.jpg',
      placed: true,
      looks_at_ground: true,
      x: 0,
      y: 0,
      pitch_deg: 70,
      flight_date: '2026-11-19',
    },
    {
      name: 'nodate.jpg',
      placed: true,
      looks_at_ground: true,
      x: 0,
      y: 0,
      gimbal_pitch: -60,
    },
  ];
  const photoCells = { ...cells, photos: [[0, 1, 2, 3]] };
  const fetchImpl = async (url) => {
    if (url.endsWith('/model.json'))
      return ok({ id: model, origin: { lat: 0, lon: 0 }, ground_z: 0 });
    if (url.endsWith('/photos.json')) return ok({ model, photos: rows });
    if (url.endsWith('/cells.json')) return ok(photoCells);
    return ok([]);
  };
  let visible = null;
  const createLayer = async (x) => {
    visible = x.state.visibleNames;
    return { destroy() {} };
  };
  const detach = attachCoveragePanel({
    doc,
    container: root,
    viewer: {},
    fetchImpl,
    createLayer,
  });
  root.find((n) => n.textContent === 'Show photo coverage').onclick();
  await tick();
  await tick();
  assert.deepEqual(
    [...visible],
    ['iso.jpg', 'compact.jpg', 'legacy.jpg', 'nodate.jpg'],
  );
  const date = root.find((n) => n.getAttribute('aria-label') === 'Flight date');
  date.value = '2026-11-17';
  date.onchange();
  await tick();
  assert.deepEqual([...visible], ['iso.jpg']);
  date.value = '20261117';
  date.onchange();
  await tick();
  assert.deepEqual([...visible], ['iso.jpg']);
  date.value = '2026-11-18';
  date.onchange();
  await tick();
  assert.deepEqual([...visible], ['compact.jpg']);
  date.value = '20261118';
  date.onchange();
  await tick();
  assert.deepEqual([...visible], ['compact.jpg']);
  date.value = '';
  date.onchange();
  await tick();
  const minPitch = root.find(
    (n) => n.getAttribute('aria-label') === 'Minimum pitch in degrees',
  );
  const maxPitch = root.find(
    (n) => n.getAttribute('aria-label') === 'Maximum pitch in degrees',
  );
  minPitch.value = '-50';
  maxPitch.value = '-40';
  minPitch.onchange();
  maxPitch.onchange();
  await tick();
  assert.deepEqual([...visible], ['iso.jpg']);
  minPitch.value = '-80';
  maxPitch.value = '-65';
  minPitch.onchange();
  maxPitch.onchange();
  await tick();
  assert.deepEqual([...visible], ['legacy.jpg']);
  detach();
});
test('unplaced photos show read-only detail and never enter bulk selection', async () => {
  const doc = fakeDocument(),
    root = doc.createElement('div'),
    container = doc.createElement('div'),
    canvas = doc.createElement('canvas');
  const viewer = { container };
  const input = fakeInput();
  const placed = {
    name: 'p.jpg',
    placed: true,
    looks_at_ground: true,
    x: 0,
    y: 0,
    lat: 0,
    lon: 0,
    z: 1,
    height_ft: 100,
    gimbal_pitch: -45,
    thumb: 'thumbs/p.jpg',
    flags: [],
  };
  const unplaced = {
    name: 'gps.jpg',
    placed: false,
    lat: 1,
    lon: 2,
    z: 30,
    height_ft: 120,
    gimbal_pitch: -30,
    thumb: 'thumbs/gps.jpg',
  };
  const photoCells = { ...cells, photos: [[0, 1]] };
  const fetchImpl = async (url) => {
    if (url.endsWith('/model.json'))
      return ok({ id: model, origin: { lat: 0, lon: 0 }, ground_z: 0 });
    if (url.endsWith('/photos.json'))
      return ok({ model, photos: [placed, unplaced] });
    if (url.endsWith('/cells.json')) return ok(photoCells);
    return ok([]);
  };
  let pick = null,
    counts = null;
  const createLayer = async (x) => {
    pick = x.onPick;
    counts = x.state.counts;
    return {
      destroy() {},
      // Deliberately offer the GPS-only name too: the panel must filter it.
      screenPoints: () => [
        { name: 'gps.jpg', x: 2, y: 2 },
        { name: 'p.jpg', x: 4, y: 4 },
      ],
    };
  };
  const detach = attachCoveragePanel({
    doc,
    container: root,
    viewer,
    fetchImpl,
    createLayer,
    beginSelection: (o) => beginScreenSelection({ ...o, input, canvas }),
  });
  root.find((n) => n.textContent === 'Show photo coverage').onclick();
  await tick();
  await tick();
  // GPS-only photos never contribute to coverage counts.
  assert.deepEqual(counts, [1]);
  pick({ type: 'photo', name: 'gps.jpg' });
  await tick();
  assert(root.textContent.includes('gps.jpg'));
  assert(root.textContent.includes('not placed in this model'));
  assert.equal(
    root.find((n) => n.textContent === 'Keep'),
    null,
  );
  assert.equal(
    root.find((n) => n.textContent === 'Discard'),
    null,
  );
  pick({ type: 'photo', name: 'p.jpg' });
  await tick();
  assert(root.find((n) => n.textContent === 'Keep'));
  assert(root.find((n) => n.textContent === 'Discard'));
  root.find((n) => n.textContent === 'Box select').onclick();
  input.fire('down', { position: { x: 0, y: 0 } });
  input.fire('move', {
    startPosition: { x: 0, y: 0 },
    endPosition: { x: 10, y: 10 },
  });
  input.fire('up', { position: { x: 10, y: 10 } });
  await tick();
  assert(root.find((n) => n.textContent === '1 selected'));
  detach();
});

test('selected photo: Overlay / Look through toggle, Previous / Next in Same area and Flight path order', async () => {
  const doc = fakeDocument(),
    root = doc.createElement('div');
  // Three overlapping cameras in a row, shot in order 1, 2, 3, plus one far
  // away (its own area) shot last.
  const fp = (x) => [
    [x - 10, -10],
    [x + 10, -10],
    [x + 10, 10],
    [x - 10, 10],
  ];
  const row = (name, x) => ({
    name,
    placed: true,
    looks_at_ground: true,
    x,
    y: 0,
    z: 30,
    lat: 0.0001 * x,
    lon: 0,
    fwd: [0, 0, -1],
    down: [0, -1, 0],
    hfov: 60,
    vfov: 45,
    footprint: fp(x),
    thumb: `thumbs/${name.replace('.JPG', '.jpg')}`,
    flags: [],
  });
  const rows = [
    row('DJI_20261116100002_0002_D.JPG', 8),
    row('DJI_20261116100001_0001_D.JPG', 0),
    row('DJI_20261116100003_0003_D.JPG', 16),
    row('DJI_20261116100004_0004_D.JPG', 500),
  ];
  const fetchImpl = async (url) => {
    if (url.endsWith('/model.json'))
      return ok({ id: model, origin: { lat: 0, lon: 0 }, ground_z: 0 });
    if (url.endsWith('/photos.json')) return ok({ model, photos: rows });
    if (url.endsWith('/cells.json')) return ok(cells);
    return ok([]);
  };
  let pick;
  const caches = new Set();
  const createLayer = async (x) => {
    pick = x.onPick;
    caches.add(x.terrainCache);
    return { destroy() {}, heightOf: (z) => 100 + z };
  };
  const shows = [];
  let clears = 0,
    destroyed = 0;
  const makePhotoView = () => ({
    show(arg) {
      shows.push(arg);
      return true;
    },
    clear() {
      clears++;
    },
    destroy() {
      destroyed++;
    },
  });
  const detach = attachCoveragePanel({
    doc,
    container: root,
    viewer: {},
    fetchImpl,
    createLayer,
    makePhotoView,
  });
  root.find((n) => n.textContent === 'Show photo coverage').onclick();
  await tick();
  await tick();
  pick({ type: 'photo', name: rows[1].name });
  await tick();
  const btn = (cls) => root.find((n) => n.className === cls);
  const where = () => btn('gev-photo-position').textContent;
  assert.equal(where(), `${rows[1].name}: 1 of 3`, 'same area: 3 overlap');
  assert.equal(btn('gev-photo-prev').disabled, true);
  assert.equal(btn('gev-photo-next').disabled, false);
  let last = shows.at(-1);
  assert.equal(last.mode, 'overlay');
  assert.equal(
    last.image,
    `/api/byrdit/coverage/${model}/thumbs/DJI_20261116100001_0001_D.jpg`,
  );
  assert.ok(last.pose, 'a real camera pose was built');

  const look = btn('gev-photo-look');
  assert.equal(look.textContent, 'Overlay');
  assert.equal(look.getAttribute('aria-pressed'), 'false');
  look.onclick();
  assert.equal(look.textContent, 'Look through');
  assert.equal(look.getAttribute('aria-pressed'), 'true');
  assert.equal(shows.at(-1).mode, 'look');

  // Next (nearest overlapping first): x=8, then x=16. Mode is kept, and
  // the new pose is shown at once, before the layer is redrawn.
  btn('gev-photo-next').onclick();
  assert.equal(
    shows.at(-1).image,
    `/api/byrdit/coverage/${model}/thumbs/DJI_20261116100002_0002_D.jpg`,
    'Next moves the photo view without waiting for the redraw',
  );
  assert.equal(shows.at(-1).mode, 'look');
  // Look through toggled twice while the layer is being redrawn: the
  // view stays drawn (no clear) because the last heights still hold.
  const clearsBefore = clears;
  btn('gev-photo-look').onclick();
  btn('gev-photo-look').onclick();
  assert.equal(clears, clearsBefore, 'no clear while the layer is redrawn');
  assert.equal(shows.at(-1).mode, 'look');
  await tick();
  assert.equal(where(), `${rows[0].name}: 2 of 3`);
  assert.equal(shows.at(-1).mode, 'look', 'Next keeps look-through');
  assert.equal(btn('gev-photo-look').textContent, 'Look through');
  btn('gev-photo-next').onclick();
  await tick();
  assert.equal(where(), `${rows[2].name}: 3 of 3`);
  assert.equal(btn('gev-photo-next').disabled, true);
  btn('gev-photo-prev').onclick();
  await tick();
  assert.equal(where(), `${rows[0].name}: 2 of 3`, 'same walk going back');
  // Every redraw of this model got the panel's one terrain cache.
  assert.equal(caches.size, 1);
  assert.ok([...caches][0] instanceof Map);

  // Flight path: shooting order across the whole flight, far photo included.
  const order = btn('gev-photo-order');
  order.value = 'flight';
  order.onchange();
  assert.equal(where(), `${rows[0].name}: 2 of 4`);
  btn('gev-photo-next').onclick();
  await tick();
  btn('gev-photo-next').onclick();
  await tick();
  assert.equal(where(), `${rows[3].name}: 4 of 4`);
  assert.equal(btn('gev-photo-order').value, 'flight', 'order kept');

  // Back to overlay: the photo view is asked to leave look-through.
  btn('gev-photo-look').onclick();
  assert.equal(shows.at(-1).mode, 'overlay');

  // Turning coverage off clears the photo (camera back) and resets the mode.
  const before = clears;
  root.find((n) => n.textContent === 'Hide photo coverage').onclick();
  assert.ok(clears > before, 'cleared on close');
  detach();
  assert.equal(destroyed, 1, 'destroyed on teardown');
});

test('photo without a usable pose or thumbnail shows no look-through tools', async () => {
  const doc = fakeDocument(),
    root = doc.createElement('div');
  const fetchImpl = async (url) => {
    if (url.endsWith('/model.json'))
      return ok({ id: model, origin: { lat: 0, lon: 0 }, ground_z: 0 });
    if (url.endsWith('/photos.json')) return ok({ model, photos });
    if (url.endsWith('/cells.json')) return ok(cells);
    return ok([]);
  };
  let pick;
  const shows = [];
  const detach = attachCoveragePanel({
    doc,
    container: root,
    viewer: {},
    fetchImpl,
    createLayer: async (x) => {
      pick = x.onPick;
      return { destroy() {}, heightOf: () => 100 };
    },
    makePhotoView: () => ({
      show: (a) => shows.push(a),
      clear() {},
      destroy() {},
    }),
  });
  root.find((n) => n.textContent === 'Show photo coverage').onclick();
  await tick();
  await tick();
  // The fixture photo has no fwd vector: no pose, so no tools, no drawing.
  pick({ type: 'photo', name: 'p.jpg' });
  await tick();
  assert(root.textContent.includes('p.jpg'));
  assert.equal(
    root.find((n) => n.className === 'gev-photo-nav'),
    null,
  );
  assert.equal(shows.length, 0);
  detach();
});

// ---- discovered COLMAP builds in the model picker ----
const BUILD = {
  id: 'cm_s5_0123456789',
  label: 'S5 build',
  photos: 976,
  placed: 976,
  host: 'S5',
  finished: '2026-11-21T15:33:00-06:00',
  parts: 2,
};
function buildsPanel(listBody) {
  const doc = fakeDocument(),
    root = doc.createElement('div'),
    loads = [];
  let list = listBody;
  const fetchImpl = async (url) => {
    if (url.endsWith('/models')) {
      if (typeof list === 'function') return list();
      return list === null ? { ok: false } : ok(list);
    }
    loads.push(url);
    const id = url.split('/')[4];
    if (url.endsWith('/model.json'))
      return ok({ id, origin: { lat: 0, lon: 0 }, ground_z: 0 });
    if (url.endsWith('/photos.json')) return ok({ model: id, photos });
    if (url.endsWith('/cells.json')) return ok({ ...cells, model: id });
    return ok([]);
  };
  const detach = attachCoveragePanel({
    doc,
    container: root,
    viewer: {},
    fetchImpl,
    createLayer: async () => ({ destroy() {} }),
  });
  const select = root.find(
    (n) => n.getAttribute('aria-label') === 'Coverage model',
  );
  const toggle = root.find((n) => n.textContent === 'Show photo coverage');
  return { root, select, toggle, loads, detach, setList: (v) => (list = v) };
}
const groups = (select) => select.findAll((n) => n.tagName === 'OPTGROUP');

test('opening the panel adds a COLMAP map builds optgroup; static options stay', async () => {
  const p = buildsPanel({ builds: [BUILD] });
  const staticVals = () =>
    p.select.children.filter((n) => n.tagName === 'OPTION').map((n) => n.value);
  assert.deepEqual(staticVals(), ['s4_today', 's6_shop800', 'nov16plus']);
  assert.equal(groups(p.select).length, 0);
  p.toggle.onclick();
  await tick();
  await tick();
  const [g] = groups(p.select);
  assert.equal(groups(p.select).length, 1);
  assert.equal(g.label, 'COLMAP map builds');
  const opts = g.children;
  assert.equal(opts.length, 1);
  assert.equal(opts[0].value, BUILD.id);
  assert.equal(opts[0].textContent, 'S5 build (976 photos)');
  assert.deepEqual(staticVals(), ['s4_today', 's6_shop800', 'nov16plus']);
  assert.equal(p.select.value, 's4_today');
  assert(p.loads.every((u) => u.includes('/s4_today/')));
  p.detach();
});

test('no optgroup when the list is empty, missing or fails', async () => {
  for (const body of [{ builds: [] }, { models: [] }, null]) {
    const p = buildsPanel(body);
    p.toggle.onclick();
    await tick();
    await tick();
    assert.equal(groups(p.select).length, 0);
    assert.equal(p.select.value, 's4_today');
    assert(!p.root.textContent.includes('unavailable') || body !== null);
    p.detach();
  }
});

test('a failed refresh drops builds shown by an earlier open', async () => {
  const p = buildsPanel({ builds: [BUILD] });
  p.toggle.onclick();
  await tick();
  await tick();
  assert.equal(groups(p.select).length, 1);
  p.select.value = BUILD.id;
  p.select.onchange();
  await tick();
  await tick();
  p.toggle.onclick();
  p.setList(null);
  p.loads.length = 0;
  p.toggle.onclick();
  await tick();
  await tick();
  assert.equal(groups(p.select).length, 0);
  assert.equal(p.select.value, 's4_today');
  assert(p.loads.some((u) => u.includes('/s4_today/')));
  p.detach();
});

test('a selected build that vanished falls back to s4_today and loads it', async () => {
  const p = buildsPanel({ builds: [BUILD] });
  p.toggle.onclick();
  await tick();
  await tick();
  p.select.value = BUILD.id;
  p.select.onchange();
  await tick();
  await tick();
  assert(p.loads.some((u) => u.includes(`/${BUILD.id}/`)));
  // still listed: reopening keeps the selection
  p.toggle.onclick();
  p.toggle.onclick();
  await tick();
  await tick();
  assert.equal(p.select.value, BUILD.id);
  // gone: reopening falls back
  p.toggle.onclick();
  p.setList({ builds: [] });
  p.loads.length = 0;
  p.toggle.onclick();
  await tick();
  await tick();
  assert.equal(groups(p.select).length, 0);
  assert.equal(p.select.value, 's4_today');
  assert(p.loads.some((u) => u.includes('/s4_today/')));
  p.detach();
});

test('a list result arriving after the panel closed is ignored', async () => {
  let release;
  const p = buildsPanel(
    () => new Promise((r) => (release = () => r(ok({ builds: [BUILD] })))),
  );
  p.toggle.onclick();
  await tick();
  p.toggle.onclick();
  release();
  await tick();
  await tick();
  assert.equal(groups(p.select).length, 0);
  p.detach();
});
