import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument } from '../historyUi/fakeDom.mjs';
import {
  BOX_OWNER,
  EDIT_OWNER,
  POLYGON_OWNER,
  attachSplatAreasPanel,
  errorText,
} from './panel.js';
import { SplatAreasError } from './client.js';
import { shapeFromBox, ringAcres } from './geometry.js';

const BOX = { west: -94.96, south: 32.6, east: -94.95, north: 32.61 };
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 4; i += 1) await tick();
};

/** An in-memory stand-in for the server, with the same answers. */
function fakeClient({
  me = { areas: true, user: 'byrdit', admin: false },
} = {}) {
  let n = 0;
  const calls = [];
  const store = new Map();
  const fail = new Map();
  const maybeFail = (op) => {
    const code = fail.get(op);
    if (code) throw new SplatAreasError(code, 400);
  };
  return {
    calls,
    store,
    fail,
    async me() {
      calls.push(['me']);
      maybeFail('me');
      return me;
    },
    async list() {
      calls.push(['list']);
      maybeFail('list');
      return [...store.values()];
    },
    async create(body) {
      calls.push(['create', body]);
      maybeFail('create');
      n += 1;
      const id = `sa_${String(n).padStart(16, '0')}`;
      const area = {
        id,
        name: body.name,
        shape: body.shape,
        acres: Math.round(ringAcres(body.shape.ring) * 100) / 100,
        author: me.user,
        created_at: '2026-11-25T22:00:00.000Z',
        updated_at: '2026-11-25T22:00:00.000Z',
      };
      store.set(id, area);
      return area;
    },
    async update(id, changes) {
      calls.push(['update', id, changes]);
      maybeFail('update');
      const area = { ...store.get(id), ...changes };
      store.set(id, area);
      return area;
    },
    async remove(id) {
      calls.push(['remove', id]);
      maybeFail('remove');
      store.delete(id);
      return true;
    },
  };
}

function fakeTool(kind, made) {
  return (options) => {
    const tool = {
      kind,
      options,
      active: false,
      started: [],
      cancels: [],
      destroyed: false,
      canRemove: false,
      start(arg) {
        this.started.push(arg);
        // As the real tools: a start while active switches, no onActive.
        if (this.active) return true;
        this.active = true;
        options.onActive?.(true);
        return true;
      },
      cancel(reason) {
        if (!this.active) return;
        this.cancels.push(reason);
        this.active = false;
        options.onActive?.(false);
        options.onExit?.(reason);
      },
      isActive() {
        return this.active;
      },
      finish() {
        this.finished = true;
      },
      undo() {
        this.undone = true;
      },
      canRemoveCorner() {
        return this.canRemove;
      },
      removeSelectedCorner() {
        this.removed = true;
      },
      destroy() {
        this.destroyed = true;
      },
    };
    made[kind] = tool;
    return tool;
  };
}

function mount(opts = {}) {
  const doc = fakeDocument();
  const root = doc.createElement('div');
  const client = opts.client ?? fakeClient(opts);
  const made = {};
  const layers = [];
  const makeLayer = () => {
    const layer = {
      shown: [],
      flights: [],
      destroyed: false,
      show(areas, { draft } = {}) {
        this.shown.push({ ids: areas.map((a) => a.id), draft });
      },
      flyTo(ring) {
        this.flights.push(ring);
        return true;
      },
      destroy() {
        this.destroyed = true;
      },
    };
    layers.push(layer);
    return layer;
  };
  const previews = [];
  const makeBoxPreview = () => {
    const p = {
      visible: [],
      changes: 0,
      destroyed: false,
      setVisible(on) {
        this.visible.push(on);
      },
      changed() {
        this.changes += 1;
      },
      destroy() {
        this.destroyed = true;
        return Promise.resolve();
      },
    };
    previews.push(p);
    return p;
  };
  const detach = attachSplatAreasPanel({
    doc,
    makeBoxPreview,
    container: root,
    viewer: { cesium: true },
    sceneViewer: { scene: true },
    client,
    makeLayer,
    makeBoxTool: fakeTool('box', made),
    makePolygonTool: fakeTool('polygon', made),
    makeEditTool: fakeTool('edit', made),
    locale: 'en-US',
  });
  const byText = (text) =>
    root.find((n) => n.tagName === 'BUTTON' && n.textContent === text);
  const lastLayer = () => layers.at(-1);
  return {
    doc,
    root,
    client,
    made,
    layers,
    previews,
    lastLayer,
    detach,
    byText,
  };
}

