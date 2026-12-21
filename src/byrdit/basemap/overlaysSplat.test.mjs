import test from 'node:test';
import assert from 'node:assert/strict';
import { composeOverlays, resolveOdm3dFile } from './overlaysProxy.js';
import { normalizeOverlays } from './overlaysConfig.js';
import { createOverlaysPanel } from './overlaysPanel.js';
import { stackOrder } from './overlays.js';

/**
 * Gaussian-splat 3D layers: the manifest's `splat` fact survives the proxy
 * and the browser validator, stays absent on ODM meshes, and the panel builds
 * no canopy or opacity controls for it.
 */

const SPLAT = {
  id: 'odm-3d-splat001',
  name: 'Example Ranch splat',
  kind: 'overlay-3d',
  format: '3dtiles',
  archive: 'odm3d/odm-3d-splat001',
  phone_archive: 'odm3d/odm-3d-splat001-phone',
  bounds: [-95.6545, 32.6896, -95.6511, 32.6918],
  ground_m: 112,
  status: 'live-data',
  splat: true,
};
const ODM = {
  ...SPLAT,
  id: 'odm-3d-9be42b4f',
  name: 'Example Ranch shop area 3D',
  archive: 'odm3d/odm-3d-9be42b4f',
  phone_archive: undefined,
  canopy_options_ft: [90, 120],
  canopy_default_ft: 90,
  splat: undefined,
};

test('composeOverlays: splat is true only when the manifest says so; ODM model keeps its exact shape', () => {
  const { browser } = composeOverlays({ layers: [SPLAT, ODM] });
  const splat = browser.layers.find((l) => l.id === SPLAT.id);
  const odm = browser.layers.find((l) => l.id === ODM.id);
  assert.equal(splat.model.splat, true);
  assert.equal(splat.model.groundM, 112);
  assert.deepEqual(odm.model, {
    groundM: 112,
    heightOffsetM: 0,
    canopyOptionsFt: [60, 90, 120],
    canopyDefaultFt: 90,
  });
  assert.equal('splat' in odm.model, false);
  // A manifest that nests the flag under model works too.
  const nested = composeOverlays({
    layers: [{ ...SPLAT, splat: undefined, model: { splat: true } }],
  }).browser.layers[0];
  assert.equal(nested.model.splat, true);
});

test('splat entries remain 3D routes with a phone variant', () => {
  const { browser, routes } = composeOverlays({ layers: [SPLAT] });
  const layer = browser.layers[0];
  assert.equal(layer.kind, '3d');
  assert.equal(layer.url, '/basemap/odm3d/odm-3d-splat001/tileset.json');
  assert.equal(
    layer.phoneUrl,
    '/basemap/odm3d/odm-3d-splat001-phone/tileset.json',
  );
  assert.equal(routes.get(SPLAT.id).format, '3dtiles');
  assert.deepEqual(
    resolveOdm3dFile(layer.phoneUrl, routes, {
      odm3dUrls: ['https://example.invalid'],
    }),
    {
      bases: ['https://example.invalid'],
      path: '/odm3d/odm-3d-splat001-phone/tileset.json',
    },
  );
});

test('splat still needs a usable ground height; a bad entry is dropped', () => {
  const { browser } = composeOverlays({
    layers: [
      { ...SPLAT, id: 'odm-3d-a', ground_m: 'x' },
      { ...SPLAT, id: 'odm-3d-b', ground_m: undefined },
      { ...SPLAT, id: 'odm-3d-c', format: 'webp' },
    ],
  });
  assert.deepEqual(browser, { available: false });
});

test('normalizeOverlays carries only a literal splat:true through the browser hop', () => {
  const served = composeOverlays({ layers: [SPLAT, ODM] }).browser;
  const back = normalizeOverlays(served);
  assert.equal(back.layers.find((l) => l.id === SPLAT.id).model.splat, true);
  assert.equal(
    'splat' in back.layers.find((l) => l.id === ODM.id).model,
    false,
  );
  for (const value of [false, 'true', 1, {}]) {
    const raw = structuredClone(served);
    raw.layers[0].model.splat = value;
    assert.equal(
      normalizeOverlays(raw).layers[0].model.splat,
      undefined,
      String(value),
    );
  }
});

