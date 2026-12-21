import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument } from '../historyUi/fakeDom.mjs';
import { attachRanchMapsPanel } from './panel.js';
import { collectCaptureDescriptions } from '../viewCapture/describers.js';

const SPLAT = {
  id: 'odm-sp-t2-w9o00-10k',
  name: 'Splat Nov 24 t2-W9O00 10k - W9 overnight',
  kind: '3d',
  splat: true,
  enabled: false,
  status: 'ready',
};
const SPLAT2 = {
  id: 'odm-3d-splat-s4-nov16',
  name: 'Example Ranch splat (Nov 16, S4)',
  kind: '3d',
  splat: true,
  enabled: false,
  status: 'ready',
};
const MESH = {
  id: 'odm-3d-9be42b4f',
  name: 'Overnight mesh',
  kind: '3d',
  splat: false,
  enabled: false,
  status: 'ready',
};
const raster = {
  id: 'naip-2024',
  name: 'NAIP 2024',
  kind: 'raster',
  enabled: false,
};

const uiState = (...layers) => ({ layers });
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle() {
  await tick();
  await tick();
}

/** A fake coverage panel: a detach function carrying the C3 methods. */
function fakeCoverage() {
  const calls = [];
  const made = [];
  const attach = (opts) => {
    calls.push(opts);
    const api = function teardown() {
      api.detached = true;
    };
    api.opts = opts;
    api.opens = 0;
    api.closes = 0;
    api.openFlag = false;
    api.cameras = opts.cameras;
    api.setCamerasCalls = [];
    api.open = () => {
      api.opens += 1;
      api.openFlag = true;
    };
    api.close = () => {
      api.closes += 1;
      api.openFlag = false;
    };
    api.isOpen = () => api.openFlag;
    api.setCameras = (on) => {
      api.setCamerasCalls.push(on);
      api.cameras = Boolean(on);
    };
    // Like the real coverage panel: it mounts its own node in the container.
    const node = opts.container?.ownerDocument?.createElement('div');
    if (node) {
      api.node = node;
      opts.container.append(node);
    }
    made.push(api);
    return api;
  };
  return { attach, calls, made };
}

function build({
  maps = { builds: [], splats: [] },
  listMaps,
  overlays,
  split = true,
  attachCoverage,
} = {}) {
  const doc = fakeDocument();
  const root = doc.createElement('div');
  // The SPLAT TOOLS card body: the splat list is prepended here.
  const splatRoot = doc.createElement('div');
  const cov = fakeCoverage();
  const stats = { listCalls: 0 };
  const fetchImpl = async () => {
    throw new Error('the ranch maps panel makes no requests itself');
  };
  const panel = attachRanchMapsPanel({
    container: root,
    splatContainer: split ? splatRoot : null,
    doc,
    listMaps: async () => {
      stats.listCalls += 1;
      return listMaps ? listMaps() : maps;
    },
    attachCoverage: attachCoverage ?? cov.attach,
    viewer: { name: 'viewer' },
    fetchImpl,
    overlays,
  });
  return { doc, root, splatRoot, panel, cov, stats, fetchImpl };
}

const row = (root, id) => root.find((n) => n.getAttribute('data-map') === id);
/** The ONE shared detail host of the splat list. */
const splatDetailOf = (h) =>
  h.splatRoot.find((n) => n.className.includes('gev-rm-splat-detail'));
/** The search box of the map list or of the splat list. */
const searchIn = (root) => root.find((n) => n.className === 'gev-rm-search');
/** The status line of the map list or of the splat list. */
const statusIn = (root) => root.find((n) => n.className === 'gev-rm-status');
/** The On only checkbox of the map list or of the splat list. */
const onOnlyIn = (root) =>
  root
    .find((n) => n.className === 'gev-rm-on')
    .find((n) => n.tagName === 'INPUT');
/** [mapSwitch, camSwitch] of a row, in DOM order. */
const switches = (rowEl) =>
  rowEl.findAll(
    (n) => n.tagName === 'INPUT' && n.getAttribute('role') === 'switch',
  );
const detailOf = (rowEl) => rowEl.find((n) => n.className === 'gev-rm-detail');
function setSwitch(input, on) {
  input.checked = on;
  input.dispatch('change');
}

test('no container or document means no panel', () => {
  assert.equal(
    attachRanchMapsPanel({
      container: null,
      listMaps: async () => ({ builds: [], splats: [] }),
      attachCoverage: () => {},
    }),
    null,
  );
  const doc = fakeDocument();
  const root = doc.createElement('div');
  assert.equal(
    attachRanchMapsPanel({
      container: root,
      doc: null,
      listMaps: async () => ({ builds: [], splats: [] }),
      attachCoverage: () => {},
    }),
    null,
  );
});

test('lists the static maps, the builds and the splat rows (splat===true only)', async () => {
  const h = build({
    maps: {
      builds: [
        { id: 'cm_s5_0123456789', label: 'Ranch box9 build', photos: 1234 },
      ],
      splats: [
        {
          layer: SPLAT.id,
          model: 'box9_t2_w9o00',
          label: 'Ranch box9',
          photos: 1234,
        },
      ],
    },
  });
  h.panel.update(uiState(SPLAT, MESH, SPLAT2, raster));
  await settle();

  // one listMaps per refresh, never one per update
  assert.equal(h.stats.listCalls, 1);
  h.panel.update(uiState(SPLAT, MESH, SPLAT2, raster));
  await settle();
  assert.equal(h.stats.listCalls, 1);
  h.panel.refresh();
  await settle();
  assert.equal(h.stats.listCalls, 2);

  // the three built-in maps and the listed build
  assert.ok(row(h.root, 's4_today'));
  assert.ok(row(h.root, 's6_shop800'));
  assert.ok(row(h.root, 'nov16plus'));
  const listed = row(h.root, 'cm_s5_0123456789');
  assert.ok(listed);
  assert.ok(listed.textContent.includes('Ranch box9 build (1234 photos)'));

  // splat rows only where the overlays state says splat === true
  assert.ok(row(h.splatRoot, SPLAT.id));
  assert.ok(row(h.splatRoot, SPLAT2.id));
  assert.equal(row(h.splatRoot, MESH.id), null);
  assert.equal(row(h.splatRoot, raster.id), null);
  // and never in the map list
  assert.equal(row(h.root, SPLAT.id), null);
  assert.equal(row(h.root, SPLAT2.id), null);

  // counts and section titles
  assert.ok(h.root.textContent.includes('COLMAP map builds'));
  assert.equal(h.root.textContent.includes('Splats'), false);
  assert.ok(h.splatRoot.textContent.includes('2 splats'));
  assert.ok(h.root.textContent.includes('Nov 16 S4 map'));

  // nothing was mounted: a switch has to be turned on first
  assert.equal(h.cov.calls.length, 0);
});