async function open(m) {
  m.byText('Show build areas').click();
  await settle();
}

async function drawAndSave(m, name) {
  m.byText('Draw box').click();
  m.made.box.options.onBox(BOX);
  const input = m.root.find((n) => n.tagName === 'INPUT' && n.type === 'text');
  if (name !== undefined) input.value = name;
  m.byText('Save area').click();
  await settle();
}

test('no request before the section is opened; it says saving is not a build', async () => {
  const m = mount();
  assert.equal(m.client.calls.length, 0);
  assert.equal(m.layers.length, 0);
  assert(m.root.textContent.includes('Saving an area never starts a build'));
  const controls = m.root.find(
    (n) => n.className === 'gev-splat-areas-controls',
  );
  assert.equal(controls.hidden, true);
  await open(m);
  assert.deepEqual(
    m.client.calls.map((c) => c[0]),
    ['me', 'list'],
  );
  assert.equal(controls.hidden, false);
  assert(m.root.textContent.includes('No build areas saved yet'));
});

test('not signed in: no drawing, a sign-in note, no list request', async () => {
  const m = mount({ me: { areas: false } });
  await open(m);
  assert.deepEqual(
    m.client.calls.map((c) => c[0]),
    ['me'],
  );
  const signIn = m.root.find((n) => n.className === 'gev-splat-areas-signin');
  assert.equal(signIn.hidden, false);
  const drawRow = m.byText('Draw box').parentNode;
  assert.equal(drawRow.hidden, true);
  m.byText('Draw box').click();
  assert.equal(m.made.box, undefined, 'no tool armed');
});

test('box: the drone plan box drag with its own pointer owner, acres live, name, save', async () => {
  const m = mount();
  await open(m);
  m.byText('Draw box').click();
  const box = m.made.box;
  assert.equal(box.options.owner, BOX_OWNER);
  assert.equal(box.options.keepActiveOnInvalid, true);
  assert.equal(box.options.viewer.scene, true, 'the scene object');
  assert.equal(box.active, true);
  // The live readout: the drag preview reports acres on every move.
  let dragged = null;
  const preview = box.options.createPreview({ scene: true }, () => dragged);
  const inner = m.previews.at(-1);
  const live = m.root.find((n) => n.className === 'gev-splat-areas-live');
  preview.setVisible(true);
  dragged = { ...BOX, north: 32.605 };
  preview.changed();
  assert.match(live.textContent, /^12\d acres$/);
  assert.equal(inner.changes, 1);
  preview.setVisible(false);
  assert.equal(live.textContent, '');
  assert.deepEqual(inner.visible, [true, false]);
  await preview.destroy();
  assert.equal(inner.destroyed, true);
  box.options.onActive(false);
  box.options.onBox(BOX);
  const input = m.root.find((n) => n.tagName === 'INPUT' && n.type === 'text');
  assert.equal(input.value, 'Area 1');
  const draft = m.root.find((n) => n.className === 'gev-splat-areas-draft');
  assert.equal(draft.hidden, false);
  assert.match(m.root.textContent, /25\d acres drawn/);
  // The unit is said once (the number goes into the sentence bare).
  assert.doesNotMatch(m.root.textContent, /acres acres/);
  // The draft is drawn on the map, dashed, before it is saved.
  assert.equal(m.lastLayer().shown.at(-1).draft.length, 4);
  input.value = '  North pasture  ';
  m.byText('Save area').click();
  await settle();
  const create = m.client.calls.find((c) => c[0] === 'create');
  assert.equal(create[1].name, 'North pasture');
  assert.deepEqual(create[1].shape, shapeFromBox(BOX));
  // Nothing else is asked of the server: saving is not a build.
  assert.deepEqual(
    m.client.calls.map((c) => c[0]),
    ['me', 'list', 'create'],
  );
  assert.equal(draft.hidden, true);
  assert(m.root.textContent.includes('Saved North pasture'));
  const row = m.root.find((n) => n.className === 'gev-splat-areas-item');
  assert(row.textContent.includes('North pasture'));
  assert(row.textContent.includes('acres'));
  assert(row.textContent.includes('byrdit'));
  assert(row.textContent.includes('2026'));
  assert.deepEqual(m.lastLayer().shown.at(-1).ids, [
    row.getAttribute('data-area-id'),
  ]);
  assert.equal(m.lastLayer().shown.at(-1).draft, null);
});