test('normalizeOverlays: a splat keeps finishedAt and test; odd values are dropped', () => {
  const served = composeOverlays({
    layers: [
      { ...SPLAT, finished_at: '2026-11-29T02:27:46-06:00', test: true },
      ODM,
    ],
  }).browser;
  const splat = normalizeOverlays(served).layers[0].model;
  assert.equal(splat.finishedAt, '2026-11-29T02:27:46-06:00');
  assert.equal(splat.test, true);
  for (const finishedAt of ['2026-11-29T02:27:46', 'garbage', 7, null]) {
    const raw = structuredClone(served);
    raw.layers[0].model.finishedAt = finishedAt;
    assert.equal(
      'finishedAt' in normalizeOverlays(raw).layers[0].model,
      false,
      String(finishedAt),
    );
  }
  for (const test of ['true', 1, {}, 'yes']) {
    const raw = structuredClone(served);
    raw.layers[0].model.test = test;
    assert.equal(
      'test' in normalizeOverlays(raw).layers[0].model,
      false,
      String(test),
    );
  }
  // A mesh model never gains either: both facts are splat-only.
  const meshRaw = structuredClone(served);
  meshRaw.layers[1].model.finishedAt = '2026-11-29T02:27:46-06:00';
  meshRaw.layers[1].model.test = true;
  const mesh = normalizeOverlays(meshRaw).layers[1].model;
  assert.equal('finishedAt' in mesh, false);
  assert.equal('test' in mesh, false);
});

// ------------------------------------------------------------------- order

/** A layer as normalizeOverlays emits it (what stackOrder receives). */
const stackLayer = ({ id, kind, splat, finishedAt }) => ({
  id,
  name: id,
  kind,
  model:
    kind === '3d'
      ? {
          groundM: 112,
          heightOffsetM: 0,
          canopyOptionsFt: [60, 90, 120],
          canopyDefaultFt: null,
          ...(splat ? { splat: true } : {}),
          ...(finishedAt ? { finishedAt } : {}),
        }
      : undefined,
});
const idsOf = (overlays) => stackOrder(overlays).map((l) => l.id);
const panelSplats = (overlays) =>
  [...stackOrder(overlays)]
    .reverse()
    .filter((l) => l.model?.splat === true)
    .map((l) => l.id);

test('stackOrder: splats sort newest-last into their own slots; every other entry keeps its index', () => {
  const mixed = {
    layers: [
      stackLayer({ id: 'raster-a', kind: 'raster' }),
      stackLayer({
        id: 'splat-old',
        kind: '3d',
        splat: true,
        finishedAt: '2026-11-20T10:00:00-06:00',
      }),
      stackLayer({ id: 'mesh-b', kind: '3d' }),
      stackLayer({
        id: 'splat-new',
        kind: '3d',
        splat: true,
        finishedAt: '2026-11-29T02:27:46-06:00',
      }),
      stackLayer({ id: 'splat-none', kind: '3d', splat: true }),
      stackLayer({ id: 'vector-v', kind: 'vector' }),
    ],
  };
  const stack = stackOrder(mixed);
  // Bottom -> top: the splat slots (1, 3, 4) now hold no-time, old, new.
  assert.deepEqual(
    stack.map((l) => l.id),
    ['raster-a', 'splat-none', 'mesh-b', 'splat-old', 'splat-new', 'vector-v'],
  );
  for (const i of [0, 2, 5]) assert.equal(stack[i], mixed.layers[i], `index ${i}`);
  // The panel lists the top of the stack first: newest splat on top.
  assert.deepEqual(panelSplats(mixed), [
    'splat-new',
    'splat-old',
    'splat-none',
  ]);
});

test('stackOrder: equal finish times keep manifest order (panel: later entry first)', () => {
  // 02:27:46-06:00 and 08:27:46Z are the same instant.
  const tie = {
    layers: [
      stackLayer({
        id: 'splat-tie-a',
        kind: '3d',
        splat: true,
        finishedAt: '2026-11-29T02:27:46-06:00',
      }),
      stackLayer({
        id: 'splat-tie-b',
        kind: '3d',
        splat: true,
        finishedAt: '2026-11-29T08:27:46Z',
      }),
      stackLayer({
        id: 'splat-tie-c',
        kind: '3d',
        splat: true,
        finishedAt: '2026-11-29T08:27:46Z',
      }),
    ],
  };
  assert.deepEqual(idsOf(tie), ['splat-tie-a', 'splat-tie-b', 'splat-tie-c']);
  assert.deepEqual([...stackOrder(tie)].reverse().map((l) => l.id), [
    'splat-tie-c',
    'splat-tie-b',
    'splat-tie-a',
  ]);
});