test('a COLMAP Map switch mounts one coverage instance and opens it', async () => {
  const h = build();
  h.panel.update(uiState(SPLAT));
  await settle();
  const target = row(h.root, 's6_shop800');
  const [map, cams] = switches(target);
  assert.equal(map.checked, false);
  assert.equal(cams.checked, false);
  assert.equal(map.getAttribute('aria-label'), 'Map: Shop 800 S6 map');
  assert.equal(cams.getAttribute('aria-label'), 'Cameras: Shop 800 S6 map');

  setSwitch(map, true);
  assert.equal(h.cov.calls.length, 1);
  const opts = h.cov.calls[0];
  assert.equal(opts.container, detailOf(target));
  assert.equal(opts.initialModel, 's6_shop800');
  assert.equal(opts.initialLabel, 'Shop 800 S6 map');
  assert.equal(opts.cameras, false);
  assert.equal(opts.tag, '-ranch');
  assert.equal(opts.heading, 'Shop 800 S6 map');
  assert.equal(opts.fetchImpl, h.fetchImpl);
  assert.deepEqual(opts.viewer, { name: 'viewer' });
  assert.equal(h.cov.made[0].opens, 1);
  assert.equal(h.cov.made[0].isOpen(), true);
  assert.equal(detailOf(target).hidden, false);

  // the other switch on the SAME row retunes the one instance
  setSwitch(cams, true);
  assert.equal(h.cov.calls.length, 1);
  assert.deepEqual(h.cov.made[0].setCamerasCalls, [true]);
  assert.equal(h.cov.made[0].cameras, true);

  // Cameras off, Map still on: cameras go, the coverage stays
  setSwitch(cams, false);
  assert.equal(h.cov.calls.length, 1);
  assert.deepEqual(h.cov.made[0].setCamerasCalls, [true, false]);

  // Map off too: closed and detached
  setSwitch(cams, true);
  setSwitch(map, false);
  assert.equal(h.cov.made[0].closes, 1);
  assert.equal(h.cov.made[0].detached, true);
  assert.equal(detailOf(target).hidden, true);
  assert.equal(detailOf(target).children.length, 0);
  assert.equal(map.checked, false);
  assert.equal(cams.checked, false);
});

test('a second row takes over: the first instance is detached and reset', async () => {
  const h = build();
  h.panel.update(uiState(SPLAT));
  await settle();
  const first = row(h.root, 's4_today');
  const [firstMap, firstCams] = switches(first);
  setSwitch(firstMap, true);
  const api = h.cov.made[0];

  const second = row(h.root, 'nov16plus');
  const [secondMap] = switches(second);
  setSwitch(secondMap, true);

  assert.equal(h.cov.calls.length, 2);
  assert.equal(api.closes, 1);
  assert.equal(api.detached, true);
  assert.equal(firstMap.checked, false);
  assert.equal(firstCams.checked, false);
  assert.equal(detailOf(first).hidden, true);
  assert.equal(h.cov.calls[1].initialModel, 'nov16plus');
  assert.equal(h.cov.made[1].opens, 1);
  assert.equal(detailOf(second).hidden, false);
});

test('a splat Map switch asks the overlays api and follows update()', async () => {
  const enabled = [];
  const flown = [];
  const h = build({
    overlays: {
      setEnabled(id, on) {
        enabled.push([id, on]);
        return true;
      },
      flyTo(id) {
        flown.push(id);
        return true;
      },
    },
  });
  h.panel.update(uiState(SPLAT));
  const target = row(h.splatRoot, SPLAT.id);
  const [map] = switches(target);
  const go = target.find((n) => n.tagName === 'BUTTON');
  assert.equal(go.textContent, 'Go to');
  assert.equal(map.checked, false);
  assert.equal(go.disabled, true);
  go.click();
  assert.deepEqual(flown, []);

  setSwitch(map, true);
  assert.deepEqual(enabled, [[SPLAT.id, true]]);
  assert.equal(map.checked, true);
  assert.equal(go.disabled, false);
  go.click();
  assert.deepEqual(flown, [SPLAT.id]);

  // update() is the authority: it can turn the map off again (MAP LAYERS)...
  h.panel.update(uiState({ ...SPLAT, enabled: false }));
  assert.equal(map.checked, false);
  assert.equal(go.disabled, true);
  // ...or on, without this panel having asked for it.
  h.panel.update(uiState({ ...SPLAT, enabled: true }));
  assert.equal(map.checked, true);
  assert.equal(go.disabled, false);
  // no coverage request came out of any of this
  assert.equal(h.cov.calls.length, 0);
});

test('a splat Map switch that the overlays api refuses goes back off', async () => {
  const h = build({ overlays: { setEnabled: () => false, flyTo: () => true } });
  h.panel.update(uiState(SPLAT));
  const [map] = switches(row(h.splatRoot, SPLAT.id));
  setSwitch(map, true);
  assert.equal(map.checked, false);
});

test('splat Cameras needs a camera mapping and mounts coverage for its model', async () => {
  const h = build({
    maps: {
      builds: [],
      splats: [
        {
          layer: SPLAT.id,
          model: 'box9_t2_w9o00',
          label: 'Ranch box9 t2 W9O00',
          photos: 1234,
        },
      ],
    },
  });
  h.panel.update(uiState(SPLAT, SPLAT2));
  await settle();
  const withCams = row(h.splatRoot, SPLAT.id);
  const withoutCams = row(h.splatRoot, SPLAT2.id);
  const [, cams] = switches(withCams);
  const [, cams2] = switches(withoutCams);
  assert.equal(cams.disabled, false);
  assert.equal(cams.getAttribute('title'), null);
  assert.equal(cams2.disabled, true);
  assert.equal(cams2.getAttribute('title'), 'No camera data for this map');

  // a row without a mapping cannot mount anything
  setSwitch(cams2, true);
  assert.equal(h.cov.calls.length, 0);
  assert.equal(cams2.checked, false);

  // the splat's tools mount into the ONE shared host under the list
  const host = splatDetailOf(h);
  assert.ok(host);
  assert.equal(
    withCams.find((n) => n.className === 'gev-rm-detail'),
    null,
  );
  setSwitch(cams, true);
  assert.equal(h.cov.calls.length, 1);
  const opts = h.cov.calls[0];
  assert.equal(opts.container, host);
  assert.equal(opts.initialModel, 'box9_t2_w9o00');
  assert.equal(opts.initialLabel, 'Ranch box9 t2 W9O00');
  assert.equal(opts.cameras, true);
  assert.equal(opts.tag, '-ranch');
  assert.equal(opts.heading, SPLAT.name);
  assert.equal(h.cov.made[0].opens, 1);
  assert.equal(host.hidden, false);

  // a COLMAP row takes the one instance over
  const colmap = row(h.root, 's4_today');
  const [colmapMap] = switches(colmap);
  setSwitch(colmapMap, true);
  assert.equal(h.cov.made[0].detached, true);
  assert.equal(cams.checked, false);
  // ...and takes the shared host down with it
  assert.equal(host.hidden, true);
  assert.equal(host.children.length, 0);
  assert.equal(h.cov.calls.length, 2);
  assert.equal(h.cov.calls[1].initialModel, 's4_today');

  // Cameras off on a splat row closes and detaches
  const [, cams3] = switches(colmap);
  setSwitch(cams3, false);
  const splat2Cams = switches(row(h.splatRoot, SPLAT.id))[1];
  setSwitch(splat2Cams, true);
  const last = h.cov.made[2];
  setSwitch(splat2Cams, false);
  assert.equal(last.closes, 1);
  assert.equal(last.detached, true);
  assert.equal(host.hidden, true);
});

