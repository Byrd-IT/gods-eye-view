import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument } from '../historyUi/fakeDom.mjs';
import { attachCoveragePanel } from './panel.js';
import { collectCaptureDescriptions } from '../viewCapture/describers.js';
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
  // A button also wears the stock chip skin (data-toggle-chip), so match the
  // feature class as one of its classes rather than the whole attribute.
  const btn = (cls) =>
    root.find((n) =>
      String(n.className || '')
        .split(' ')
        .includes(cls),
    );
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
  // The view capture hears the mode change (generic describer, t_b5fa742a).
  assert.match(
    collectCaptureDescriptions().find((e) =>
      e.source.startsWith('photo-coverage'),
    ).text,
    /^DJI_20261116100001_0001_D\.JPG \(look\) · model s4_today$/,
  );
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

// ---- panel options and methods (RANCH MAPS contract C3) ----
/** A panel attached with caller options; records the layers it was given. */
function optionsPanel({
  panel = {},
  list = { builds: [] },
  rows = photos,
} = {}) {
  const doc = fakeDocument(),
    root = doc.createElement('div'),
    loads = [],
    layers = [],
    views = [];
  const fetchImpl = async (url) => {
    if (url.endsWith('/models')) return ok(list);
    loads.push(url);
    const id = url.split('/')[4];
    if (url.endsWith('/model.json'))
      return ok({ id, origin: { lat: 0, lon: 0 }, ground_z: 0 });
    if (url.endsWith('/photos.json')) return ok({ model: id, photos: rows });
    if (url.endsWith('/cells.json')) return ok({ ...cells, model: id });
    return ok([]);
  };
  const detach = attachCoveragePanel({
    doc,
    container: root,
    viewer: {},
    fetchImpl,
    createLayer: async (x) => {
      layers.push(x);
      return {
        destroy() {},
        heightOf: () => 100,
        screenPoints: () => [{ name: 'p.jpg', x: 1, y: 1 }],
      };
    },
    makePhotoView: (x) => {
      views.push(x);
      return { show() {}, clear() {}, destroy() {} };
    },
    ...panel,
  });
  const select = root.find(
    (n) => n.getAttribute('aria-label') === 'Coverage model',
  );
  const wrapper = () =>
    root.find((n) => n.className === 'gev-photo-camera-tools');
  /** Not under a hidden ancestor: what the user can see and use. */
  const visible = (n) => {
    for (let x = n; x; x = x.parentNode) if (x.hidden) return false;
    return true;
  };
  return { root, select, detach, loads, layers, views, wrapper, visible };
}
const PINNED = BUILD.id;
const optionWith = (select, value) =>
  select.findAll((n) => n.tagName === 'OPTION' && n.value === value);

test('a heading and a pinned model with its own label; refreshBuilds keeps it', async () => {
  const p = optionsPanel({
    panel: {
      heading: 'Ranch box9 map',
      initialModel: PINNED,
      initialLabel: 'Ranch box9 (box9_t2_w9o00)',
      tag: '-ranch',
    },
    list: { builds: [BUILD, { ...BUILD, id: 'cm_s6_abcdef0123' }] },
  });
  const section = p.root.children[0];
  assert.equal(section.children[0].textContent, 'Ranch box9 map');
  assert.equal(p.detach.isOpen(), false);
  assert.equal(p.select.value, PINNED, 'selected from the start');
  assert.equal(p.select.hidden, true, 'the map row owns the choice of map');
  assert.equal(
    optionWith(p.select, PINNED)[0].textContent,
    'Ranch box9 (box9_t2_w9o00)',
  );
  p.detach.open();
  await tick();
  await tick();
  // The list arrived and did not reset the model, nor ask for s4_today.
  assert.equal(p.select.value, PINNED);
  assert(p.loads.some((u) => u.includes(`/${PINNED}/`)));
  assert(!p.loads.some((u) => u.includes('/s4_today/')));
  // The pinned row is one option, not one plus a duplicate in the group.
  assert.equal(optionWith(p.select, PINNED).length, 1);
  const [g] = groups(p.select);
  assert.equal(g.children.length, 1);
  assert.equal(g.children[0].value, 'cm_s6_abcdef0123');
  // And a reopen keeps it too.
  p.detach.close();
  p.loads.length = 0;
  p.detach.open();
  await tick();
  await tick();
  assert.equal(p.select.value, PINNED);
  p.detach();
});

