// The SITE DESIGN card, built in script against the DOM doubles the drone plan
// tests use: the flag is off unless the page carries the server's meta tag,
// the library and the buildings layer are fakes, and nothing here draws.
import assert from 'node:assert/strict';
import test from 'node:test';
import { initSiteDesign } from './panel.js';

// ---------------------------------------------------------------- DOM stub --
class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.style = {};
    this._text = '';
    this._class = new Set();
    const classes = this._class;
    this.classList = {
      add: (...n) => n.forEach((x) => classes.add(x)),
      remove: (...n) => n.forEach((x) => classes.delete(x)),
      contains: (n) => classes.has(n),
      toggle: (n, on) =>
        (on ?? !classes.has(n)) ? classes.add(n) : classes.delete(n),
    };
  }
  get className() {
    return [...this._class].join(' ');
  }
  set className(v) {
    this._class = new Set(String(v).split(/\s+/).filter(Boolean));
    const classes = this._class;
    this.classList.contains = (n) => classes.has(n);
    this.classList.add = (...n) => n.forEach((x) => classes.add(x));
    this.classList.remove = (...n) => n.forEach((x) => classes.delete(x));
  }
  get options() {
    return this.children.filter((c) => c.tagName === 'OPTION');
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? '');
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === 'class') this.className = v;
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  append(...nodes) {
    for (const n of nodes) {
      n.parentNode?.children.splice(n.parentNode.children.indexOf(n), 1);
      n.parentNode = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }
  addEventListener(type, fn) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type, fn) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((f) => f !== fn),
    );
  }
  dispatch(type, ev = {}) {
    for (const fn of this.listeners.get(type) ?? [])
      fn({ target: this, ...ev });
  }
  click() {
    if (!this.disabled) this.dispatch('click');
  }
  querySelector(selector) {
    return all(this, (node) => selectorOf(node) === selector)[0] ?? null;
  }
}

const all = (node, pred, out = []) => {
  if (pred(node)) out.push(node);
  node.children.forEach((c) => all(c, pred, out));
  return out;
};
const hasClass = (node, name) => node.classList?.contains?.(name) ?? false;
const selectorOf = (node) =>
  hasClass(node, 'panel-collapse-btn')
    ? '.panel-collapse-btn'
    : hasClass(node, 'gev-sd-designs')
      ? '.gev-sd-designs'
      : null;
const find = (root, name) =>
  all(root, (node) => hasClass(node, name))[0] ?? null;
const findAll = (root, name) => all(root, (node) => hasClass(node, name));

/** A page with the card; `flag` adds the server's meta tag. */
function makeDoc({ flag = true } = {}) {
  const panel = new El('div');
  panel.classList.add('collapsed');
  const body = new El('div');
  body.className = 'gev-sd-body';
  const entry = new El('button');
  entry.classList.add('panel-collapse-btn');
  entry.addEventListener('click', () => panel.classList.toggle('collapsed'));
  panel.querySelector = (selector) =>
    selector === '.panel-collapse-btn' ? entry : null;
  const meta = new El('meta');
  meta.setAttribute('content', '1');
  const byId = new Map([
    ['site-design-panel', panel],
    ['site-design-panel-body', body],
  ]);
  const doc = {
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => new El(tag),
    querySelector: (selector) =>
      selector === 'meta[name="gev-site-design"]' ? (flag ? meta : null) : null,
    body: new El('body'),
  };
  return { panel, body, entry, doc };
}