test('each panel has its own search box and On only, and they filter only their own rows', async () => {
  const h = build({
    maps: {
      builds: [
        { id: 'cm_s5_0123456789', label: 'Ranch box9 build', photos: 12 },
      ],
      splats: [],
    },
  });
  h.panel.update(uiState(SPLAT, SPLAT2));
  await settle();
  // One search box per panel: the splat box is in the SPLAT TOOLS card.
  const splatSearch = searchIn(h.splatRoot);
  const mapSearch = searchIn(h.root);
  assert.ok(splatSearch);
  assert.ok(mapSearch);
  assert.notEqual(splatSearch, mapSearch);

  // the splat box only narrows the splat rows (case-insensitive)
  splatSearch.value = 'W9O00';
  splatSearch.dispatch('input');
  assert.equal(row(h.splatRoot, SPLAT.id).hidden, false);
  assert.equal(row(h.splatRoot, SPLAT2.id).hidden, true);
  assert.equal(row(h.root, 's4_today').hidden, false);

  splatSearch.value = 'nov 24'; // every word must match
  splatSearch.dispatch('input');
  assert.equal(row(h.splatRoot, SPLAT.id).hidden, false);
  assert.equal(row(h.splatRoot, SPLAT2.id).hidden, true);

  splatSearch.value = 'example ranch';
  splatSearch.dispatch('input');
  assert.equal(row(h.splatRoot, SPLAT2.id).hidden, false);
  assert.equal(row(h.splatRoot, SPLAT.id).hidden, true);

  splatSearch.value = 's4-nov16'; // matched by id
  splatSearch.dispatch('input');
  assert.equal(row(h.splatRoot, SPLAT2.id).hidden, false);

  splatSearch.value = '';
  splatSearch.dispatch('input');
  assert.equal(row(h.splatRoot, SPLAT.id).hidden, false);
  assert.equal(row(h.splatRoot, SPLAT2.id).hidden, false);

  // the map box only narrows the map rows
  mapSearch.value = 'box9'; // the build's label
  mapSearch.dispatch('input');
  assert.equal(row(h.root, 'cm_s5_0123456789').hidden, false);
  assert.equal(row(h.root, 's4_today').hidden, true);
  assert.equal(row(h.splatRoot, SPLAT.id).hidden, false);

  mapSearch.value = '';
  mapSearch.dispatch('input');
  assert.equal(row(h.root, 's4_today').hidden, false);

  // On only: nothing is on yet, so every map row hides; splat rows stay
  const mapOnly = onOnlyIn(h.root);
  mapOnly.checked = true;
  mapOnly.dispatch('change');
  assert.equal(row(h.root, 's4_today').hidden, true);
  assert.equal(row(h.splatRoot, SPLAT.id).hidden, false);

  // a row with a switch on stays
  const [map] = switches(row(h.root, 's4_today'));
  setSwitch(map, true);
  assert.equal(row(h.root, 's4_today').hidden, false);
  assert.equal(row(h.root, 's6_shop800').hidden, true);

  // the splat panel has its own On only, and it hides only splat rows
  const splatOnly = onOnlyIn(h.splatRoot);
  assert.notEqual(splatOnly, mapOnly);
  splatOnly.checked = true;
  splatOnly.dispatch('change');
  assert.equal(row(h.splatRoot, SPLAT.id).hidden, true);
  assert.equal(row(h.root, 's4_today').hidden, false);
  h.panel.update(uiState({ ...SPLAT, enabled: true }, SPLAT2));
  assert.equal(row(h.splatRoot, SPLAT.id).hidden, false);
  assert.equal(row(h.splatRoot, SPLAT2.id).hidden, true);
});

test('the whole splat list scales past 150 rows behind one count line', async () => {
  const layers = Array.from({ length: 168 }, (_, i) => ({
    id: `odm-sp-t2-w9o00-${String(i).padStart(2, '0')}`,
    name: `Splat Nov 24 t2-W9O00 10k - W9 overnight ${i}`,
    kind: '3d',
    splat: true,
    enabled: false,
    status: 'ready',
  }));
  const h = build();
  h.panel.update(uiState(...layers, MESH));
  await settle();
  assert.equal(
    h.splatRoot.findAll((n) => n.getAttribute('data-splat') === 'true').length,
    168,
  );
  // ...and the map card carries none of them
  assert.equal(
    h.root.findAll((n) => n.getAttribute('data-splat') === 'true').length,
    0,
  );
  assert.ok(h.splatRoot.textContent.includes('168 splats'));
  assert.equal(row(h.splatRoot, MESH.id), null);
});

test('a failed camera list keeps the splat rows and says so', async () => {
  const h = build({
    listMaps: () => {
      throw new Error('offline');
    },
  });
  h.panel.update(uiState(SPLAT));
  await settle();
  assert.equal(h.stats.listCalls, 1);
  assert.ok(row(h.splatRoot, SPLAT.id));
  assert.ok(h.root.textContent.includes('Camera list is unavailable'));
  assert.ok(h.splatRoot.textContent.includes('Camera list is unavailable'));
  assert.ok(row(h.root, 's4_today'));
  const [, cams] = switches(row(h.splatRoot, SPLAT.id));
  assert.equal(cams.disabled, true);
  assert.equal(cams.getAttribute('title'), 'No camera data for this map');

  h.panel.refresh();
  await settle();
  assert.equal(h.stats.listCalls, 2);
  assert.ok(h.root.textContent.includes('Camera list is unavailable'));
});

test('a splat mount failure shows in the splat list only', async () => {
  const h = build({
    maps: {
      builds: [],
      splats: [
        {
          layer: SPLAT.id,
          model: 'box9_t2_w9o00',
          label: 'Ranch box9',
          photos: 12,
        },
      ],
    },
    attachCoverage: () => null,
  });
  h.panel.update(uiState(SPLAT));
  await settle();
  const [, cams] = switches(row(h.splatRoot, SPLAT.id));
  setSwitch(cams, true);
  // The row that owns the failed mount says so...
  assert.equal(statusIn(h.splatRoot).hidden, false);
  assert.ok(
    statusIn(h.splatRoot).textContent.includes('Coverage map is unavailable'),
  );
  // ...and the map list says nothing: it owns no failed row.
  assert.equal(statusIn(h.root).hidden, true);
  assert.equal(statusIn(h.root).textContent, '');
});