test('a static initialModel is selected in place; an unusable one is ignored', async () => {
  const pinned = optionsPanel({ panel: { initialModel: 'nov16plus' } });
  assert.equal(pinned.select.value, 'nov16plus');
  assert.deepEqual(
    pinned.select.children
      .filter((n) => n.tagName === 'OPTION')
      .map((n) => n.value),
    ['s4_today', 's6_shop800', 'nov16plus'],
  );
  pinned.detach();
  // an unpinned panel (the Photo coverage layer) keeps its picker
  assert.notEqual(optionsPanel({}).select.hidden, true);
  for (const bad of ['', 'Not A Model', 'a'.repeat(42), 'cm_s5_XYZ', 5, null]) {
    const p = optionsPanel({ panel: { initialModel: bad } });
    assert.equal(p.select.value, 's4_today', `ignored: ${String(bad)}`);
    assert.equal(
      p.select.children.filter((n) => n.tagName === 'OPTION').length,
      3,
    );
    p.detach();
  }
});

test('open, close and isOpen do what the toggle button does, once', async () => {
  const p = optionsPanel({ list: { builds: [BUILD] } });
  assert.equal(p.detach.isOpen(), false);
  p.detach.open();
  assert.equal(p.detach.isOpen(), true);
  await tick();
  await tick();
  assert.equal(p.layers.length, 1);
  p.detach.open(); // already open: nothing new is loaded
  await tick();
  await tick();
  assert.equal(p.layers.length, 1);
  assert(p.root.find((n) => n.textContent === 'Hide photo coverage'));
  p.detach.close();
  assert.equal(p.detach.isOpen(), false);
  p.detach.close(); // already closed
  assert(p.root.find((n) => n.textContent === 'Show photo coverage'));
  p.detach.open();
  await tick();
  await tick();
  assert.equal(p.layers.length, 2);
  p.detach();
  assert.equal(p.root.children.length, 0);
});

test('setCameras(false) hides the camera tools and redraws the ground only', async () => {
  const p = optionsPanel({ list: { builds: [BUILD] } });
  p.detach.open();
  await tick();
  await tick();
  assert.equal(p.layers.at(-1).show.cameras, true);
  assert.equal(p.layers.at(-1).show.cells, true);
  assert.equal(p.wrapper().hidden, false);
  // Select a photo: the detail tools and the keep buttons are part of the
  // cameras' side of the panel.
  p.layers.at(-1).onPick({ type: 'photo', name: 'p.jpg' });
  await tick();
  await tick();
  assert(p.root.textContent.includes('p.jpg'));
  const redraws = p.layers.length;
  p.detach.setCameras(false);
  await tick();
  await tick();
  const layer = p.layers.at(-1);
  assert.equal(p.layers.length, redraws + 1, 'one redraw');
  assert.deepEqual(layer.show, { cells: true, cameras: false });
  assert.equal(p.wrapper().hidden, true);
  assert.equal(
    p.visible(p.root.find((n) => n.textContent === 'Box select')),
    false,
  );
  assert.equal(
    p.visible(p.root.find((n) => n.textContent === 'Circle select')),
    false,
  );
  assert.equal(
    p.visible(p.root.find((n) => n.textContent === 'Keep selected')),
    false,
  );
  assert.equal(
    p.visible(
      p.root.find((n) => n.getAttribute('aria-label') === 'Keep set name'),
    ),
    false,
  );
  // The status line and the ground legend stay.
  assert.equal(
    p.visible(p.root.find((n) => n.getAttribute('role') === 'status')),
    true,
  );
  assert.equal(
    p.visible(p.root.find((n) => n.textContent.startsWith('Ground: red 0'))),
    true,
  );
  // The selection and its detail went with the cameras.
  assert.equal(p.root.textContent.includes('p.jpg'), false);
  // Back on: one more redraw and the tools return.
  p.detach.setCameras(true);
  await tick();
  await tick();
  assert.deepEqual(p.layers.at(-1).show, { cells: true, cameras: true });
  assert.equal(p.wrapper().hidden, false);
  assert.equal(
    p.visible(p.root.find((n) => n.textContent === 'Box select')),
    true,
  );
  p.detach();
});