test('stackOrder: an unusable finish time is the oldest; a mesh never moves', () => {
  const unusable = {
    layers: [
      stackLayer({
        id: 'splat-newer',
        kind: '3d',
        splat: true,
        finishedAt: '2026-11-29T02:27:46-06:00',
      }),
      stackLayer({
        id: 'splat-bad',
        kind: '3d',
        splat: true,
        finishedAt: 'garbage',
      }),
    ],
  };
  assert.deepEqual(idsOf(unusable), ['splat-bad', 'splat-newer']);
  // A mesh carrying a finish time is not a splat: it holds its slot.
  const mesh = {
    layers: [
      stackLayer({
        id: 'mesh-new',
        kind: '3d',
        finishedAt: '2026-11-30T00:00:00-06:00',
      }),
      stackLayer({
        id: 'splat-mid',
        kind: '3d',
        splat: true,
        finishedAt: '2026-11-20T00:00:00-06:00',
      }),
      stackLayer({
        id: 'splat-late',
        kind: '3d',
        splat: true,
        finishedAt: '2026-11-25T00:00:00-06:00',
      }),
    ],
  };
  assert.deepEqual(idsOf(mesh), ['mesh-new', 'splat-mid', 'splat-late']);
});

test('stackOrder: the newest splat is first in the panel through the real proxy hop', () => {
  const manifest = {
    layers: [
      {
        ...SPLAT,
        id: 'odm-sp-00000001',
        archive: 'odm3d/odm-sp-00000001',
        finished_at: '2026-11-20T10:00:00-06:00',
      },
      {
        ...SPLAT,
        id: 'odm-sp-00000002',
        archive: 'odm3d/odm-sp-00000002',
        finished_at: '2026-11-29T02:27:46-06:00',
        test: true,
      },
    ],
  };
  const overlays = normalizeOverlays(composeOverlays(manifest).browser);
  assert.deepEqual(panelSplats(overlays), [
    'odm-sp-00000002',
    'odm-sp-00000001',
  ]);
  const newest = [...stackOrder(overlays)].reverse()[0];
  assert.equal(newest.model.test, true);
});

// ------------------------------------------------------------------- panel

class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.style = {};
    this.listeners = {};
    this.textContent = '';
    this.checked = false;
    this.value = '';
    this.dataset = {};
    this.className = '';
  }
  get ownerDocument() {
    return fakeDoc();
  }
  set type(v) {
    this.attrs.type = v;
  }
  get type() {
    return this.attrs.type;
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  append(...n) {
    this.children.push(...n);
  }
  prepend(n) {
    this.children.unshift(n);
  }
  remove() {
    this.removed = true;
  }
  setAttribute(k, v) {
    this.attrs[k] = v;
  }
  addEventListener(e, fn) {
    this.listeners[e] = fn;
  }
  insertBefore(n, ref) {
    const at = ref ? this.children.indexOf(ref) : -1;
    this.children.splice(at < 0 ? this.children.length : at, 0, n);
  }
  find(pred, out = []) {
    if (pred(this)) out.push(this);
    this.children.forEach((c) => c.find(pred, out));
    return out;
  }
}
const fakeDoc = () => ({ createElement: (tag) => new Node(tag) });

const row3d = (overrides = {}) => ({
  id: SPLAT.id,
  name: SPLAT.name,
  kind: '3d',
  enabled: true,
  opacity: 1,
  canopyOptionsFt: [60, 90, 120],
  status: 'ready',
  phoneMode: false,
  ...overrides,
});

function panelFor(layer) {
  return createOverlaysPanel({
    container: new Node('div'),
    doc: fakeDoc(),
    state: { layers: [layer] },
    onEnabled() {},
    onOpacity() {},
    onCanopy() {},
    onPhone() {},
  });
}

const rowOf = (panel) => panel.element.find((n) => n.attrs['data-overlay'])[0];