test('an empty name falls back to the default; a second area gets Area 2', async () => {
  const m = mount();
  await open(m);
  await drawAndSave(m, '   ');
  await drawAndSave(m);
  const names = m.client.calls
    .filter((c) => c[0] === 'create')
    .map((c) => c[1].name);
  assert.deepEqual(names, ['Area 1', 'Area 2']);
});

test('free shape: polygon tool with its own owner, live acres from the ring, Finish/Undo', async () => {
  const m = mount();
  await open(m);
  m.byText('Draw shape').click();
  const poly = m.made.polygon;
  assert.equal(poly.options.owner, POLYGON_OWNER);
  assert.equal(poly.options.reportRing, true);
  assert.equal(poly.options.viewer.cesium, true, 'the Cesium viewer');
  const finish = m.byText('Finish shape');
  assert.equal(finish.parentNode.hidden, false);
  const ring = shapeFromBox(BOX).ring;
  poly.options.onChange({ count: 2, canFinish: false, ring: ring.slice(0, 2) });
  const live = m.root.find((n) => n.className === 'gev-splat-areas-live');
  assert.equal(live.textContent, '');
  assert.equal(finish.disabled, true);
  poly.options.onChange({ count: 3, canFinish: true, ring: ring.slice(0, 3) });
  assert.match(live.textContent, /^12\d acres$/);
  assert.equal(finish.disabled, false);
  assert.equal(m.lastLayer().shown.at(-1).draft.length, 3);
  finish.click();
  assert.equal(poly.finished, true);
  m.byText('Undo corner').click();
  assert.equal(poly.undone, true);
  assert.equal(poly.options.onRing(ring), true);
  poly.options.onActive(false);
  assert.equal(live.textContent, '');
  m.byText('Save area').click();
  await settle();
  const create = m.client.calls.find((c) => c[0] === 'create');
  assert.equal(create[1].shape.kind, 'polygon');
  assert.equal(create[1].shape.ring.length, 4);
});

test('a free shape over the side limits (or too small) is refused and drawing goes on', async () => {
  const m = mount();
  await open(m);
  m.byText('Draw shape').click();
  const huge = [
    { lon: -95, lat: 32 },
    { lon: -94, lat: 32 },
    { lon: -94, lat: 33 },
  ];
  assert.equal(m.made.polygon.options.onRing(huge), false);
  assert(m.root.textContent.includes('3 km a side at most'));
  const speck = [
    { lon: -95, lat: 32 },
    { lon: -94.99999, lat: 32 },
    { lon: -94.99999, lat: 32.00001 },
  ];
  assert.equal(m.made.polygon.options.onRing(speck), false);
  assert(m.root.textContent.includes('The area is too small'));
  const draft = m.root.find((n) => n.className === 'gev-splat-areas-draft');
  assert.equal(draft.hidden, true);
});

test('starting one tool stops the other; Cancel stops drawing', async () => {
  const m = mount();
  await open(m);
  m.byText('Draw box').click();
  m.byText('Draw shape').click();
  assert.equal(m.made.box.active, false);
  assert.deepEqual(m.made.box.cancels, ['switch']);
  assert.equal(m.made.polygon.active, true);
  m.byText('Cancel').click();
  assert.equal(m.made.polygon.active, false);
  assert.equal(m.byText('Finish shape').parentNode.hidden, true);
});