test('setCameras while closed is remembered for the next open', async () => {
  const p = optionsPanel();
  p.detach.setCameras(false);
  assert.equal(p.layers.length, 0, 'nothing drawn while closed');
  assert.equal(p.wrapper().hidden, true);
  p.detach.open();
  await tick();
  await tick();
  assert.deepEqual(p.layers.at(-1).show, { cells: true, cameras: false });
  p.detach.setCameras(true);
  await tick();
  await tick();
  assert.deepEqual(p.layers.at(-1).show, { cells: true, cameras: true });
  p.detach();
});

test('the panel tag reaches the coverage layer and the photo view', async () => {
  const nav = {
    name: 'n.jpg',
    placed: true,
    looks_at_ground: true,
    x: 0,
    y: 0,
    z: 30,
    lat: 0,
    lon: 0,
    fwd: [0, 0, -1],
    down: [0, -1, 0],
    hfov: 60,
    vfov: 45,
    thumb: 'thumbs/n.jpg',
    flags: [],
  };
  const p = optionsPanel({ panel: { tag: '-ranch' }, rows: [nav] });
  p.detach.open();
  await tick();
  await tick();
  assert.equal(p.layers.at(-1).tag, '-ranch');
  assert.equal(p.views.length, 0, 'no photo view until a photo is picked');
  p.layers.at(-1).onPick({ type: 'photo', name: 'n.jpg' });
  await tick();
  await tick();
  assert.equal(p.views.length, 1);
  assert.equal(p.views[0].tag, '-ranch');
  p.detach();
});

// --------------------------------------------------------------- capture --
/** What the coverage panels say is on screen, through the capture registry. */
const shownCoverage = () =>
  collectCaptureDescriptions().filter((entry) =>
    entry.source.startsWith('photo-coverage'),
  );

test('the capture describer names the selection and its model', async () => {
  const p = optionsPanel({ panel: { tag: '-ranch' } });
  assert.deepEqual(shownCoverage(), [], 'a closed panel is not on screen');
  p.detach.open();
  await tick();
  await tick();
  assert.deepEqual(shownCoverage(), [], 'open with nothing selected');

  p.layers.at(-1).onPick({ type: 'photo', name: 'p.jpg' });
  await tick();
  const [photo] = shownCoverage();
  assert.equal(photo.title, 'Selected photo');
  assert.equal(photo.text, 'p.jpg (overlay) · model s4_today');
  assert.match(photo.source, /^photo-coverage-ranch-[0-9]+$/);

  // A second panel is a second source: the page can hold both at once.
  const q = optionsPanel();
  q.detach.open();
  await tick();
  await tick();
  q.layers.at(-1).onPick({ type: 'cell', key: 0 });
  await tick();
  const both = shownCoverage();
  assert.equal(both.length, 2);
  assert.equal(new Set(both.map((entry) => entry.source)).size, 2);
  assert.equal(both[1].title, 'Selected cell');
  assert.equal(
    both[1].text,
    'coverage cell 0 · 1 photo sees this cell · model s4_today',
  );

  // Detaching drops that panel's entry and leaves the other one alone.
  p.detach();
  assert.deepEqual(
    shownCoverage().map((entry) => entry.title),
    ['Selected cell'],
  );
  q.detach();
  assert.deepEqual(shownCoverage(), []);
});

// ------------------------------------------------- NAS load failures ------
/** A service that refuses the map itself, naming a server code. */
const refusedLoad = (code) => async (url) => {
  if (url.endsWith('/models')) return ok({ builds: [] });
  return {
    ok: false,
    status: 404,
    json: async () => ({
      error: code,
      message: 'server says /mnt/secret is gone',
    }),
  };
};
const statusLine = (root) =>
  root.find((n) => n.getAttribute('role') === 'status');