test('panel: a splat row hides its opacity slider and canopy cut', () => {
  const panel = panelFor(row3d({ splat: true }));
  const row = rowOf(panel);
  assert.equal(row.attrs['data-splat'], 'true');
  const line = row.find((n) => /gev-ov-line/.test(n.className))[0];
  const range = row.find((n) => n.attrs.type === 'range')[0];
  assert.equal(line.hidden, true, 'opacity control hidden');
  assert.equal(range.hidden, true, 'opacity slider hidden');
  const cut = row.find((n) => /gev-ov-cut/.test(n.className))[0];
  assert.equal(cut.hidden, true, 'canopy control hidden');
  assert.equal(
    row.find((n) => n.attrs.type === 'checkbox').length,
    1,
    'still toggles',
  );
  assert.equal(
    row.find((n) => /gev-ov-3d-note/.test(n.className)).length,
    1,
    'still reports load/pressure state',
  );
  // The regular update path must not touch the controls it did not build.
  panel.update({ layers: [row3d({ splat: true, status: 'loading' })] });
  const note = row.find((n) => /gev-ov-3d-note/.test(n.className))[0];
  assert.match(note.textContent, /Loading/);
});

test('panel: a model.splat block also hides the controls; an ODM row keeps both', () => {
  const fromModel = rowOf(panelFor(row3d({ model: { splat: true } })));
  assert.equal(fromModel.find((n) => n.attrs.type === 'range')[0].hidden, true);
  assert.equal(
    fromModel.find((n) => /gev-ov-cut/.test(n.className))[0].hidden,
    true,
  );

  const odm = rowOf(panelFor(row3d()));
  assert.notEqual(odm.find((n) => n.attrs.type === 'range')[0].hidden, true);
  assert.notEqual(
    odm.find((n) => /gev-ov-cut/.test(n.className))[0].hidden,
    true,
    'an ODM mesh keeps its canopy chips',
  );
  assert.equal('data-splat' in odm.attrs, false);

  const falseFlag = rowOf(panelFor(row3d({ splat: false })));
  assert.equal(falseFlag.find((n) => n.attrs.type === 'range').length, 1);
});

test('panel: a splat row has 0.5x / 1x / 2x / 4x detail buttons showing the active one; a mesh row has none', () => {
  const calls = [];
  const panel = createOverlaysPanel({
    container: new Node('div'),
    doc: fakeDoc(),
    state: {
      layers: [
        row3d({ splat: true, detail: 2 }),
        row3d({ id: ODM.id, name: ODM.name }),
      ],
    },
    onEnabled() {},
    onOpacity() {},
    onCanopy() {},
    onPhone() {},
    onDetail: (id, factor) => calls.push([id, factor]),
  });
  const rows = panel.element.find((n) => n.attrs['data-overlay']);
  const splatRow = rows.find((r) => r.attrs['data-overlay'] === SPLAT.id);
  const odmRow = rows.find((r) => r.attrs['data-overlay'] === ODM.id);
  const group = splatRow.find((n) => /gev-ov-detail/.test(n.className))[0];
  assert.ok(group, 'detail group on the splat row');
  assert.equal(group.hidden, undefined, 'the detail group shows');
  assert.equal(group.attrs['aria-label'], 'Splat detail');
  const chips = group.children;
  assert.deepEqual(
    chips.map((c) => c.textContent),
    ['0.5x', '1x', '2x', '4x'],
  );
  assert.deepEqual(
    chips.map((c) => c.attrs['aria-pressed']),
    ['false', 'false', 'true', 'false'],
  );
  chips[3].listeners.click();
  assert.deepEqual(calls, [[SPLAT.id, 4]]);
  panel.update({
    layers: [
      row3d({ splat: true, detail: 4 }),
      row3d({ id: ODM.id, name: ODM.name }),
    ],
  });
  assert.deepEqual(
    group.children.map((c) => c.attrs['aria-pressed']),
    ['false', 'false', 'false', 'true'],
    'the active button follows the state',
  );
  group.children[0].listeners.click();
  assert.deepEqual(calls.at(-1), [SPLAT.id, 0.5]);
  assert.equal(
    odmRow.find((n) => /gev-ov-detail/.test(n.className)).length,
    0,
    'an ODM mesh row keeps only its canopy chips',
  );
});