test('a COLMAP mount failure shows in the map list only', async () => {
  const h = build({ attachCoverage: () => null });
  h.panel.update(uiState(SPLAT));
  await settle();
  const [map] = switches(row(h.root, 's4_today'));
  setSwitch(map, true);
  assert.equal(statusIn(h.root).hidden, false);
  assert.ok(
    statusIn(h.root).textContent.includes('Coverage map is unavailable'),
  );
  assert.equal(statusIn(h.splatRoot).hidden, true);
  assert.equal(statusIn(h.splatRoot).textContent, '');
});

test('detach() tears down the instance, removes the DOM and drops a late list', async () => {
  let resolveList = null;
  const h = build({
    listMaps: () =>
      new Promise((resolve) => {
        resolveList = resolve;
      }),
  });
  h.panel.update(uiState(SPLAT));
  const [map] = switches(row(h.root, 's4_today'));
  setSwitch(map, true);
  const api = h.cov.made[0];

  h.panel.detach();
  assert.equal(api.closes, 1);
  assert.equal(api.detached, true);
  // both roots go, from both cards
  assert.equal(h.root.children.length, 0);
  assert.equal(h.splatRoot.children.length, 0);

  resolveList({
    builds: [{ id: 'cm_s6_abcdef0123', label: 'Late build', photos: 3 }],
    splats: [{ layer: SPLAT.id, model: 'box9_t2_w9o00', label: 'Late' }],
  });
  await settle();
  assert.equal(h.root.children.length, 0);
  assert.equal(row(h.root, 'cm_s6_abcdef0123'), null);

  // a detached panel ignores update() and refresh() too
  h.panel.update(uiState(SPLAT));
  h.panel.refresh();
  await settle();
  assert.equal(h.root.children.length, 0);
  assert.equal(h.cov.calls.length, 1);
});

test('an unchanged overlay refresh does not move the splat rows (focus stays put)', async () => {
  const { splatRoot, panel } = build();
  panel.update(uiState(SPLAT, SPLAT2, MESH));
  await settle();
  const body = row(splatRoot, SPLAT.id).parentNode;
  let appends = 0;
  const original = body.append.bind(body);
  body.append = (...nodes) => {
    appends += nodes.length;
    return original(...nodes);
  };
  // The overlays refresh on every camera move with the same rows.
  panel.update(uiState(SPLAT, SPLAT2, MESH));
  panel.update(uiState(SPLAT, { ...SPLAT2, enabled: true }, MESH));
  assert.equal(appends, 0);
  assert.equal(switches(row(splatRoot, SPLAT2.id))[0].checked, true);
  // A new order (or a new row) is applied.
  panel.update(uiState(SPLAT2, SPLAT, MESH));
  assert.ok(appends > 0);
  const ids = body.children.map((n) => n.getAttribute('data-map'));
  assert.deepEqual(ids, [SPLAT2.id, SPLAT.id]);
  panel.detach();
});