test('a NAS-missing map says so in the panel and tells the owning card', async () => {
  for (const [code, text] of [
    ['nas-missing', 'Map data is not on the NAS yet'],
    ['nas-unreachable', 'Map storage is not reachable'],
  ]) {
    const errors = [];
    let loaded = 0;
    const p = optionsPanel({
      panel: {
        fetchImpl: refusedLoad(code),
        onLoadError: (info) => errors.push(info),
        onLoaded: () => (loaded += 1),
      },
    });
    p.detach.open();
    await tick();
    await tick();
    assert.equal(statusLine(p.root).textContent, text, code);
    assert.deepEqual(errors, [{ code }]);
    assert.equal(loaded, 0);
    // The server's own text (a path) is never shown.
    assert(!p.root.textContent.includes('/mnt/'));
    p.detach();
  }
});

test('any other load failure keeps the panel text and reports unavailable', async () => {
  const errors = [];
  const p = optionsPanel({
    panel: {
      fetchImpl: async (url) => {
        if (url.endsWith('/models')) return ok({ builds: [] });
        return { ok: false, status: 500 };
      },
      onLoadError: (info) => errors.push(info),
    },
  });
  p.detach.open();
  await tick();
  await tick();
  assert.equal(statusLine(p.root).textContent, 'Coverage data is unavailable');
  assert.deepEqual(errors, [{ code: 'unavailable' }]);
  p.detach();
});

test('a load that drew calls onLoaded; a draw failure calls onLoadError', async () => {
  const errors = [];
  let loaded = 0;
  const good = optionsPanel({
    panel: {
      onLoadError: (info) => errors.push(info),
      onLoaded: () => (loaded += 1),
    },
  });
  good.detach.open();
  await tick();
  await tick();
  assert.equal(loaded, 1);
  assert.deepEqual(errors, []);
  good.detach();

  const bad = optionsPanel({
    panel: {
      createLayer: async () => {
        throw new Error('three is unhappy');
      },
      onLoadError: (info) => errors.push(info),
      onLoaded: () => (loaded += 1),
    },
  });
  bad.detach.open();
  await tick();
  await tick();
  assert.equal(statusLine(bad.root).textContent, 'Coverage map is unavailable');
  assert.deepEqual(errors, [{ code: 'draw' }]);
  assert.equal(loaded, 1, 'a map that did not draw is not reported as loaded');
  bad.detach();
});

test('a throwing callback never breaks the panel', async () => {
  const p = optionsPanel({
    panel: {
      fetchImpl: refusedLoad('nas-missing'),
      onLoadError: () => {
        throw new Error('broken card');
      },
      onLoaded: () => {
        throw new Error('broken card');
      },
    },
  });
  p.detach.open();
  await tick();
  await tick();
  assert.equal(
    statusLine(p.root).textContent,
    'Map data is not on the NAS yet',
  );
  p.detach();
});

test('a later redraw that succeeds clears the failure it reported', async () => {
  const events = [];
  let attempt = 0;
  const p = optionsPanel({
    panel: {
      createLayer: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('first draw fails');
        return {
          destroy() {},
          heightOf: () => 100,
          screenPoints: () => [],
        };
      },
      onLoadError: (info) => events.push(info.code),
      onLoaded: () => events.push('loaded'),
    },
  });
  p.detach.open();
  await tick();
  await tick();
  assert.deepEqual(events, ['draw']);
  // Any redraw (Undo here) that succeeds tells the card the map is drawn.
  p.root.find((n) => n.textContent === 'Undo').onclick();
  await tick();
  await tick();
  assert.deepEqual(events, ['draw', 'loaded']);
  p.detach();
});

test('a failed draw keeps its status text: the keep sets are not loaded over it', async () => {
  const asked = [];
  const p = optionsPanel({
    panel: {
      createLayer: async () => {
        throw new Error('draw fails');
      },
    },
  });
  // the helper's fetch records every non-list request
  p.detach.open();
  await tick();
  await tick();
  await tick();
  for (const url of p.loads)
    if (url.endsWith('/keepsets.json')) asked.push(url);
  assert.deepEqual(asked, []);
  assert.equal(statusLine(p.root).textContent, 'Coverage map is unavailable');
  p.detach();
});