test('closing the section drops the draft and any open question', async () => {
  const m = mount();
  await open(m);
  await drawAndSave(m, 'One');
  m.byText('Delete').click();
  m.byText('Draw box').click();
  m.made.box.options.onBox(BOX);
  m.byText('Hide build areas').click();
  await open(m);
  assert.equal(
    m.root.find((n) => n.className === 'gev-splat-areas-draft').hidden,
    true,
  );
  assert.equal(m.byText('Yes, delete'), null);
  assert.equal(m.client.calls.filter((c) => c[0] === 'create').length, 1);
});

test('discard drops the draft without a request', async () => {
  const m = mount();
  await open(m);
  m.byText('Draw box').click();
  m.made.box.options.onBox(BOX);
  m.byText('Discard').click();
  assert.equal(
    m.root.find((n) => n.className === 'gev-splat-areas-draft').hidden,
    true,
  );
  assert.equal(m.client.calls.filter((c) => c[0] === 'create').length, 0);
  assert.equal(m.lastLayer().shown.at(-1).draft, null);
});

test('show/hide, fly to, rename, delete with confirm', async () => {
  const m = mount();
  await open(m);
  await drawAndSave(m, 'One');
  const id = [...m.client.store.keys()][0];
  const row = () => m.root.find((n) => n.className === 'gev-splat-areas-item');
  // hide on the map
  const check = row().find((n) => n.type === 'checkbox');
  assert.equal(check.checked, true);
  check.checked = false;
  check.dispatch('change');
  assert.deepEqual(m.lastLayer().shown.at(-1).ids, []);
  // fly to shows it again
  m.byText('Fly to').click();
  assert.deepEqual(m.lastLayer().shown.at(-1).ids, [id]);
  assert.equal(m.lastLayer().flights.length, 1);
  // rename
  m.byText('Rename').click();
  const input = row().find((n) => n.tagName === 'INPUT' && n.type === 'text');
  assert.equal(input.value, 'One');
  input.value = 'Two';
  m.byText('Save').click();
  await settle();
  assert.deepEqual(m.client.calls.at(-1), ['update', id, { name: 'Two' }]);
  assert(row().textContent.includes('Two'));
  // delete needs a confirm; Keep backs out
  m.byText('Delete').click();
  assert(row().textContent.includes('Delete Two?'));
  m.byText('Keep').click();
  assert.equal(m.byText('Yes, delete'), null);
  assert.equal(m.client.calls.filter((c) => c[0] === 'remove').length, 0);
  m.byText('Delete').click();
  m.byText('Yes, delete').click();
  await settle();
  assert.deepEqual(m.client.calls.at(-1), ['remove', id]);
  assert.equal(row(), null);
  assert(m.root.textContent.includes('No build areas saved yet'));
});