test('a refresh that drops the camera mapping (or fails) releases the splat cameras', async () => {
  const mapped = {
    builds: [],
    splats: [
      { layer: SPLAT.id, model: 'box9_t2_w9o00', label: 'Box 9', photos: 3 },
      // unusable model ids never enable Cameras
      { layer: SPLAT2.id, model: '', label: 'No model', photos: 1 },
    ],
  };
  let answer = mapped;
  const h = build({
    listMaps: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  h.panel.update(uiState(SPLAT, SPLAT2));
  await settle();
  assert.equal(switches(row(h.splatRoot, SPLAT2.id))[1].disabled, true);
  const [, cams] = switches(row(h.splatRoot, SPLAT.id));
  setSwitch(cams, true);
  assert.equal(h.cov.made.length, 1);

  // Same mapping again: the instance stays.
  h.panel.refresh();
  await settle();
  assert.equal(h.cov.made[0].detached, undefined);

  // Mapping gone: released, switch off and disabled.
  answer = { builds: [], splats: [] };
  h.panel.refresh();
  await settle();
  assert.equal(h.cov.made[0].detached, true);
  const [, after] = switches(row(h.splatRoot, SPLAT.id));
  assert.equal(after.checked, false);
  assert.equal(after.disabled, true);

  // A failed list releases too.
  answer = mapped;
  h.panel.refresh();
  await settle();
  setSwitch(switches(row(h.splatRoot, SPLAT.id))[1], true);
  assert.equal(h.cov.made.length, 2);
  answer = new Error('down');
  h.panel.refresh();
  await settle();
  assert.equal(h.cov.made[1].detached, true);
  h.panel.detach();
});

// ------------------------------------------------- published versions (C8) --
const CURRENT = 'ranch-grow-1126-044413-b9a88a';
const BUILD = 'cm_s5_87c239f536';
const ranchMaps = () => ({
  current: CURRENT,
  versions: [
    {
      version: CURRENT,
      current: true,
      photos: 7543,
      parent: 'adjusted_h3weak',
      published: '2026-11-26T18:00:00Z',
      capture_first: '2026-11-01',
      capture_last: '2026-11-25',
      capture_days: 14,
      build: BUILD,
    },
    {
      version: 'adjusted_h3weak',
      current: false,
      photos: 7539,
      parent: 'adjusted_hb351',
      published: '2026-11-25T18:00:00Z',
      capture_first: '2026-11-01',
      capture_last: '2026-11-24',
      capture_days: 13,
      build: null,
    },
  ],
});
// The builds manifest is the allowlist for cm_ ids: a version's build is
// usable only when the same listing names it.
const BUILD_ROW = { id: BUILD, label: 'Ranch grow build', photos: 7543 };
const mapsWith = (extra = {}) => ({
  builds: [BUILD_ROW],
  splats: [],
  ranchMaps: ranchMaps(),
  ...extra,
});
const day = (iso) => {
  const [year, month, date] = iso.split('-').map(Number);
  return new Date(year, month - 1, date).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
};
const stamp = (iso) =>
  new Date(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
const badgeOf = (rowEl) => rowEl.find((n) => n.className === 'gev-rm-current');
const infoOf = (rowEl) => rowEl.find((n) => n.className === 'gev-rm-info');

test('the published versions head the COLMAP section, CURRENT first', async () => {
  const h = build({ maps: mapsWith() });
  h.panel.update(uiState(SPLAT));
  await settle();

  const body = row(h.root, 's4_today').parentNode;
  assert.deepEqual(
    body.children.map((n) => n.getAttribute('data-map')),
    [CURRENT, 'adjusted_h3weak', 's4_today', 's6_shop800', 'nov16plus'],
  );

  const current = row(h.root, CURRENT);
  const older = row(h.root, 'adjusted_h3weak');
  assert.equal(current.getAttribute('data-current'), 'true');
  assert.equal(older.getAttribute('data-current'), null);
  assert.equal(badgeOf(current).textContent, 'Current');
  assert.equal(badgeOf(current).hidden, false);
  assert.equal(badgeOf(older).hidden, true);
  // an older row does not read "Current" in its text
  assert.equal(badgeOf(older).textContent, '');
  assert.equal(older.textContent.includes('Current'), false);
  // the version name is the row's own label, the switches still say what they do
  assert.ok(
    current
      .find((n) => n.className === 'gev-rm-name')
      .textContent.startsWith(CURRENT),
  );
  assert.equal(
    switches(current)[0].getAttribute('aria-label'),
    `Map: ${CURRENT}`,
  );
  assert.equal(h.cov.calls.length, 0);
});

test('a version row carries the photo count, the capture range, its parent and its publish date', async () => {
  const h = build({ maps: mapsWith() });
  h.panel.update(uiState(SPLAT));
  await settle();
  const info = infoOf(row(h.root, CURRENT));
  assert.equal(
    info.textContent,
    `7,543 photos · ${day('2026-11-01')} – ${day('2026-11-25')} (14 days) · ` +
      `Grew from adjusted_h3weak · Published ${stamp('2026-11-26T18:00:00Z')}`,
  );
  // never the raw ISO, never a shifted capture day
  assert.equal(info.textContent.includes('2026-11-25'), false);
  assert.equal(info.textContent.includes('T18:00'), false);

  // the older version keeps its own numbers
  const older = infoOf(row(h.root, 'adjusted_h3weak'));
  assert.ok(older.textContent.startsWith('7,539 photos · '));
  assert.ok(older.textContent.includes('Grew from adjusted_hb351'));
});

test('a version row with nothing to say shows an empty info line', async () => {
  const h = build({
    maps: {
      builds: [],
      splats: [],
      ranchMaps: {
        current: 'bare',
        versions: [{ version: 'bare', current: true }],
      },
    },
  });
  h.panel.update(uiState(SPLAT));
  await settle();
  const target = row(h.root, 'bare');
  assert.equal(infoOf(target).textContent, '');
  assert.equal(target.getAttribute('data-current'), 'true');
  assert.equal(switches(target)[0].disabled, true);
});

test('a version row mounts the coverage of the build it was published from', async () => {
  const h = build({ maps: mapsWith() });
  h.panel.update(uiState(SPLAT));
  await settle();
  const target = row(h.root, CURRENT);
  setSwitch(switches(target)[0], true);

  assert.equal(h.cov.calls.length, 1);
  const opts = h.cov.calls[0];
  assert.equal(opts.initialModel, BUILD);
  assert.equal(opts.initialLabel, CURRENT);
  assert.equal(opts.heading, CURRENT);
  assert.equal(opts.cameras, false);
  assert.equal(h.cov.made[0].opens, 1);
  assert.equal(detailOf(target).hidden, false);

  // Cameras on the same row retunes the same instance
  setSwitch(switches(target)[1], true);
  assert.equal(h.cov.calls.length, 1);
  assert.deepEqual(h.cov.made[0].setCamerasCalls, [true]);
});

test('a version with no linked build cannot open coverage and says why', async () => {
  const h = build({ maps: mapsWith() });
  h.panel.update(uiState(SPLAT));
  await settle();
  const target = row(h.root, 'adjusted_h3weak');
  const [map, cams] = switches(target);
  for (const control of [map, cams]) {
    assert.equal(control.disabled, true);
    assert.equal(
      control.getAttribute('title'),
      'No coverage data for this map yet',
    );
  }
  // a disabled switch asks for nothing even if it is flipped
  setSwitch(map, true);
  setSwitch(cams, true);
  assert.equal(h.cov.calls.length, 0);
  assert.equal(map.checked, false);
  assert.equal(cams.checked, false);

  // the build link arriving later enables both switches
  const linked = ranchMaps();
  linked.versions[0].build = null;
  linked.versions[1].build = BUILD;
  const h2 = build({
    maps: { builds: [BUILD_ROW], splats: [], ranchMaps: linked },
  });
  h2.panel.update(uiState(SPLAT));
  await settle();
  const later = row(h2.root, 'adjusted_h3weak');
  for (const control of switches(later)) {
    assert.equal(control.disabled, false);
    assert.equal(control.getAttribute('title'), null);
  }
  setSwitch(switches(later)[0], true);
  assert.equal(h2.cov.calls[0].initialModel, BUILD);

  // and a refresh that drops the link again releases the open coverage
  linked.versions[1].build = null;
  h2.panel.refresh();
  await settle();
  assert.equal(h2.cov.made[0].detached, true);
  assert.equal(switches(row(h2.root, 'adjusted_h3weak'))[0].disabled, true);
});

test('a version with no build shows the manifest unavailable reason in the tooltip', async () => {
  const maps = ranchMaps();
  maps.versions[1].build = null;
  maps.unavailable_versions = {
    adjusted_h3weak: 'No COLMAP build finished for this capture',
  };
  const h = build({ maps: mapsWith({ ranchMaps: maps }) });
  h.panel.update(uiState(SPLAT));
  await settle();
  const target = row(h.root, 'adjusted_h3weak');
  const [map, cams] = switches(target);
  for (const control of [map, cams]) {
    assert.equal(control.disabled, true);
    assert.equal(
      control.getAttribute('title'),
      'No COLMAP build finished for this capture',
    );
  }
  setSwitch(map, true);
  assert.equal(h.cov.calls.length, 0);
});

test('a listed version whose build the builds manifest does not list shows the reason', async () => {
  const maps = ranchMaps();
  maps.unavailable_versions = { [CURRENT]: 'Overlay copy to the NAS failed' };
  const h = build({ maps: mapsWith({ builds: [], ranchMaps: maps }) });
  h.panel.update(uiState(SPLAT));
  await settle();
  for (const control of switches(row(h.root, CURRENT))) {
    assert.equal(control.disabled, true);
    assert.equal(control.getAttribute('title'), 'Overlay copy to the NAS failed');
  }

  // A build the manifest actually lists is openable: a stale reason attached
  // to that version does not disable it and is not a tooltip.
  const h2 = build({ maps: mapsWith({ ranchMaps: maps }) });
  h2.panel.update(uiState(SPLAT));
  await settle();
  for (const control of switches(row(h2.root, CURRENT))) {
    assert.equal(control.disabled, false);
    assert.equal(control.getAttribute('title'), null);
  }
});

test('the unavailable reason is sanitized, capped and only read for listed versions', async () => {
  const maps = ranchMaps();
  maps.versions[1].build = null;
  maps.unavailable_versions = {
    adjusted_h3weak: '  Build\tfailed\nat part 3  ',
    'not listed': 'never shown',
    [CURRENT]: 42,
  };
  const h = build({ maps: mapsWith({ ranchMaps: maps }) });
  h.panel.update(uiState(SPLAT));
  await settle();
  assert.equal(
    switches(row(h.root, 'adjusted_h3weak'))[0].getAttribute('title'),
    'Build failed at part 3',
  );
  // The current row has a usable build, so its bogus non-string reason is moot.
  assert.equal(switches(row(h.root, CURRENT))[0].getAttribute('title'), null);

  // A long reason is cut to the shared cap with a visible ellipsis.
  maps.unavailable_versions.adjusted_h3weak = 'x'.repeat(500);
  h.panel.refresh();
  await settle();
  const title = switches(row(h.root, 'adjusted_h3weak'))[0].getAttribute(
    'title',
  );
  assert.equal(title.length, 200);
  assert.ok(title.endsWith('…'));

  // A malformed map (an array here) reads as no reasons: the generic text
  // stays, exactly as before the manifest carried the key.
  maps.unavailable_versions = ['Build failed'];
  h.panel.refresh();
  await settle();
  assert.equal(
    switches(row(h.root, 'adjusted_h3weak'))[0].getAttribute('title'),
    'No coverage data for this map yet',
  );
});

test('a build a version was published from is not listed again', async () => {
  const h = build({
    maps: mapsWith({
      builds: [
        { id: BUILD, label: 'Ranch grow nov 26', photos: 7543 },
        { id: 'cm_s5_0123456789', label: 'Older box9', photos: 12 },
      ],
    }),
  });
  h.panel.update(uiState(SPLAT));
  await settle();
  assert.equal(row(h.root, BUILD), null);
  assert.ok(row(h.root, 'cm_s5_0123456789'));
  const body = row(h.root, 's4_today').parentNode;
  assert.equal(
    body.children.filter((n) => n.getAttribute('data-map') === BUILD).length,
    0,
  );
});

test('search matches a version name and the version it grew from', async () => {
  const h = build({ maps: mapsWith() });
  h.panel.update(uiState(SPLAT));
  await settle();
  const search = h.root.find((n) => n.className === 'gev-rm-search');

  search.value = 'ranch-grow-1126'; // by version name
  search.dispatch('input');
  assert.equal(row(h.root, CURRENT).hidden, false);
  assert.equal(row(h.root, 'adjusted_h3weak').hidden, true);
  assert.equal(row(h.root, 's4_today').hidden, true);

  search.value = 'adjusted_hb351'; // by the parent it grew from
  search.dispatch('input');
  assert.equal(row(h.root, 'adjusted_h3weak').hidden, false);
  assert.equal(row(h.root, CURRENT).hidden, true);

  search.value = '';
  search.dispatch('input');
  assert.equal(row(h.root, CURRENT).hidden, false);
  assert.equal(row(h.root, 's4_today').hidden, false);
});

test('no ranch_maps keeps the plain COLMAP rows and adds no version rows', async () => {
  const h = build({
    maps: {
      builds: [
        { id: 'cm_s5_0123456789', label: 'Ranch box9 build', photos: 4 },
      ],
      splats: [],
      ranchMaps: null,
    },
  });
  h.panel.update(uiState(SPLAT));
  await settle();
  const body = row(h.root, 's4_today').parentNode;
  assert.deepEqual(
    body.children.map((n) => n.getAttribute('data-map')),
    ['s4_today', 's6_shop800', 'nov16plus', 'cm_s5_0123456789'],
  );
  assert.equal(
    h.root.findAll((n) => n.className === 'gev-rm-current').length,
    0,
  );
  assert.equal(h.root.findAll((n) => n.className === 'gev-rm-info').length, 0);
  assert.equal(h.root.findAll((n) => n.getAttribute('data-current')).length, 0);
  const [map] = switches(row(h.root, 's4_today'));
  setSwitch(map, true);
  assert.equal(h.cov.calls[0].initialModel, 's4_today');
});

test('a version build the builds manifest does not list stays disabled', async () => {
  const h = build({ maps: mapsWith({ builds: [] }) });
  h.panel.update(uiState(SPLAT));
  await settle();
  const target = row(h.root, CURRENT);
  for (const control of switches(target)) {
    assert.equal(control.disabled, true);
    assert.equal(
      control.getAttribute('title'),
      'No coverage data for this map yet',
    );
  }
  setSwitch(switches(target)[0], true);
  assert.equal(h.cov.calls.length, 0);
});

test('CURRENT needs the named row to be marked current, like the store', async () => {
  const maps = ranchMaps();
  maps.versions[0].current = false; // named but not marked
  const h = build({ maps: mapsWith({ ranchMaps: maps }) });
  h.panel.update(uiState(SPLAT));
  await settle();
  assert.equal(h.root.findAll((n) => n.getAttribute('data-current')).length, 0);
});

test('a version whose build leaves the builds manifest releases its coverage', async () => {
  const maps = mapsWith();
  const h = build({ maps });
  h.panel.update(uiState(SPLAT));
  await settle();
  setSwitch(switches(row(h.root, CURRENT))[0], true);
  assert.equal(h.cov.made[0].opens, 1);
  // same ranchMaps (the version still names BUILD), but the allowlist dropped it
  maps.builds = [];
  h.panel.refresh();
  await settle();
  assert.equal(h.cov.made[0].detached, true);
  for (const control of switches(row(h.root, CURRENT))) {
    assert.equal(control.disabled, true);
    assert.equal(control.checked, false);
  }
});

// ------------------------------------------------ the two separate panels --
const titles = (root) => root.findAll((n) => n.className === 'gev-rm-title');

test('the splats mount in the splat card and the map card keeps the COLMAP builds only', async () => {
  const h = build({
    maps: {
      builds: [
        { id: 'cm_s5_0123456789', label: 'Ranch box9 build', photos: 12 },
      ],
      splats: [
        {
          layer: SPLAT.id,
          model: 'box9_t2_w9o00',
          label: 'Ranch box9',
          photos: 3,
        },
      ],
    },
  });
  h.panel.update(uiState(SPLAT, SPLAT2));
  await settle();

  // The map card holds one root: RANCH MAPS with the COLMAP builds.
  assert.equal(h.root.children.length, 1);
  assert.equal(h.root.children[0].getAttribute('aria-label'), 'RANCH MAPS');
  assert.equal(h.root.children[0].className, 'gev-rm-panel');
  assert.equal(titles(h.root).length, 1);
  assert.equal(titles(h.root)[0].textContent, 'COLMAP map builds');
  assert.equal(
    h.root.findAll((n) => n.getAttribute('data-section') === 'colmap').length,
    1,
  );
  assert.ok(row(h.root, 's4_today'));
  assert.ok(row(h.root, 'cm_s5_0123456789'));
  assert.equal(
    h.root.findAll((n) => n.getAttribute('data-splat') === 'true').length,
    0,
  );
  assert.equal(row(h.root, SPLAT.id), null);
  assert.equal(h.root.textContent.includes('Splats'), false);

  // The splat card is its own root: heading + count, its own search, the rows.
  assert.equal(h.splatRoot.children.length, 1);
  const root = h.splatRoot.children[0];
  assert.equal(root.className, 'gev-rm-panel gev-rm-splats');
  assert.equal(root.getAttribute('data-section-root'), 'splats');
  assert.equal(root.getAttribute('role'), 'group');
  assert.equal(root.getAttribute('aria-label'), 'Splats');
  assert.equal(titles(h.splatRoot).length, 1);
  assert.ok(titles(h.splatRoot)[0].textContent.includes('Splats'));
  assert.ok(titles(h.splatRoot)[0].textContent.includes('2 splats'));
  assert.equal(
    h.splatRoot.findAll((n) => n.getAttribute('data-section') === 'colmap')
      .length,
    0,
  );
  assert.equal(h.splatRoot.textContent.includes('COLMAP map builds'), false);
  assert.ok(row(h.splatRoot, SPLAT.id));
  assert.ok(row(h.splatRoot, SPLAT2.id));
  // one search box in each card, and they are not the same box
  assert.ok(searchIn(h.root));
  assert.ok(searchIn(h.splatRoot));
  assert.notEqual(searchIn(h.root), searchIn(h.splatRoot));
});

test('the splat root is prepended above the SPLAT TOOLS card sections', () => {
  const doc = fakeDocument();
  const root = doc.createElement('div');
  const splatCard = doc.createElement('div');
  const existing = doc.createElement('section');
  existing.className = 'gev-splat-tools';
  splatCard.append(existing);
  const panel = attachRanchMapsPanel({
    container: root,
    splatContainer: splatCard,
    doc,
    listMaps: async () => ({ builds: [], splats: [] }),
    attachCoverage: () => {},
  });
  assert.equal(splatCard.children.length, 2);
  assert.equal(
    splatCard.children[0].getAttribute('data-section-root'),
    'splats',
  );
  assert.equal(splatCard.children[1], existing);
  assert.equal(root.children.length, 1);
  panel.detach();
  assert.equal(splatCard.children.length, 1);
  assert.equal(splatCard.children[0], existing);
});

test('one shared splat detail host: A then B, and a COLMAP switch takes it back', async () => {
  const h = build({
    maps: {
      builds: [],
      splats: [
        { layer: SPLAT.id, model: 'box9_t2_w9o00', label: 'Box 9', photos: 3 },
        { layer: SPLAT2.id, model: 'ranch_site', label: 'Byrd', photos: 5 },
      ],
    },
  });
  h.panel.update(uiState(SPLAT, SPLAT2));
  await settle();
  const host = splatDetailOf(h);
  assert.ok(host);
  assert.equal(host.className, 'gev-rm-detail gev-rm-splat-detail');
  assert.equal(host.hidden, true);
  assert.equal(host.children.length, 0);
  // it sits after the rows list, not inside a row
  const splatRootEl = h.splatRoot.children[0];
  const hostAt = splatRootEl.children.indexOf(host);
  assert.ok(hostAt > 0);
  assert.ok(
    splatRootEl.children[hostAt - 1].className.includes('gev-rm-splat-rows'),
  );

  const [, camsA] = switches(row(h.splatRoot, SPLAT.id));
  setSwitch(camsA, true);
  const a = h.cov.made[0];
  assert.equal(h.cov.calls[0].container, host);
  assert.equal(h.cov.calls[0].heading, SPLAT.name);
  assert.equal(host.hidden, false);
  assert.equal(host.children.length, 1);
  assert.equal(host.children[0], a.node);

  const [, camsB] = switches(row(h.splatRoot, SPLAT2.id));
  setSwitch(camsB, true);
  const b = h.cov.made[1];
  // same host, only B mounted, A closed and detached
  assert.equal(h.cov.calls[1].container, host);
  assert.equal(h.cov.calls[1].heading, SPLAT2.name);
  assert.equal(a.closes, 1);
  assert.equal(a.detached, true);
  assert.equal(camsA.checked, false);
  assert.equal(camsB.checked, true);
  assert.equal(host.hidden, false);
  assert.equal(host.children.length, 1);
  assert.equal(host.children[0], b.node);

  // a COLMAP Map switch releases the splat instance and empties the host
  setSwitch(switches(row(h.root, 's4_today'))[0], true);
  assert.equal(b.closes, 1);
  assert.equal(b.detached, true);
  assert.equal(camsB.checked, false);
  assert.equal(host.hidden, true);
  assert.equal(host.children.length, 0);
  // and the COLMAP row keeps its own detail block, which is where it mounts
  const colmapRow = row(h.root, 's4_today');
  assert.equal(h.cov.calls[2].container, detailOf(colmapRow));
  assert.notEqual(h.cov.calls[2].container, host);
});

test('a new splat row does not hide the open splat tools host', async () => {
  const h = build({
    maps: {
      builds: [],
      splats: [
        { layer: SPLAT.id, model: 'box9_t2_w9o00', label: 'Box 9', photos: 3 },
        { layer: SPLAT2.id, model: 'ranch_site', label: 'Byrd', photos: 5 },
      ],
    },
  });
  // Only the first splat is on the map yet, so only its row exists.
  h.panel.update(uiState(SPLAT));
  await settle();
  const host = splatDetailOf(h);
  assert.ok(host);
  assert.ok(!row(h.splatRoot, SPLAT2.id));
  const [, camsA] = switches(row(h.splatRoot, SPLAT.id));
  setSwitch(camsA, true);
  const a = h.cov.made[0];
  assert.equal(h.cov.calls.length, 1);
  assert.equal(h.cov.calls[0].container, host);
  assert.equal(host.hidden, false);
  assert.equal(host.children[0], a.node);

  // A later update() brings a second splat: a NEW row is created under the
  // list, and it must not take the shared host down with it.
  h.panel.update(uiState(SPLAT, SPLAT2));
  await settle();
  assert.ok(row(h.splatRoot, SPLAT2.id));
  assert.equal(host.hidden, false);
  assert.equal(host.children.length, 1);
  assert.equal(host.children[0], a.node);
  assert.equal(a.detached === true, false);
  assert.equal(a.closes, 0);
  assert.equal(camsA.checked, true);
});

test('without a splat card both panels share the container, map panel first', async () => {
  const h = build({ split: false });
  h.panel.update(uiState(SPLAT));
  assert.equal(h.root.children.length, 2);
  assert.equal(h.root.children[0].getAttribute('aria-label'), 'RANCH MAPS');
  assert.equal(h.root.children[1].getAttribute('data-section-root'), 'splats');
  assert.equal(h.root.children[1].getAttribute('aria-label'), 'Splats');
  const boxes = h.root.findAll((n) => n.className === 'gev-rm-search');
  assert.equal(boxes.length, 2);
  assert.deepEqual(
    boxes.map((n) => n.getAttribute('aria-label')),
    ['Search ranch maps', 'Search splats'],
  );
  assert.deepEqual(
    boxes.map((n) => n.getAttribute('placeholder')),
    ['Search ranch maps', 'Search splats'],
  );

  // still separate filters, even in one container
  const [mapSearch, splatSearch] = boxes;
  mapSearch.value = 'nov 16';
  mapSearch.dispatch('input');
  assert.equal(row(h.root, 's4_today').hidden, false);
  assert.equal(row(h.root, SPLAT.id).hidden, false);
  splatSearch.value = 'byrd';
  splatSearch.dispatch('input');
  assert.equal(row(h.root, SPLAT.id).hidden, true);
  assert.equal(row(h.root, 's4_today').hidden, false);
  h.panel.detach();
  assert.equal(h.root.children.length, 0);
});

// --------------------------------------------------------------- capture --
/** What this card says is on screen, through the view capture's registry. */
const shownBy = (source) =>
  collectCaptureDescriptions().filter((entry) => entry.source === source);

test('the capture describer names the open map and the maps switched on', async () => {
  const h = build({ maps: mapsWith() });
  const shown = () => shownBy('ranch-maps');
  h.panel.update(uiState(SPLAT));
  await settle();
  assert.deepEqual(shown(), [], 'nothing open, nothing drawn by this card');

  // Cameras on the current version row: that map, its version and its photos.
  setSwitch(switches(row(h.root, CURRENT))[1], true);
  const [opened] = shown();
  assert.equal(opened.title, 'Ranch map');
  assert.equal(
    opened.text,
    `${CURRENT} (CURRENT · v ${CURRENT} · 7,543 photos) · cameras on`,
  );

  // Cameras imply Map, so the open row is also listed as on.
  assert.equal(
    shown().find((entry) => entry.title === 'Ranch maps on').text,
    CURRENT,
  );
  // One coverage map at a time: a Map switch on another row takes over, and
  // the description follows what the card really shows.
  setSwitch(switches(row(h.root, 's4_today'))[0], true);
  const on = shown().find((entry) => entry.title === 'Ranch maps on');
  assert.equal(on.text, 'Nov 16 S4 map');
  assert.equal(shown()[0].text.startsWith('Nov 16 S4 map'), true);

  // A detach takes the describer with it.
  h.panel.detach();
  assert.deepEqual(shown(), []);
});

test('a splat opened for its cameras describes itself and its photo count', async () => {
  const h = build({
    maps: {
      builds: [],
      splats: [
        {
          layer: SPLAT.id,
          model: 'box9_t2_w9o00',
          label: 'Ranch box9',
          photos: 1234,
        },
      ],
    },
  });
  h.panel.update(uiState(SPLAT));
  await settle();
  setSwitch(switches(row(h.splatRoot, SPLAT.id))[1], true);
  const [entry] = shownBy('ranch-maps');
  assert.equal(entry.title, 'Ranch map');
  assert.equal(
    entry.text,
    `${SPLAT.name} (1,234 photos) · cameras on`,
  );
  h.panel.detach();
});

test('a card with no rows and nothing open describes nothing', async () => {
  const h = build({ maps: { builds: [], splats: [] } });
  h.panel.update(uiState());
  await settle();
  assert.deepEqual(shownBy('ranch-maps'), []);
  h.panel.detach();
});

// --------------------------------------------- a map that could not load --
// The coverage panel loads its map AFTER the mount returns, so a NAS failure
// is reported back through onLoadError / onLoaded. The row stays on: the owner
// has to see WHICH map failed, in the status line of the list that owns it.

test('a version row whose map is not on the NAS says so in the RANCH MAPS status line', async () => {
  for (const [code, note] of [
    ['nas-missing', 'Map data is not on the NAS yet'],
    [
      'nas-unreachable',
      'Map storage is not reachable',
    ],
  ]) {
    const h = build({ maps: mapsWith() });
    h.panel.update(uiState(SPLAT));
    await settle();
    const current = row(h.root, CURRENT);
    const [map] = switches(current);
    setSwitch(map, true);
    const api = h.cov.made.at(-1);
    assert.equal(api.opts.initialModel, BUILD);
    assert.equal(typeof api.opts.onLoadError, 'function');
    assert.equal(typeof api.opts.onLoaded, 'function');

    api.opts.onLoadError({ code });
    assert.equal(statusIn(h.root).hidden, false);
    assert.equal(
      statusIn(h.root).textContent,
      `Coverage map is unavailable: ${note}`,
      code,
    );
    // The splat list owns no failed row: it says nothing.
    assert.equal(statusIn(h.splatRoot).hidden, true);
    assert.equal(statusIn(h.splatRoot).textContent, '');
    // The row is marked, and it is NOT switched off.
    assert.equal(current.getAttribute('data-load-error'), 'true');
    assert.equal(map.checked, true);

    // A map that then loads clears both the note and the row mark.
    api.opts.onLoaded();
    assert.equal(current.getAttribute('data-load-error'), null);
    assert.equal(statusIn(h.root).hidden, true);
    assert.equal(statusIn(h.root).textContent, '');

    // Turning the row off takes a fresh note with it.
    api.opts.onLoadError({ code });
    assert.equal(current.getAttribute('data-load-error'), 'true');
    setSwitch(map, false);
    assert.equal(current.getAttribute('data-load-error'), null);
    assert.equal(statusIn(h.root).hidden, true);
    h.panel.detach();
  }
});

test('any other load failure keeps the generic coverage text', async () => {
  for (const code of ['draw', 'terrain', 'unavailable', '', undefined]) {
    const h = build({ maps: mapsWith() });
    h.panel.update(uiState(SPLAT));
    await settle();
    const current = row(h.root, CURRENT);
    setSwitch(switches(current)[0], true);
    h.cov.made.at(-1).opts.onLoadError({ code });
    assert.equal(
      statusIn(h.root).textContent,
      'Coverage map is unavailable',
      String(code),
    );
    assert.equal(current.getAttribute('data-load-error'), 'true');
    h.panel.detach();
  }
});

test('a splat whose map storage is down says so in the splat list only', async () => {
  const h = build({
    maps: {
      builds: [],
      splats: [
        {
          layer: SPLAT.id,
          model: 'box9_t2_w9o00',
          label: 'Ranch box9',
          photos: 12,
        },
      ],
    },
  });
  h.panel.update(uiState(SPLAT));
  await settle();
  const splatRow = row(h.splatRoot, SPLAT.id);
  const [, cams] = switches(splatRow);
  setSwitch(cams, true);
  h.cov.made.at(-1).opts.onLoadError({ code: 'nas-unreachable' });
  assert.equal(
    statusIn(h.splatRoot).textContent,
    'Coverage map is unavailable: Map storage is not reachable',
  );
  assert.equal(statusIn(h.splatRoot).hidden, false);
  assert.equal(statusIn(h.root).hidden, true);
  assert.equal(statusIn(h.root).textContent, '');
  assert.equal(splatRow.getAttribute('data-load-error'), 'true');
  h.panel.detach();
});

test('a late callback from a released instance is ignored', async () => {
  const h = build({ maps: mapsWith() });
  h.panel.update(uiState(SPLAT));
  await settle();
  const current = row(h.root, CURRENT);
  const [map] = switches(current);
  setSwitch(map, true);
  const api = h.cov.made.at(-1);
  // Off: the instance is released, its token is dead.
  setSwitch(map, false);
  api.opts.onLoadError({ code: 'nas-missing' });
  api.opts.onLoaded();
  assert.equal(statusIn(h.root).hidden, true);
  assert.equal(current.getAttribute('data-load-error'), null);

  // The same holds when another row takes over the one mounted instance.
  setSwitch(map, true);
  const first = h.cov.made.at(-1);
  setSwitch(switches(row(h.root, 's4_today'))[0], true);
  first.opts.onLoadError({ code: 'nas-missing' });
  assert.equal(statusIn(h.root).hidden, true, 'the stale note never landed');
  assert.equal(current.getAttribute('data-load-error'), null);
  h.panel.detach();
});