// --------------------------------------------------------------- fakes ----
const SETTINGS = {
  version: 1,
  units: 'ft',
  cameraDefaults: { model: 'g5-bullet', mountHeightFt: 12, tiltDeg: 30 },
  cameraLimits: { minMountHeightFt: 1, maxMountHeightFt: 100 },
  buildingDefaults: {
    wallHeightFt: 16,
    wallType: 'Metal',
    wallTypes: ['Metal', 'Wood'],
  },
  targetHeightFt: 0,
  maxRangeFt: 300,
  rayStepDeg: 1,
  snapDistanceFt: 6,
  snapOffsetFt: 0.5,
  mountWallToleranceFt: 1.5,
  handlePx: 16,
  pull: { maxSpanFt: 2000, maxBuildings: 200 },
  bands: [
    { id: 'identification', label: 'Identification', pxPerFt: 76 },
    { id: 'recognition', label: 'Recognition', pxPerFt: 38 },
    { id: 'detection', label: 'Detection', pxPerFt: 7.6 },
  ],
  bandsEstimated: true,
  bandsSource: 'Estimated from IEC 62676-4 pixel densities.',
};
const CAMERAS = {
  version: 1,
  models: [
    {
      id: 'g5-bullet',
      name: 'G5 Bullet',
      resolution: { width: 2688, height: 1512 },
      fov: { wide: { h: 84.4, v: 45.4 } },
      irRangeM: 9,
      source: 'https://techspecs.ui.com/unifi/physical-security/uvc-g5-bullet',
    },
  ],
};

function makeClient({ library = true, designs = [], saved = null } = {}) {
  const calls = [];
  return {
    calls,
    async config() {
      calls.push(['config']);
      return { settings: SETTINGS, cameras: CAMERAS };
    },
    async me() {
      calls.push(['me']);
      return library ? { library: true, user: 'owner' } : { library: false };
    },
    async list() {
      calls.push(['list']);
      return { designs };
    },
    async create(name, design) {
      calls.push(['create', name, design]);
      return { meta: { id: 'd1', name } };
    },
    async open(id) {
      calls.push(['open', id]);
      return { meta: { id }, design: saved };
    },
    async save(id, design, name) {
      calls.push(['save', id, name, design]);
      return { meta: { id, name } };
    },
    async remove(id) {
      calls.push(['remove', id]);
      return { meta: { id } };
    },
    async buildings(box) {
      calls.push(['buildings', box]);
      return { version: 1, truncated: false, buildings: [] };
    },
  };
}

function makeLayer() {
  const renders = [];
  return {
    renders,
    render(arg) {
      renders.push(arg);
    },
    handles: () => [],
    clear() {},
    destroy() {},
  };
}

function makeTools() {
  const modes = [];
  return {
    modes,
    options: null,
    setMode(mode) {
      modes.push(mode);
    },
    mode: () => modes.at(-1) ?? 'idle',
    destroy() {},
  };
}