test('edit corners: the drone plan corner tool, saved shape, revert on failure', async () => {
  // (the real corner tool's rejections arrive as catalog keys; see below)
  const m = mount();
  await open(m);
  await drawAndSave(m, 'One');
  const id = [...m.client.store.keys()][0];
  m.byText('Edit corners').click();
  const edit = m.made.edit;
  assert.equal(edit.options.owner, EDIT_OWNER);
  assert.equal(edit.started[0].kind, 'rect');
  assert.equal(edit.started[0].id, id);
  // the edited area is drawn by the tool, not twice
  assert.deepEqual(m.lastLayer().shown.at(-1).ids, []);
  const editRow = m.byText('Done editing').parentNode;
  assert.equal(editRow.hidden, false);
  const bigger = { ...BOX, north: 32.62 };
  assert.equal(edit.options.onCommit(id, { kind: 'rect', box: bigger }), true);
  await settle();
  const update = m.client.calls.at(-1);
  assert.equal(update[0], 'update');
  assert.deepEqual(update[2].shape, shapeFromBox(bigger));
  // a failed save puts the stored shape back in the tool
  m.client.fail.set('update', 'forbidden');
  const evenBigger = { ...BOX, north: 32.63 };
  edit.options.onCommit(id, { kind: 'rect', box: evenBigger });
  await settle();
  assert(m.root.textContent.includes('Only the person who saved'));
  assert.equal(edit.started.length, 2);
  assert.equal(edit.started[1].box.north, 32.62);
  m.client.fail.delete('update');
  // While a reshape is being saved, another one is refused, not raced.
  let release;
  const realUpdate = m.client.update;
  m.client.update = (...args) =>
    new Promise((resolve) => {
      release = () => resolve(realUpdate.apply(m.client, args));
    });
  assert.equal(edit.options.onCommit(id, { kind: 'rect', box: bigger }), true);
  assert.equal(
    edit.options.onCommit(id, { kind: 'rect', box: evenBigger }),
    false,
  );
  release();
  await settle();
  m.client.update = realUpdate;
  assert.equal(edit.options.onCommit(id, { kind: 'rect', box: bigger }), true);
  await settle();
  // Remove corner follows the tool's selection
  const remove = m.byText('Remove corner');
  assert.equal(remove.disabled, true);
  edit.canRemove = true;
  edit.options.onChange({});
  assert.equal(remove.disabled, false);
  remove.click();
  assert.equal(edit.removed, true);
  // The corner tool's own refusals are translated before they are shown.
  edit.options.onReject(
    'A polygon needs at least 3 corners',
    'too-few-corners',
  );
  assert(m.root.textContent.includes('A polygon needs at least 3 corners'));
  // The editor's flying-worded size limits are said as build-area limits.
  edit.options.onReject(
    'Box is too big to fly (3 km a side at most)',
    'too-large',
  );
  assert(m.root.textContent.includes('too big for a build area'));
  assert(!m.root.textContent.includes('to fly'));
  edit.options.onReject('Drag a bigger box', 'degenerate');
  assert(m.root.textContent.includes('The area is too small'));
  m.byText('Done editing').click();
  assert.equal(edit.active, false);
  assert.equal(editRow.hidden, true);
  assert.deepEqual(m.lastLayer().shown.at(-1).ids, [id]);
});

test("someone else's area is read-only; the admin may change it", async () => {
  const client = fakeClient({ me: { areas: true, user: 'pat', admin: false } });
  client.store.set('sa_00000000000000aa', {
    id: 'sa_00000000000000aa',
    name: 'Theirs',
    shape: shapeFromBox(BOX),
    acres: 232,
    author: 'byrdit',
    created_at: '2026-11-25T22:00:00.000Z',
  });
  const m = mount({ client });
  await open(m);
  assert.ok(m.byText('Fly to'));
  assert.equal(m.byText('Rename'), null);
  assert.equal(m.byText('Edit corners'), null);
  assert.equal(m.byText('Delete'), null);
  const admin = fakeClient({
    me: { areas: true, user: 'byrdit2', admin: true },
  });
  admin.store.set(
    'sa_00000000000000aa',
    client.store.get('sa_00000000000000aa'),
  );
  const a = mount({ client: admin });
  await open(a);
  assert.ok(a.byText('Delete'));
});

test('a failed save keeps the draft and says why', async () => {
  const m = mount();
  await open(m);
  m.client.fail.set('create', 'too-many');
  await drawAndSave(m, 'X');
  assert(m.root.textContent.includes('Too many build areas'));
  assert.equal(
    m.root.find((n) => n.className === 'gev-splat-areas-draft').hidden,
    false,
  );
});

test('a load failure is reported; hide stops tools and drops the layer; detach cleans up', async () => {
  const m = mount();
  m.client.fail.set('list', 'offline');
  await open(m);
  assert(m.root.textContent.includes('The build areas could not be loaded'));
  m.client.fail.delete('list');
  m.byText('Hide build areas').click();
  await open(m);
  m.byText('Draw box').click();
  const layer = m.lastLayer();
  m.byText('Hide build areas').click();
  assert.equal(m.made.box.active, false);
  assert.equal(layer.destroyed, true);
  m.detach();
  assert.equal(m.made.box.destroyed, true);
  assert.equal(m.root.children.length, 0);
});

test('errorText covers every server code with a plain sentence', () => {
  for (const code of [
    'no-identity',
    'forbidden',
    'too-small',
    'too-large',
    'too-many',
    'not-found',
    'offline',
    'whatever',
  ]) {
    const text = errorText(code);
    assert.equal(typeof text, 'string');
    assert(text.length > 10, code);
  }
});