function start({
  flag = true,
  library = true,
  designs = [],
  saved = null,
  client: givenClient = null,
  tools: givenTools = null,
} = {}) {
  const page = makeDoc({ flag });
  const client = givenClient ?? makeClient({ library, designs, saved });
  const layer = makeLayer();
  const tools = givenTools ?? makeTools();
  const ground = async (points) => points.map(() => 100);
  const handle = initSiteDesign({
    viewer: { scene: {}, camera: {} },
    doc: page.doc,
    client,
    layer,
    tools,
    groundLookup: ground,
    settings: SETTINGS,
    cameras: CAMERAS,
  });
  return { ...page, client, layer, tools, handle };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A client whose answers can be held open, to race them against the panel. */
function heldClient({ designs = [], saved = null, library = true } = {}) {
  const inner = makeClient({ designs, saved, library });
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return {
    ...inner,
    calls: inner.calls,
    release: () => release(),
    async create(name, design) {
      inner.calls.push(['create', name, design]);
      await gate;
      return { meta: { id: 'd1', name } };
    },
    async open(id) {
      inner.calls.push(['open', id]);
      await gate;
      return { meta: { id }, design: saved };
    },
  };
}

// ------------------------------------------------------------------ tests --
test('the flag off is no card: no DOM, no request, no handle', () => {
  let looked = 0;
  const doc = {
    getElementById() {
      looked += 1;
      return null;
    },
    createElement: (tag) => new El(tag),
    querySelector: () => null,
  };
  const client = makeClient();
  const handle = initSiteDesign({ viewer: { scene: {} }, doc, client });
  assert.equal(handle, null);
  assert.equal(looked, 0, 'the document is not read at all');
  assert.deepEqual(client.calls, [], 'nothing fetches');
});

test('a page without the card answers null even with the flag on', () => {
  const { doc } = makeDoc();
  doc.getElementById = () => null;
  assert.equal(
    initSiteDesign({ viewer: { scene: {} }, doc, client: makeClient() }),
    null,
  );
});

test('the card starts on its launcher and fetches only once expanded', async () => {
  const { client, body, handle, entry, panel } = start({
    designs: [{ id: 'd1', name: 'Depot' }],
  });
  assert.ok(handle);
  assert.equal(body.children.length, 0, 'collapsed: nothing built');
  assert.deepEqual(client.calls, [], 'collapsed: nothing fetched');
  // The rail's own button flips the class; the panel follows it.
  entry.click();
  assert.ok(panel.classList.contains('collapsed') === false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(client.calls[0][0], 'me');
  assert.ok(find(body, 'gev-sd-status'), 'the status line exists');
  assert.ok(find(body, 'gev-sd-save'), 'the design row exists');
  assert.equal(
    findAll(body, 'gev-sd-check-input').length,
    4,
    'four SHOW boxes',
  );
  assert.ok(find(body, 'gev-sd-buildings'));
  assert.ok(find(body, 'gev-sd-cameras'));
});

test('two placed cameras are named G5 Bullet and G5 Bullet 2', async () => {
  const { handle, body } = start();
  handle.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  handle.on.place({ lon: -97.1, lat: 32.5 });
  handle.on.place({ lon: -97.2, lat: 32.6 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const design = handle.getDesign();
  assert.deepEqual(
    design.cameras.map((camera) => camera.name),
    ['G5 Bullet', 'G5 Bullet 2'],
  );
  assert.deepEqual(design.anchor, { lon: -97.1, lat: 32.5 });
  // The first camera's ground comes from the look-up, not the map tiles.
  assert.equal(design.cameras[0].groundM, 100);
  assert.equal(findAll(body, 'gev-sd-pick-camera').length, 2);
});

test('save creates the first time and saves the same design after', async () => {
  const { client, handle } = start();
  handle.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  handle.on.place({ lon: -97.1, lat: 32.5 });
  await handle.save();
  assert.deepEqual(
    client.calls.filter(([name]) => name === 'create').length,
    1,
  );
  assert.equal(handle.getDesign().id, 'd1');
  await handle.save();
  const saves = client.calls.filter(([name]) => name === 'save');
  assert.equal(saves.length, 1);
  assert.equal(saves[0][1], 'd1');
});

test('open restores a saved design from the library', async () => {
  const saved = {
    schema: 1,
    kind: 'gev-site-design',
    name: 'Depot',
    units: 'm',
    anchor: { lon: -97.1, lat: 32.5 },
    buildings: [],
    cameras: [
      {
        id: 'c1',
        model: 'g5-bullet',
        name: 'North gate',
        lon: -97.1,
        lat: 32.5,
        mountHeightM: 4,
        headingDeg: 90,
        tiltDeg: 30,
        zoom: 0,
        groundM: null,
      },
    ],
    view: { coverage: true, bands: true, volumes: false, names: true },
  };
  const { handle, body, client } = start({
    designs: [{ id: 'd1', name: 'Depot' }],
    saved,
  });
  handle.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const list = find(body, 'gev-sd-designs');
  assert.equal(list.options.length, 1, 'the saved design is listed');
  list.value = 'd1';
  await handle.openDesign();
  assert.deepEqual(
    client.calls.filter(([name]) => name === 'open'),
    [['open', 'd1']],
  );
  const design = handle.getDesign();
  assert.equal(design.name, 'Depot');
  assert.equal(design.units, 'm');
  assert.deepEqual(
    design.cameras.map((camera) => camera.name),
    ['North gate'],
  );
  assert.equal(design.view.volumes, false);
});

test('the SHOW boxes flow to design.view and the layer', async () => {
  const { handle, body, layer } = start();
  handle.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  handle.setView('names', false);
  assert.equal(handle.getDesign().view.names, false);
  assert.equal(layer.renders.at(-1).design.view.names, false);
  // A click on the box does the same through the panel's own handler.
  const box = findAll(body, 'gev-sd-check-input').find(
    (node) => node.getAttribute('data-view') === 'bands',
  );
  box.checked = false;
  box.dispatch('change');
  assert.equal(handle.getDesign().view.bands, false);
});

test('a library that is off says so and disables saving', async () => {
  const { handle, body } = start({ library: false });
  handle.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const save = find(body, 'gev-sd-save');
  assert.equal(save.disabled, true);
  assert.equal(find(body, 'gev-sd-open').disabled, true);
  const note = find(body, 'gev-sd-signin');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /Sign in/);
  // Designing still works.
  handle.on.place({ lon: -97.1, lat: 32.5 });
  assert.equal(handle.getDesign().cameras.length, 1);
});

test('destroy tears the card down', async () => {
  const { handle, body, panel } = start();
  handle.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  handle.destroy();
  assert.equal(body.children.length, 0);
  // A collapse after teardown changes nothing.
  panel.classList.remove('collapsed');
  assert.equal(body.children.length, 0);
});

/** A design whose buildings and cameras were saved before ground was known. */
const UNGROUNDED = {
  schema: 1,
  kind: 'gev-site-design',
  name: 'High ground',
  units: 'm',
  anchor: { lon: -97.1, lat: 32.5 },
  buildings: [
    {
      id: 'b1',
      ring: [
        { lon: -97.1, lat: 32.5 },
        { lon: -97.1002, lat: 32.5 },
        { lon: -97.1002, lat: 32.5002 },
      ],
      wallHeightM: 3,
      wallType: 'metal',
      origin: 'drawn',
      groundM: null,
    },
  ],
  cameras: [
    {
      id: 'c1',
      model: 'g5-bullet',
      name: 'North gate',
      lon: -97.1,
      lat: 32.5,
      mountHeightM: 4,
      headingDeg: 0,
      tiltDeg: 10,
      zoom: 0,
      groundM: null,
    },
  ],
  view: { coverage: true, bands: true, volumes: true, names: true },
};

test('a design without ground heights is placed on the terrain, not the ellipsoid', async () => {
  // A design drawn before the lookup existed, or one opened from the library,
  // carries groundM null. Drawn at null the whole plan sits at the ellipsoid —
  // 800 m under ground in most places — and nothing is visible on the globe.
  const { handle, layer } = start({ designs: [], saved: UNGROUNDED });
  handle.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(handle.setDesign(UNGROUNDED), true);
  // The stub lookup answers 100 m for every point, one microtask later.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const design = handle.getDesign();
  assert.equal(
    design.buildings[0].groundM,
    100,
    'the footprint sits on the terrain',
  );
  assert.equal(
    design.cameras[0].groundM,
    100,
    'the camera sits on the terrain',
  );
  assert.equal(
    layer.renders.at(-1).design.buildings[0].groundM,
    100,
    'the layer is redrawn at that height',
  );
});

test('a building can be selected from the card, which is what gives it corners', async () => {
  const { handle, body, layer } = start({ designs: [], saved: UNGROUNDED });
  handle.open();
  await new Promise((resolve) => setTimeout(resolve, 0));
  handle.setDesign(UNGROUNDED);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(handle.selected(), null, 'nothing is selected on open');
  const pick = find(body, 'gev-sd-pick-building');
  assert.ok(pick, 'each building row carries a select button');
  pick.click();
  assert.deepEqual(handle.selected(), { kind: 'building', id: 'b1' });
  assert.equal(
    layer.renders.at(-1).selected?.id,
    'b1',
    'the layer is told which building to draw corner handles for',
  );
  const row = find(body, 'gev-sd-item');
  assert.equal(row.getAttribute('data-selected'), 'true');
});

// ------------------------------------------- races, confirms, limits ----

const DEPOT = {
  schema: 1,
  kind: 'gev-site-design',
  name: 'Depot',
  units: 'ft',
  anchor: { lon: -97.1, lat: 32.5 },
  buildings: [],
  cameras: [
    {
      id: 'c1',
      model: 'g5-bullet',
      name: 'North gate',
      lon: -97.1,
      lat: 32.5,
      mountHeightM: 4,
      headingDeg: 0,
      tiltDeg: 10,
      zoom: 0,
      groundM: 100,
    },
  ],
  view: { coverage: true, bands: true, volumes: true, names: true },
};

test('a save that lands after New does not touch the new design', async () => {
  const client = heldClient({ designs: [{ id: 'd1', name: 'Depot' }] });
  const { handle } = start({ client });
  handle.open();
  await tick();
  handle.on.place({ lon: -97.1, lat: 32.5 });
  const saved = handle.getDesign();
  const saving = handle.save();
  // New arrives while the create is in flight: two clicks, it is dirty.
  handle.newDesign();
  handle.newDesign();
  const fresh = handle.getDesign();
  assert.notEqual(fresh, saved, 'a new design is on screen');
  client.release();
  await saving;
  assert.ok(!fresh.id, 'the blank design did not inherit the saved id');
  assert.ok(!saved.id, 'the saved design kept its own identity');
  assert.equal(
    handle.getDesign(),
    fresh,
    'the new design is still the open one',
  );
  assert.equal(
    client.calls.filter(([name]) => name === 'list').length,
    2,
    'the list is refreshed after the save whatever is on screen',
  );
});

test('an open that lands against a different design is discarded', async () => {
  const client = heldClient({
    designs: [{ id: 'd1', name: 'Depot' }],
    saved: DEPOT,
  });
  const { handle, body } = start({ client });
  handle.open();
  await tick();
  const list = find(body, 'gev-sd-designs');
  list.value = 'd1';
  const opening = handle.openDesign();
  handle.setDesign({
    ...DEPOT,
    name: 'Yard',
    cameras: [],
    id: undefined,
  });
  client.release();
  await opening;
  assert.equal(handle.getDesign().name, 'Yard', 'the newer design survives');
});

test('a delete confirm is for one design: picking another one drops it', async () => {
  const designs = [
    { id: 'd1', name: 'Depot' },
    { id: 'd2', name: 'Yard' },
  ];
  const { handle, body, client } = start({ designs });
  handle.open();
  await tick();
  const list = find(body, 'gev-sd-designs');
  list.value = 'd1';
  await handle.deleteDesign();
  assert.deepEqual(
    client.calls.filter(([name]) => name === 'remove'),
    [],
    'the first click only asks',
  );
  // Choose another design: the pending "delete" no longer means anything.
  list.value = 'd2';
  list.dispatch('change');
  await handle.deleteDesign();
  assert.deepEqual(
    client.calls.filter(([name]) => name === 'remove'),
    [],
    'delete d2 asks again rather than using the d1 confirmation',
  );
  await handle.deleteDesign();
  assert.deepEqual(
    client.calls.filter(([name]) => name === 'remove'),
    [['remove', 'd2']],
  );
});

test('a pointer another tool holds is refused, and the card says why', async () => {
  const refused = [];
  const tools = {
    setMode(mode) {
      refused.push(mode);
      return false;
    },
    mode: () => 'idle',
    destroy() {},
  };
  const { handle, body } = start({ tools });
  handle.open();
  await tick();
  find(body, 'gev-sd-place').click();
  assert.equal(handle.mode(), 'idle', 'the panel did not claim a mode it lost');
  assert.match(find(body, 'gev-sd-status').textContent, /another tool/i);
  assert.ok(refused.includes('place'), 'the tool was asked');
});

test('the pointer tool ending a mode on its own moves the card with it', async () => {
  const { handle, body } = start();
  handle.open();
  await tick();
  find(body, 'gev-sd-place').click();
  assert.equal(handle.mode(), 'place');
  // Escape in the tool: the card must stop saying "Cancel".
  handle.on.mode('idle', 'escape');
  assert.equal(handle.mode(), 'idle');
  assert.match(find(body, 'gev-sd-status').textContent, /cancel/i);
  assert.equal(find(body, 'gev-sd-place').textContent, 'Place camera');
});

test('a typed mount height is held to the settings limits', async () => {
  const { handle, body } = start({ saved: DEPOT });
  handle.open();
  await tick();
  handle.setDesign(DEPOT);
  await tick();
  find(body, 'gev-sd-pick-camera').click();
  const editor = find(body, 'gev-sd-editor');
  const mount = findAll(editor, 'gev-sd-number')[0];
  assert.ok(mount, 'the editor has a mount height field');
  const camera = handle.getDesign().cameras[0];
  // 10 000 ft is past maxMountHeightFt (100 ft): clamped, and shown so.
  mount.value = '10000';
  mount.dispatch('change');
  assert.equal(mount.value, '100', 'the field shows the height that was taken');
  assert.ok(
    Math.abs(camera.mountHeightM - 30.48) < 0.01,
    'the camera is at 100 ft',
  );
  // Zero and below are not a camera: refused, and the field is put back.
  mount.value = '0';
  mount.dispatch('change');
  assert.ok(
    Math.abs(camera.mountHeightM - 30.48) < 0.01,
    'the height is unchanged',
  );
  assert.match(find(body, 'gev-sd-status').textContent, /more than zero/i);
});

test('after the zoom slider, picking another camera fills the editor with it', async () => {
  const fov = CAMERAS.models[0].fov;
  fov.tele = { h: 30, v: 17 };
  try {
    const { handle, body } = start();
    handle.open();
    await tick();
    handle.on.place({ lon: -97.1, lat: 32.5 });
    handle.on.place({ lon: -97.2, lat: 32.6 });
    await tick();
    const [first, second] = handle.getDesign().cameras;
    handle.on.select({ kind: 'camera', id: first.id });
    const [zoom] = findAll(body, 'gev-sd-zoom');
    zoom.value = '0.5';
    zoom.dispatch('input');
    handle.on.select({ kind: 'camera', id: second.id });
    const [name] = findAll(body, 'gev-sd-camera-name');
    assert.equal(name.value, 'G5 Bullet 2');
  } finally {
    delete fov.tele;
  }
});

test('an edit made while a save is in flight keeps the design unsaved', async () => {
  const client = heldClient();
  const { handle } = start({ client });
  handle.open();
  await tick();
  handle.on.place({ lon: -97.1, lat: 32.5 });
  const design = handle.getDesign();
  const saving = handle.save();
  handle.on.place({ lon: -97.2, lat: 32.6 });
  client.release();
  await saving;
  // Unsaved, so New asks first: one call leaves the design on screen.
  handle.newDesign();
  assert.equal(handle.getDesign(), design);
});

test('a dragged camera gets the ground under its new spot', async () => {
  let height = 100;
  const page = makeDoc();
  const handle = initSiteDesign({
    viewer: { scene: {}, camera: {} },
    doc: page.doc,
    client: makeClient(),
    layer: makeLayer(),
    tools: makeTools(),
    groundLookup: async (points) => points.map(() => height),
    settings: SETTINGS,
    cameras: CAMERAS,
  });
  handle.open();
  await tick();
  handle.on.place({ lon: -97.1, lat: 32.5 });
  await tick();
  const design = handle.getDesign();
  height = 140;
  handle.on.dragCamera(design.cameras[0].id, { lon: -97.2, lat: 32.6 });
  handle.on.dragEnd();
  await tick();
  assert.equal(design.cameras[0].groundM, 140);
});
