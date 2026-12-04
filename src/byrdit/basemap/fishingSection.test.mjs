import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FISHING_SECTION_ID,
  OCEAN_ROWS,
  createFishingSection,
  createPrivateFeedHub,
  createDataRowBridge,
  createLayerStateAdapter,
  createOceanCatalogRows,
  fishingOverlayIds,
  openDataLayers,
} from './fishingSection.js';
import { OCEAN_LAYERS } from '../ocean/oceanLayers.js';
import { setMessageOverrides } from '../../i18n/index.js';
import { createOverlaysMenuPanel } from './overlaysPanel.js';
import {
  bindLayerFinder,
  createLayerFinder,
} from '../../ui/layerFinderFilter.js';
import { createOpacityModel } from '../layerOpacity/opacityModel.js';

/** A selector matcher just wide enough for the bridge's own selectors. */
function splitSelector(selector) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (const char of selector.trim()) {
    if (char === '[') depth += 1;
    if (char === ']') depth -= 1;
    if (char === ' ' && depth === 0) {
      if (current) parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function parseSimple(token) {
  const out = { id: null, tag: null, classes: [], attrs: [] };
  const re =
    /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let match;
  while ((match = re.exec(token))) {
    if (match[1]) out.tag = match[1];
    else if (match[2]) out.id = match[2];
    else if (match[3]) out.classes.push(match[3]);
    else if (match[4]) out.attrs.push([match[4], match[5] ?? null]);
  }
  return out;
}

function matchesSimple(node, simple) {
  if (simple.tag && node.tag !== simple.tag) return false;
  if (simple.id && node.attrs.id !== simple.id) return false;
  const classes = String(node.attrs.class ?? '').split(/\s+/);
  if (!simple.classes.every((name) => classes.includes(name))) return false;
  return simple.attrs.every(([key, value]) =>
    value == null ? node.attrs[key] !== undefined : node.attrs[key] === value,
  );
}

function descendants(node, found = []) {
  for (const child of node.children) {
    found.push(child);
    descendants(child, found);
  }
  return found;
}

class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.textContent = '';
    this.hidden = false;
    this.className = '';
    this.checked = false;
    this.value = '';
    this.disabled = false;
  }
  get classList() {
    const self = this;
    return {
      contains: (name) =>
        String(self.attrs.class ?? '')
          .split(/\s+/)
          .includes(name),
    };
  }
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }
  removeAttribute(name) {
    delete this.attrs[name];
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  prepend(node) {
    node.parent = this;
    this.children.unshift(node);
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    this.removed = true;
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }
  addEventListener(event, fn) {
    (this.listeners[event] ??= []).push(fn);
  }
  dispatchEvent(event) {
    for (const fn of this.listeners[event.type] ?? []) fn(event);
    return true;
  }
  click() {
    this.dispatchEvent({ type: 'click', detail: 1 });
  }
  find(predicate, found = []) {
    if (predicate(this)) found.push(this);
    for (const child of this.children) child.find(predicate, found);
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const parts = splitSelector(selector).map(parseSimple);
    if (!parts.length) return [];
    const last = parts[parts.length - 1];
    return descendants(this).filter((node) => {
      if (!matchesSimple(node, last)) return false;
      let ancestor = node.parent;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        while (ancestor && !matchesSimple(ancestor, parts[i]))
          ancestor = ancestor.parent;
        if (!ancestor) return false;
        ancestor = ancestor.parent;
      }
      return true;
    });
  }
}

/**
 * A Data Layers row, shaped like the one `LayerRows.vue` paints: a
 * `.data-toggle-row` carrying `data-layer-id`, a `.data-toggle-btn` and the
 * `OpacityHost` range, which is a 0..100 percent slider.
 */
function dataRow(id, { enabled = false, opacity = 100 } = {}) {
  const row = new Node('div');
  row.setAttribute('class', 'data-toggle-row');
  row.setAttribute('data-layer-id', id);
  const button = new Node('button');
  button.setAttribute('class', 'data-toggle-btn');
  button.setAttribute('aria-pressed', String(enabled));
  button.addEventListener('click', () => {
    button.setAttribute(
      'aria-pressed',
      button.getAttribute('aria-pressed') === 'true' ? 'false' : 'true',
    );
  });
  const range = new Node('input');
  range.setAttribute('type', 'range');
  range.setAttribute('min', '0');
  range.setAttribute('max', '100');
  range.setAttribute('step', '1');
  range.value = String(opacity);
  range.inputs = [];
  range.events = [];
  range.addEventListener('input', (event) => {
    range.inputs.push(range.value);
    range.events.push(event);
  });
  row.append(button, range);
  return row;
}

function fakeDoc({ rows = [] } = {}) {
  const root = new Node('div');
  const list = new Node('div');
  list.setAttribute('id', 'data-toggles');
  for (const entry of rows) list.append(entry);
  root.append(list);
  const doc = {
    documentElement: root,
    createElement: (tag) => new Node(tag),
    getElementById: (id) => root.querySelector(`#${id}`),
    querySelector: (selector) => root.querySelector(selector),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    __list: list,
  };
  return doc;
}

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 404, json: async () => body };
}

function fetchStub(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    const route = routes[String(url)];
    if (typeof route === 'function') return route();
    return route ?? response({}, false);
  };
  fn.calls = calls;
  return fn;
}

test('all ten ocean layers are rows with a real toggle, opacity and their legend', () => {
  assert.equal(OCEAN_ROWS.length, 10);
  assert.deepEqual(
    OCEAN_ROWS.map((row) => row.id),
    OCEAN_LAYERS.map((layer) => layer.id),
  );
  const ids = ['byrdit-ocean-wrecks', 'byrdit-ocean-sst'];
  const doc = fakeDoc({ rows: ids.map((id) => dataRow(id)) });
  const opened = [];
  const section = createFishingSection({
    doc,
    autoLoad: false,
    onOpenDataLayers: (query) => opened.push(query),
  });

  const rows = section.element.find(
    (node) => node.attrs['data-layer'] !== undefined,
  );
  assert.deepEqual(
    rows.map((row) => row.attrs['data-layer']),
    OCEAN_ROWS.map((row) => row.id),
  );
  // The legend is the catalog's own colour and icon, not a copy of the data.
  const firstLegend = rows[0].find(
    (node) => node.attrs.class === 'gev-fishing-swatch',
  )[0];
  assert.equal(firstLegend.attrs.style, `background:${OCEAN_ROWS[0].color}`);
  const icon = rows[0].find(
    (node) => node.attrs.class === 'gev-fishing-icon',
  )[0];
  assert.equal(icon.textContent, OCEAN_ROWS[0].icon);

  // The toggle presses the Data Layers row's own button, once per change.
  const wrecks = rows[0].find(
    (node) => node.attrs['data-layer-toggle'] === 'byrdit-ocean-wrecks',
  )[0];
  assert.equal(wrecks.checked, false);
  wrecks.checked = true;
  wrecks.dispatchEvent({ type: 'change' });
  const dataButton = doc.querySelector(
    '[data-layer-id="byrdit-ocean-wrecks"] .data-toggle-btn',
  );
  assert.equal(dataButton.getAttribute('aria-pressed'), 'true');

  // The opacity slider drives the Data Layers row's own opacity range.
  const opacity = rows[0].find(
    (node) => node.attrs['data-layer-opacity'] === 'byrdit-ocean-wrecks',
  )[0];
  opacity.value = '45';
  opacity.dispatchEvent({ type: 'input' });
  const dataRange = doc.querySelector(
    '[data-layer-id="byrdit-ocean-wrecks"] input[type="range"]',
  );
  assert.equal(dataRange.value, '45');
  assert.deepEqual(dataRange.inputs, ['45']);
  const out = rows[0].find(
    (node) => node.attrs.class === 'gev-fishing-opacity',
  )[0];
  assert.equal(out.textContent, '45%');

  // The search entry point is kept: it opens the original row, searched.
  const link = rows[0].find(
    (node) => node.attrs['data-fishing-find'] !== undefined,
  )[0];
  link.click();
  assert.deepEqual(opened, [OCEAN_ROWS[0].name]);
});

test('only the runtime depth overlays are listed, with their own controls', () => {
  const toggled = [];
  const opacities = [];
  const offered = [
    // The generic US Topo chart is offered by the map but is not a fishing
    // layer, so it must never become a row here.
    { id: 'ustopo', label: 'US Topo', enabled: false, opacity: 1 },
    { id: 'lake-depth', label: 'TWDB lake depth', enabled: true, opacity: 0.5 },
    {
      id: 'gc-bay-depth',
      label: 'Bay depth contours (GC)',
      enabled: false,
      opacity: 1,
    },
    {
      id: 'gc-bathy-bluetopo',
      label: 'Gulf depth - best available (BlueTopo)',
      enabled: false,
      opacity: 0.6,
    },
    {
      id: 'gc-bathy-surveyed',
      label: 'Gulf depth - surveyed only (BlueTopo)',
      enabled: false,
      opacity: 0.9,
    },
    // Contours / short regional aliases / hillshade stay out of Fishing.
    { id: 'gc-bathy-contours', label: 'Gulf depth contours', enabled: false, opacity: 1 },
    { id: 'bathy-bluetopo', label: 'regional short id', enabled: false, opacity: 1 },
    { id: 'hillshade', label: 'Hillshade', enabled: false, opacity: 0.5 },
  ];
  const doc = fakeDoc();
  const section = createFishingSection({
    doc,
    autoLoad: false,
    overlays: {
      rows: () => {
        const ids = fishingOverlayIds(offered);
        return offered.filter((row) => ids.includes(row.id));
      },
      setEnabled: (id, on) => toggled.push([id, on]),
      setOpacity: (id, value) => opacities.push([id, value]),
    },
  });
  const rows = section.element.find(
    (node) => node.attrs['data-overlay-row'] !== undefined,
  );
  assert.deepEqual(
    rows.map((row) => row.attrs['data-overlay-row']),
    [
      'lake-depth',
      'gc-bay-depth',
      'gc-bathy-bluetopo',
      'gc-bathy-surveyed',
    ],
    'depth overlays only: lake/bay + two BlueTopo ids; no topo/hillshade/contours/short ids',
  );
  const lake = rows[0];
  const box = lake.find(
    (node) => node.attrs['data-overlay-toggle'] === 'lake-depth',
  )[0];
  assert.equal(box.checked, true, 'the live overlay state is shown');
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  const range = lake.find(
    (node) => node.attrs['data-overlay-opacity'] === 'lake-depth',
  )[0];
  assert.equal(range.value, '50');
  range.value = '20';
  range.dispatchEvent({ type: 'input' });
  assert.deepEqual(toggled, [['lake-depth', false]]);
  assert.deepEqual(opacities, [['lake-depth', 0.2]]);
});

test('fishingOverlayIds follows the ids the runtime actually offers', () => {
  assert.deepEqual(
    fishingOverlayIds([
      { id: 'ustopo' },
      { id: 'lake-depth' },
      { id: 'gc-bay-depth' },
      { id: 'r1a-lake-depth' },
      { id: 'mon-lake-depth' },
      { id: 'contours' },
      { id: 'bay-depth' },
      { id: 'gc-bathy-bluetopo' },
      { id: 'gc-bathy-surveyed' },
      { id: 'gc-bathy-contours' },
      { id: 'bathy-bluetopo' },
      { id: 'bathy-surveyed' },
      {},
      null,
    ]),
    [
      'lake-depth',
      'gc-bay-depth',
      'r1a-lake-depth',
      'mon-lake-depth',
      'bay-depth',
      'gc-bathy-bluetopo',
      'gc-bathy-surveyed',
    ],
  );
  assert.deepEqual(fishingOverlayIds(undefined), []);
});

test('fishingOverlayIds adds precisely the two published BlueTopo ids', () => {
  assert.deepEqual(
    fishingOverlayIds([
      { id: 'gc-bathy-bluetopo' },
      { id: 'gc-bathy-surveyed' },
      { id: 'gc-bathy-contours' },
      { id: 'bathy-bluetopo' },
      { id: 'bathy-surveyed' },
      { id: 'gc-bathy-bluetopo-extra' },
    ]),
    ['gc-bathy-bluetopo', 'gc-bathy-surveyed'],
  );
});

/** A feed handle whose only job is to record non-destructive show calls. */
function feedHandle() {
  const calls = { shown: [], destroyed: 0 };
  return {
    calls,
    mountedAt: 1,
    setShow(visible) {
      calls.shown.push(Boolean(visible));
      return true;
    },
    destroy() {
      calls.destroyed += 1;
    },
  };
}

/** A promise a test settles by hand: an async mount answer held open. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function subscribeTo(hub) {
  return {
    subscribe: (id, listener) => hub.subscribe(id, listener),
    setEnabled: (id, on) => hub.setEnabled(id, on),
  };
}

function visiblePrivateRows(section) {
  return section.element
    .find((node) => node.attrs['data-private'] !== undefined)
    .filter((row) => row.hidden !== true);
}

test('mixed permission: only the feed whose OWN mount landed has a row', async () => {
  const hub = createPrivateFeedHub();
  const section = createFishingSection({
    doc: fakeDoc(),
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  hub.settle('fishing-candidates', feedHandle());
  hub.settle('loiter-candidates', null);
  assert.deepEqual(
    visiblePrivateRows(section).map((row) => row.attrs['data-private']),
    ['fishing-candidates'],
  );
  const possible = section.element.find(
    (node) => node.attrs.class === 'gev-fishing-possible',
  )[0];
  assert.equal(possible.hidden, false);
});

test('mixed permission, inverted: the loiter mount alone shows only its row', async () => {
  const hub = createPrivateFeedHub();
  const section = createFishingSection({
    doc: fakeDoc(),
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  hub.settle('fishing-candidates', null);
  hub.settle('loiter-candidates', feedHandle());
  assert.deepEqual(
    visiblePrivateRows(section).map((row) => row.attrs['data-private']),
    ['loiter-candidates'],
  );
});

test('a pending mount shows nothing; the row appears only when it settles', async () => {
  const fetchImpl = fetchStub({});
  const hub = createPrivateFeedHub();
  const section = createFishingSection({
    doc: fakeDoc(),
    fetchImpl,
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  // No request of its own: the rows read the mounts, never a gate.
  assert.deepEqual(fetchImpl.calls, []);
  assert.equal(visiblePrivateRows(section).length, 0);
  const possible = section.element.find(
    (node) => node.attrs.class === 'gev-fishing-possible',
  )[0];
  assert.equal(possible.hidden, true);
  assert.equal(possible.attrs['data-authorized'], 'false');

  hub.settle('fishing-candidates', feedHandle());
  assert.deepEqual(
    visiblePrivateRows(section).map((row) => row.attrs['data-private']),
    ['fishing-candidates'],
  );
  assert.equal(possible.hidden, false);
});

test('a row turns its OWN mount off and on with setShow, never destroy/re-fetch', async () => {
  const fetchImpl = fetchStub({});
  const hub = createPrivateFeedHub();
  const handle = feedHandle();
  const section = createFishingSection({
    doc: fakeDoc(),
    fetchImpl,
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  hub.settle('fishing-candidates', handle);
  const box = section.element.find(
    (node) => node.attrs['data-private-toggle'] === 'fishing-candidates',
  )[0];
  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  // The first call is the mount settling shown; the rest are the row's own.
  assert.deepEqual(handle.calls.shown.slice(1), [true, false, true]);
  assert.equal(handle.calls.shown[0], true);
  assert.equal(handle.calls.destroyed, 0, 'hiding never tears the mount down');
  assert.deepEqual(fetchImpl.calls, [], 'and never refetches it');
  assert.equal(hub.status('fishing-candidates').available, true);
  assert.equal(hub.status('fishing-candidates').shown, true);
});

test('a mount that cannot hide refuses the toggle; the row reverts', async () => {
  const hub = createPrivateFeedHub();
  const section = createFishingSection({
    doc: fakeDoc(),
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  hub.settle('loiter-candidates', { destroy() {} });
  const box = section.element.find(
    (node) => node.attrs['data-private-toggle'] === 'loiter-candidates',
  )[0];
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  assert.equal(box.checked, true);
});

test('a renderer refusal is never published as a successful toggle', async () => {
  // The mount says no (returns false): the hub must keep reporting what the
  // map still shows, and the row must follow the hub, not the click.
  const hub = createPrivateFeedHub();
  const section = createFishingSection({
    doc: fakeDoc(),
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  const seen = [];
  hub.subscribe('fishing-candidates', (status) => seen.push(status.shown));
  const refuser = {
    calls: [],
    setShow(visible) {
      refuser.calls.push(visible);
      return false;
    },
  };
  hub.settle('fishing-candidates', refuser);
  const box = section.element.find(
    (node) => node.attrs['data-private-toggle'] === 'fishing-candidates',
  )[0];
  assert.equal(box.checked, true);
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  assert.equal(box.checked, true, 'the row shows the state the map kept');
  assert.equal(hub.status('fishing-candidates').shown, true);
  assert.equal(
    hub.setEnabled('fishing-candidates', false),
    false,
    'a refusal is reported as a refusal, not as success',
  );
  assert.equal(hub.status('fishing-candidates').shown, true);
  assert.deepEqual(refuser.calls, [true, false, false]);
  assert.ok(
    !seen.slice(1).includes(false),
    'no listener ever saw the refused state published',
  );

  // The mount throws instead: same answer, and the throw never escapes.
  const throwHub = createPrivateFeedHub();
  const throwSection = createFishingSection({
    doc: fakeDoc(),
    privateFeeds: subscribeTo(throwHub),
  });
  await throwSection.ready;
  let explode = false;
  throwHub.settle('loiter-candidates', {
    setShow() {
      if (explode) throw new Error('renderer refused');
      return true;
    },
  });
  explode = true;
  assert.equal(throwHub.setEnabled('loiter-candidates', false), false);
  assert.equal(throwHub.status('loiter-candidates').shown, true);
  const loiterBox = throwSection.element.find(
    (node) => node.attrs['data-private-toggle'] === 'loiter-candidates',
  )[0];
  loiterBox.checked = false;
  loiterBox.dispatchEvent({ type: 'change' });
  assert.equal(loiterBox.checked, true, 'a throwing renderer reverts the row');
  assert.equal(throwHub.status('loiter-candidates').shown, true);

  // A legacy mount that returns nothing still counts as success.
  const legacy = createPrivateFeedHub();
  legacy.settle('fishing-candidates', { setShow() {} });
  assert.equal(legacy.setEnabled('fishing-candidates', false), true);
  assert.equal(legacy.status('fishing-candidates').shown, false);
  assert.equal(legacy.setEnabled('fishing-candidates', true), true);
  assert.equal(legacy.status('fishing-candidates').shown, true);
});

test('an async refusal is optimistic only until it settles, then reverts', async () => {
  // The loiter mount's setShow returns a Promise: the row may show the click
  // at once, but a `false` answer must land back on the state the map kept.
  const hub = createPrivateFeedHub();
  const section = createFishingSection({
    doc: fakeDoc(),
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  const answer = deferred();
  const handle = {
    calls: [],
    setShow(visible) {
      handle.calls.push(visible);
      return visible === false ? answer.promise : true;
    },
  };
  hub.settle('fishing-candidates', handle);
  const box = section.element.find(
    (node) => node.attrs['data-private-toggle'] === 'fishing-candidates',
  )[0];
  const seen = [];
  hub.subscribe('fishing-candidates', (status) => seen.push(status.shown));
  box.checked = false; // the click the row already applied optimistically
  assert.equal(
    hub.setEnabled('fishing-candidates', false),
    true,
    'a thenable is an in-flight toggle, not a refusal',
  );
  assert.equal(hub.status('fishing-candidates').shown, false);
  assert.equal(
    box.checked,
    false,
    'the click is not flickered back mid-flight',
  );
  assert.equal(seen.at(-1), false);

  answer.resolve(false);
  await answer.promise;
  await Promise.resolve();
  assert.equal(
    hub.status('fishing-candidates').shown,
    true,
    'the refusal publishes the state the map kept',
  );
  assert.equal(box.checked, true, 'and the row follows the hub');
  assert.equal(seen.at(-1), true);
  assert.deepEqual(handle.calls, [true, false], 'one prime and one switch');
});

test('an async switch that succeeds keeps the requested state', async () => {
  const hub = createPrivateFeedHub();
  const answer = deferred();
  hub.settle('fishing-candidates', {
    setShow: (visible) => (visible === false ? answer.promise : true),
  });
  assert.equal(hub.setEnabled('fishing-candidates', false), true);
  answer.resolve(true);
  await answer.promise;
  await Promise.resolve();
  assert.equal(hub.status('fishing-candidates').shown, false);
  assert.equal(hub.status('fishing-candidates').available, true);
});

test('an async rejection reverts the toggle and never goes unhandled', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const hub = createPrivateFeedHub();
    const answer = deferred();
    hub.settle('fishing-candidates', {
      setShow: (visible) => (visible === false ? answer.promise : true),
    });
    assert.equal(hub.setEnabled('fishing-candidates', false), true);
    assert.equal(hub.status('fishing-candidates').shown, false);
    answer.reject(new Error('enable failed'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(
      hub.status('fishing-candidates').shown,
      true,
      'a rejected switch is a refusal',
    );
    assert.deepEqual(unhandled, [], 'the promise was handled');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a stale async answer never moves a newer switch', async () => {
  const hub = createPrivateFeedHub();
  const answers = [];
  const handle = {
    setShow() {
      const answer = deferred();
      answers.push(answer);
      return answer.promise;
    },
  };
  hub.settle('fishing-candidates', handle);
  assert.equal(answers.length, 1, 'the mount primes with one show');
  answers[0].resolve(true);
  assert.equal(hub.setEnabled('fishing-candidates', false), true);
  assert.equal(hub.setEnabled('fishing-candidates', true), true);
  assert.equal(hub.status('fishing-candidates').shown, true);

  // The OLDER hide fails after the newer show was requested: its verdict is
  // about a state the user already replaced.
  answers[1].resolve(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(hub.status('fishing-candidates').shown, true);

  answers[2].resolve(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(hub.status('fishing-candidates').shown, true);
});

test('destroy publishes unavailable but keeps the row subscribed for a remount', async () => {
  const hub = createPrivateFeedHub();
  const section = createFishingSection({
    doc: fakeDoc(),
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  const first = feedHandle();
  hub.settle('fishing-candidates', first);
  const seen = [];
  hub.subscribe('fishing-candidates', (status) => seen.push(status.available));
  assert.deepEqual(
    visiblePrivateRows(section).map((row) => row.attrs['data-private']),
    ['fishing-candidates'],
  );

  hub.destroy('fishing-candidates');
  assert.equal(first.calls.destroyed, 1, 'the released mount is torn down');
  assert.equal(hub.status('fishing-candidates').available, false);
  assert.equal(seen.at(-1), false, 'teardown is published, not silent');
  assert.deepEqual(
    visiblePrivateRows(section),
    [],
    'the row goes with the layer the map no longer has',
  );

  // The hub outlives the phase: the SAME subscription hears the remount.
  const second = feedHandle();
  hub.settle('fishing-candidates', second);
  assert.equal(seen.at(-1), true);
  assert.deepEqual(
    visiblePrivateRows(section).map((row) => row.attrs['data-private']),
    ['fishing-candidates'],
  );
  const box = section.element.find(
    (node) => node.attrs['data-private-toggle'] === 'fishing-candidates',
  )[0];
  assert.equal(box.checked, true);
  assert.equal(box.disabled, false);
});

test('a rejected switch from a released mount cannot touch the new handle', async () => {
  const hub = createPrivateFeedHub();
  const pending = deferred();
  const oldHandle = {
    setShow: (visible) => (visible === false ? pending.promise : true),
  };
  hub.settle('fishing-candidates', oldHandle);
  assert.equal(hub.setEnabled('fishing-candidates', false), true);
  // The phase is torn down while its hide is still in flight, and a new mount
  // takes the row before the old answer arrives.
  hub.destroy('fishing-candidates');
  const fresh = feedHandle();
  hub.settle('fishing-candidates', fresh);
  pending.reject(new Error('enable failed after teardown'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(hub.status('fishing-candidates').available, true);
  assert.equal(hub.status('fishing-candidates').shown, true);
  assert.deepEqual(fresh.calls.shown, [true], 'the new mount is never hidden');
});

test('the private labels and caveats are translated at render time', async () => {
  setMessageOverrides({
    en: {
      'Fishing candidates': 'Fishing marks (host)',
      'Private marks, this login only.': 'Only this session sees these marks.',
    },
  });
  try {
    const section = createFishingSection({ doc: fakeDoc() });
    await section.ready;
    const names = section.element
      .find((node) => node.attrs.class === 'gev-fishing-name')
      .map((node) => node.textContent);
    assert.ok(names.includes('Fishing marks (host)'));
    const caveats = section.element
      .find((node) => node.attrs.class === 'gev-fishing-caveat')
      .map((node) => node.textContent);
    assert.deepEqual(caveats, [
      'Only this session sees these marks.',
      'Only this session sees these marks.',
    ]);
    const box = section.element.find(
      (node) => node.attrs['data-private-toggle'] === 'fishing-candidates',
    )[0];
    assert.equal(box.attrs['aria-label'], 'Fishing marks (host)');
  } finally {
    setMessageOverrides({});
  }
});

test('destroying the block unsubscribes the rows from the feed hub', async () => {
  const hub = createPrivateFeedHub();
  const section = createFishingSection({
    doc: fakeDoc(),
    privateFeeds: subscribeTo(hub),
  });
  await section.ready;
  const rows = () =>
    section.element.find((node) => node.attrs['data-private'] !== undefined);
  section.destroy();
  hub.settle('fishing-candidates', feedHandle());
  // The detached block is not repainted: its rows keep the last state.
  assert.equal(rows().length, 2);
  assert.equal(rows().filter((row) => row.hidden !== true).length, 0);
});

test('the private copy names no allow-list group or account', async () => {
  const section = createFishingSection({ doc: fakeDoc() });
  await section.ready;
  const text = section.element
    .find(() => true)
    .map((node) => `${node.textContent} ${JSON.stringify(node.attrs)}`)
    .join(' ')
    .toLowerCase();
  for (const leaked of ['byrdit/audis', 'audis', 'allow-list', 'allowlist'])
    assert.ok(!text.includes(leaked), `private copy leaks ${leaked}`);
});

test('the block collapses and expands without losing its rows', () => {
  const doc = fakeDoc({ rows: [dataRow('byrdit-ocean-wrecks')] });
  const section = createFishingSection({ doc, autoLoad: false });
  const head = section.element.children[0];
  const body = section.element.children[1];
  assert.equal(head.attrs['aria-expanded'], 'true');
  head.click();
  assert.equal(head.attrs['aria-expanded'], 'false');
  assert.equal(section.element.attrs['data-expanded'], 'false');
  assert.equal(body.hidden, true);
  head.click();
  assert.equal(body.hidden, false);
  assert.equal(
    section.element.find((node) => node.attrs['data-layer'] !== undefined)
      .length,
    10,
  );
});

test('the card mounts one Fishing block ahead of the rows, never two', () => {
  const doc = fakeDoc();
  const body = new Node('div');
  const card = { body, show() {}, hide() {}, isOpen: () => true };
  const panel = new Node('div');
  let seen = null;
  const options = {
    doc,
    state: { layers: [] },
    onEnabled() {},
    onOpacity() {},
    fishing: { autoLoad: false },
  };
  const deps = {
    ensureCard: () => card,
    create: (opts) => {
      seen = opts;
      opts.container.append(panel);
      return {
        element: panel,
        update() {},
        setVisible() {},
        destroy() {
          panel.purged = true;
          panel.remove();
        },
      };
    },
  };
  const first = createOverlaysMenuPanel(options, deps);
  const second = createOverlaysMenuPanel(options, deps);
  const sections = body.find((node) => node.attrs.id === FISHING_SECTION_ID);
  assert.equal(sections.length, 1, 'a second mount replaces the first block');
  assert.equal(seen.container, body);
  assert.equal(seen.embedded, true);
  assert.equal(seen.grouped, true);
  assert.equal(body.children[0], sections[0], 'Fishing stays first');
  first.destroy();
  second.destroy();
  assert.equal(panel.purged, true);
  assert.equal(
    body.find((node) => node.attrs.id === FISHING_SECTION_ID).length,
    0,
    'the section leaves with the panel',
  );
});

test('a DATA LAYERS link opens the original panel and pre-fills its own search', () => {
  const doc = fakeDoc();
  const dataPanel = new Node('div');
  dataPanel.setAttribute('class', 'panel-collapsible collapsed');
  const collapse = new Node('button');
  collapse.setAttribute('class', 'panel-collapse-btn');
  collapse.addEventListener('click', () => {
    dataPanel.setAttribute('class', 'panel-collapsible');
  });
  dataPanel.append(collapse);
  const finder = createLayerFinder();
  bindLayerFinder(doc.__list, finder);
  doc.getElementById = (id) =>
    id === 'data-panel' ? dataPanel : id === 'data-toggles' ? doc.__list : null;
  assert.equal(openDataLayers(doc, 'wrecks'), true);
  assert.equal(dataPanel.getAttribute('class'), 'panel-collapsible');
  assert.equal(finder.inputs().query, 'wrecks');

  // The bridge reads and presses the same rows the panel paints.
  const row = dataRow('byrdit-ocean-reefs');
  doc.__list.append(row);
  const bridge = createDataRowBridge(doc);
  assert.equal(bridge.isEnabled('byrdit-ocean-reefs'), false);
  bridge.setEnabled('byrdit-ocean-reefs', true);
  assert.equal(bridge.isEnabled('byrdit-ocean-reefs'), true);
  assert.equal(bridge.opacity('byrdit-ocean-reefs'), 1);
  // The range is a percent slider, so 0.4 must land as 40 on its own scale.
  assert.equal(bridge.setOpacity('byrdit-ocean-reefs', 0.4), true);
  assert.equal(row.querySelector('input[type="range"]').value, '40');
  assert.equal(bridge.opacity('byrdit-ocean-reefs'), 0.4);
  // Real DOM semantics: the input event the row listens for is an Event.
  const [event] = row.querySelector('input[type="range"]').events;
  assert.ok(event instanceof Event, 'a real Event, not a plain object');
  assert.equal(event.type, 'input');
  assert.equal(event.bubbles, true);
  assert.equal(bridge.setEnabled('byrdit-ocean-missing', true), false);
  assert.equal(bridge.opacity('byrdit-ocean-missing'), null);
  assert.equal(bridge.setOpacity('byrdit-ocean-missing', 0.5), false);
});

// ---- Moved runtime chart rows: one control per layer in the card ----------

/** A Map layers overlay row, as the panel paints it. */
function overlayRow(id, { enabled = false, opacity = 100 } = {}) {
  const row = new Node('div');
  row.setAttribute('class', 'gev-ov-row');
  row.setAttribute('data-overlay', id);
  const box = new Node('input');
  box.setAttribute('type', 'checkbox');
  box.checked = enabled;
  const range = new Node('input');
  range.setAttribute('type', 'range');
  range.setAttribute('min', '0');
  range.setAttribute('max', '100');
  range.value = String(opacity);
  row.append(box, range);
  return row;
}

test('a runtime chart row is moved in, never duplicated', () => {
  const home = new Node('section');
  const lake = overlayRow('lake-depth', { enabled: true, opacity: 40 });
  const bay = overlayRow('gc-bay-depth', { enabled: false, opacity: 100 });
  home.append(lake, bay);
  const offered = [
    {
      id: 'lake-depth',
      label: 'TWDB lake depth',
      enabled: true,
      opacity: 0.4,
      element: lake,
    },
    {
      id: 'gc-bay-depth',
      label: 'Bay depth (GC)',
      enabled: false,
      opacity: 1,
      element: bay,
    },
  ];
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    overlays: {
      rows: () => offered,
      setEnabled: () => {},
      setOpacity: () => {},
    },
  });
  // The panel's own row objects are in the block, once each...
  const moved = section.element.find(
    (node) => node.attrs['data-fishing-chart'] === 'true',
  );
  assert.deepEqual(moved, [lake, bay], 'panel rows, in panel order');
  // ...and no second checkbox was built for either overlay.
  const boxes = section.element.find(
    (node) =>
      node.attrs.type === 'checkbox' &&
      (node.attrs['data-overlay-toggle'] !== undefined ||
        node === lake.children[0] ||
        node === bay.children[0]),
  );
  assert.equal(boxes.length, 2, "one toggle per chart, the panel's own");
  assert.equal(
    section.element.find((node) => node.attrs['data-overlay-row'] !== undefined)
      .length,
    0,
    'no synthesized duplicate row',
  );
  // The moved rows show live state, in the panel's own order.
  assert.equal(lake.children[0].checked, true);
  assert.equal(lake.children[1].value, '40');
});

test('a rebuilt or destroyed block hands the borrowed rows back', () => {
  const home = new Node('section');
  const lake = overlayRow('lake-depth', { enabled: true, opacity: 40 });
  home.append(lake);
  const offered = [
    {
      id: 'lake-depth',
      label: 'TWDB lake depth',
      enabled: true,
      opacity: 0.4,
      element: lake,
    },
  ];
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    overlays: {
      rows: () => offered,
      setEnabled: () => {},
      setOpacity: () => {},
    },
  });
  section.update({ overlays: [] });
  assert.ok(
    home.children.includes(lake),
    'back in the panel when no longer offered',
  );
  section.destroy();
  assert.ok(home.children.includes(lake), 'never deleted with the section');
});

test('a chart row with no opacity paints full, on build and on every update', () => {
  // The runtime can offer a chart with no opacity of its own; that is 100%,
  // never 0%: the previous update path painted a missing value as invisible.
  const offered = [
    { id: 'lake-depth', label: 'TWDB lake depth', enabled: true },
  ];
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    overlays: {
      rows: () => offered,
      setEnabled: () => {},
      setOpacity: () => {},
    },
  });
  const range = section.element.find(
    (node) => node.attrs['data-overlay-opacity'] === 'lake-depth',
  )[0];
  assert.equal(range.value, '100', 'a missing opacity is full, not invisible');
  section.update();
  assert.equal(range.value, '100', 'the update path uses the same default');
});

test('an async catalog refusal reverts the ocean row to live state', async () => {
  const enabled = { [OCEAN_ROWS[0].id]: false };
  const manager = {
    layers: { has: (id) => id in enabled },
    isEnabled: (id) => enabled[id] === true,
    // The real catalog answers later, and a refused enable rejects.
    setEnabled: () => Promise.reject(new Error('layer refused')),
  };
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    layerRows: createOceanCatalogRows({ getManager: () => manager }),
  });
  const box = section.element.find(
    (node) => node.attrs['data-layer-toggle'] === OCEAN_ROWS[0].id,
  )[0];
  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(box.checked, false, 'a refused enable never stays painted');
  assert.equal(section.element.children.length > 0, true, 'the block survives');
});

test('catalog controls drive the data manager, not the painted DOM', () => {
  const calls = [];
  const layerRows = createLayerStateAdapter({
    rows: () => [{ id: OCEAN_ROWS[0].id, enabled: false, opacity: 0.8 }],
    setEnabled: (id, on) => calls.push(['enable', id, on]),
    setOpacity: (id, value) => calls.push(['opacity', id, value]),
  });
  // No DATA LAYERS row is painted anywhere in this document.
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    layerRows,
  });
  const box = section.element.find(
    (node) => node.attrs['data-layer-toggle'] === OCEAN_ROWS[0].id,
  )[0];
  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  assert.deepEqual(calls, [['enable', OCEAN_ROWS[0].id, true]]);
  assert.equal(box.checked, true, 'no revert: the manager accepted it');
  section.update();
  assert.equal(box.checked, false, 'the manager state is what the row shows');
});

test('no opacity slider where the catalog has no opacity control', () => {
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    layerRows: createLayerStateAdapter({
      rows: () => [{ id: OCEAN_ROWS[0].id, enabled: true }],
      setEnabled: () => {},
    }),
  });
  const slider = section.element.find(
    (node) => node.attrs['data-layer-opacity'] === OCEAN_ROWS[0].id,
  )[0];
  assert.equal(slider.hidden, true);
});

test('the block groups structures first, then the private gate, then context', () => {
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    overlays: { rows: () => [], setEnabled: () => {}, setOpacity: () => {} },
  });
  const subheads = section.element.find(
    (node) => node.attrs.class === 'gev-fishing-subhead',
  );
  // Owner order: what is FOUND (charted structures), then what is POSSIBLE
  // (the private gate), then the context the water itself provides.
  assert.deepEqual(
    subheads.map((node) => node.textContent),
    [
      'Structures found',
      'Possible structures',
      'Context layers',
      'Sea-floor charts',
    ],
  );
  const boat = section.element.find(
    (node) => node.attrs['data-open-panel'] === 'boat-history-panel',
  )[0];
  const order = section.element.find((node) => true);
  assert.ok(
    order.indexOf(boat) > order.indexOf(subheads[subheads.length - 1]),
    "Boat history is the block's last group, after every subhead",
  );
});

/** The element carrying a class, however many classes it carries. */
const withClass = (section, cls) =>
  section.element.find((node) =>
    String(node.attrs.class ?? '')
      .split(/\s+/)
      .includes(cls),
  );

/** The `data-layer` ids a group owns, in DOM order. */
const groupIds = (section, cls) => {
  const wrap = withClass(section, cls)[0];
  assert.ok(wrap, `the ${cls} group exists`);
  return wrap
    .find((node) => node.attrs['data-layer'] !== undefined)
    .map((row) => row.attrs['data-layer']);
};

test('"Structures found" holds exactly the charted structures', () => {
  const section = createFishingSection({ doc: fakeDoc(), autoLoad: false });
  const structures = groupIds(section, 'gev-fishing-structures');
  const context = groupIds(section, 'gev-fishing-context');
  // Membership, by the catalog's own ids: wrecks/obstructions, reefs,
  // platforms and the charted pipelines.
  assert.deepEqual(structures, [
    'byrdit-ocean-wrecks',
    'byrdit-ocean-reefs',
    'byrdit-ocean-platforms',
    'byrdit-ocean-pipelines',
  ]);
  // ...and every other ocean layer is context, never a structure.
  assert.deepEqual(context, [
    'byrdit-ocean-buoys',
    'byrdit-ocean-depth',
    'byrdit-ocean-charted-depth',
    'byrdit-ocean-sst',
    'byrdit-ocean-chlorophyll',
    'byrdit-ocean-currents',
  ]);
  assert.equal(structures.length + context.length, OCEAN_LAYERS.length);
  assert.deepEqual(
    [...structures, ...context],
    OCEAN_LAYERS.map((layer) => layer.id),
    'every ocean layer is drawn once, in catalog order',
  );
  for (const id of structures)
    assert.ok(!context.includes(id), `${id} is drawn in one group only`);

  // The labels are the catalog's own names, so the grouping reads correctly.
  const names = withClass(section, 'gev-fishing-structures')[0]
    .find((node) => node.attrs.class === 'gev-fishing-name')
    .map((node) => node.textContent);
  assert.deepEqual(names, [
    'US Wrecks & Obstructions',
    'Artificial Reefs',
    'Gulf Oil & Gas Platforms',
    'Gulf Pipelines',
  ]);
  // Semantic guard: nothing in the context group names a structure.
  const contextNames = withClass(section, 'gev-fishing-context')[0]
    .find((node) => node.attrs.class === 'gev-fishing-name')
    .map((node) => node.textContent);
  for (const name of contextNames)
    assert.ok(
      !/wreck|reef|platform|pipeline|obstruction/i.test(name),
      `${name} is not a structure`,
    );
  for (const name of names)
    assert.ok(
      /wreck|reef|platform|pipeline/i.test(name),
      `${name} is a structure`,
    );
});

test('the private gate sits between the structures and the context', () => {
  const section = createFishingSection({ doc: fakeDoc(), autoLoad: false });
  const order = section.element.find((node) => true);
  const possible = withClass(section, 'gev-fishing-possible')[0];
  const structures = withClass(section, 'gev-fishing-structures')[0];
  const context = withClass(section, 'gev-fishing-context')[0];
  assert.ok(order.indexOf(structures) < order.indexOf(possible));
  assert.ok(order.indexOf(possible) < order.indexOf(context));
});

test('a slider enabled after the build still drives its layer', () => {
  const calls = [];
  let supports = false;
  const id = OCEAN_ROWS[0].id;
  const layerRows = {
    get supportsOpacity() {
      return supports;
    },
    isEnabled: () => false,
    setEnabled: () => true,
    opacity: () => 0.7,
    setOpacity: (layerId, value) => {
      calls.push([layerId, value]);
      return true;
    },
  };
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    layerRows,
  });
  const slider = section.element.find(
    (node) => node.attrs['data-layer-opacity'] === id,
  )[0];
  const out = section.element.find(
    (node) => node.attrs.class === 'gev-fishing-opacity',
  )[0];
  assert.equal(slider.hidden, true, 'no model yet: no slider');
  // The app's data phase lands the opacity model after the row was built.
  supports = true;
  section.sync();
  assert.equal(
    slider.hidden,
    false,
    'the slider is offered once a model owns it',
  );
  assert.equal(slider.value, '70', 'and it shows the model value');
  slider.value = '40';
  slider.dispatchEvent({ type: 'input' });
  assert.deepEqual(calls, [[id, 0.4]], 'the late slider drives the layer');
  assert.equal(out.textContent, '40%');
});

test('a refused opacity write shows the live value again', () => {
  const id = OCEAN_ROWS[0].id;
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    layerRows: {
      supportsOpacity: true,
      isEnabled: () => false,
      setEnabled: () => true,
      opacity: () => 0.6,
      setOpacity: () => false,
    },
  });
  const slider = section.element.find(
    (node) => node.attrs['data-layer-opacity'] === id,
  )[0];
  const out = section.element.find(
    (node) => node.attrs.class === 'gev-fishing-opacity',
  )[0];
  slider.value = '10';
  slider.dispatchEvent({ type: 'input' });
  assert.equal(slider.value, '60', 'the refused value is not shown');
  assert.equal(out.textContent, '60%');
});

test('opening the block re-reads the catalog that arrived while collapsed', () => {
  const doc = fakeDoc();
  let published = null;
  const rows = createOceanCatalogRows({
    getManager: () => published?.dataManager ?? null,
    getOpacity: () => published?.opacity ?? null,
    fallback: createDataRowBridge(doc),
  });
  const section = createFishingSection({
    doc,
    autoLoad: false,
    layerRows: rows,
  });
  const id = OCEAN_ROWS[0].id;
  const box = section.element.find(
    (node) => node.attrs['data-layer-toggle'] === id,
  )[0];
  const slider = section.element.find(
    (node) => node.attrs['data-layer-opacity'] === id,
  )[0];
  const head = section.element.children[0];
  head.click(); // collapse
  published = {
    dataManager: fakeCatalog({ [id]: true }),
    opacity: fakeOpacity({ [id]: 0.3 }),
  };
  head.click(); // open again
  assert.equal(box.checked, true);
  assert.equal(slider.hidden, false);
  assert.equal(slider.value, '30');
});

// ---- The card's one search box reaches the moved chart rows ---------------

test('a chart row the panel moves back is claimed again, exactly once', () => {
  const home = new Node('section');
  const lake = overlayRow('lake-depth', { enabled: true, opacity: 40 });
  home.append(lake);
  const offered = [
    {
      id: 'lake-depth',
      label: 'TWDB lake depth',
      enabled: true,
      opacity: 0.4,
      element: lake,
    },
  ];
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    overlays: {
      rows: () => offered,
      setEnabled: () => {},
      setOpacity: () => {},
    },
  });
  const list = section.element.find((node) =>
    String(node.attrs.class ?? '')
      .split(/\s+/)
      .includes('gev-fishing-chart-rows'),
  )[0];
  assert.equal(lake.parent, list, 'the borrowed row is in the Fishing list');
  // The Map layers panel's own update appends its row back into its group.
  // (A real append moves the node; the fake tree needs the remove spelled out.)
  home.append(lake);
  list.children = list.children.filter((child) => child !== lake);
  section.update({ overlays: offered });
  assert.equal(lake.parent, list, 'the block claims its chart row back');
  assert.equal(
    section.element.find((node) => node === lake).length,
    1,
    'and there is still exactly one copy of it',
  );
});

test('the card search filters the borrowed chart rows too', () => {
  const home = new Node('section');
  const lake = overlayRow('lake-depth');
  const bay = overlayRow('gc-bay-depth');
  home.append(lake, bay);
  const offered = [
    {
      id: 'lake-depth',
      label: 'TWDB lake depth',
      enabled: true,
      opacity: 1,
      element: lake,
    },
    {
      id: 'gc-bay-depth',
      label: 'Bay depth (GC)',
      enabled: false,
      opacity: 1,
      element: bay,
    },
  ];
  const section = createFishingSection({
    doc: fakeDoc(),
    autoLoad: false,
    overlays: {
      rows: () => offered,
      setEnabled: () => {},
      setOpacity: () => {},
    },
  });
  section.setQuery('lake');
  assert.equal(lake.hidden, false, 'the matching chart row stays');
  assert.equal(bay.hidden, true, 'the non-matching one is filtered');
  section.update({ overlays: offered });
  assert.equal(bay.hidden, true, 'a state update keeps the search applied');
  section.setQuery('');
  assert.equal(bay.hidden, false, 'clearing the search brings it back');
});

test('the search also filters the ocean groups, never the whole block', () => {
  const section = createFishingSection({ doc: fakeDoc(), autoLoad: false });
  const id = OCEAN_ROWS[0].id;
  const wrecks = section.element.find(
    (node) => node.attrs['data-layer'] === id,
  )[0];
  const depth = section.element.find(
    (node) => node.attrs['data-layer'] === 'byrdit-ocean-depth',
  )[0];
  section.setQuery('wrecks');
  assert.equal(wrecks.hidden, false);
  assert.equal(depth.hidden, true);
  assert.equal(
    withClass(section, 'gev-fishing-context')[0].hidden,
    true,
    'a group with no match is hidden',
  );
  section.setQuery('');
  assert.equal(depth.hidden, false);
  assert.equal(withClass(section, 'gev-fishing-context')[0].hidden, false);
});

// ---- Ocean rows over the application layer catalog ------------------------

/** A layer-state manager with the contract the app's data manager has. */
function fakeCatalog(entries = {}) {
  const layers = new Map(
    Object.entries(entries).map(([id, on]) => [id, Boolean(on)]),
  );
  const calls = [];
  return {
    layers,
    calls,
    isEnabled: (id) => layers.get(id) === true,
    setEnabled(id, on, opts = {}) {
      calls.push([id, Boolean(on), opts.origin ?? null]);
      layers.set(id, Boolean(on));
    },
  };
}

/** A per-layer opacity model with the contract opacityModel.js has. */
function fakeOpacity(entries = {}) {
  const values = new Map(Object.entries(entries));
  const writes = [];
  return {
    values,
    writes,
    has: (id) => values.has(id),
    get: (id) => (values.has(id) ? values.get(id) : 1),
    set(id, value) {
      writes.push([id, value]);
      values.set(id, value);
    },
  };
}

test('the ocean adapter reads and writes the catalog, and only its own ids', () => {
  const id = OCEAN_ROWS[0].id;
  const manager = fakeCatalog({ [id]: false });
  const model = fakeOpacity({ [id]: 1 });
  const rows = createOceanCatalogRows({
    getManager: () => manager,
    getOpacity: () => model,
  });
  assert.equal(rows.supportsOpacity, true);
  assert.equal(rows.isEnabled(id), false, 'the manager is the state');
  assert.equal(rows.setEnabled(id, true), true);
  assert.deepEqual(manager.calls, [[id, true, 'user']], 'the user-intent lane');
  assert.equal(rows.isEnabled(id), true);
  assert.equal(rows.opacity(id), 1);
  assert.equal(rows.setOpacity(id, 0.4), true);
  assert.deepEqual(model.writes.at(-1), [id, 0.4]);
  assert.equal(rows.opacity(id), 0.4);
  // The model clamps to a fraction: a slider can never dim past its range.
  rows.setOpacity(id, 1.7);
  assert.equal(model.writes.at(-1)[1], 1);
  rows.setOpacity(id, -3);
  assert.equal(model.writes.at(-1)[1], 0);
  rows.setOpacity(id, 'nope');
  assert.equal(model.writes.length, 3, 'a non-number writes nothing');

  // A layer the catalog does not register has no row state and no write.
  const before = manager.calls.length;
  assert.equal(rows.isEnabled('byrdit-ocean-missing'), null);
  assert.equal(rows.setEnabled('byrdit-ocean-missing', true), false);
  assert.equal(rows.opacity('byrdit-ocean-missing'), null);
  assert.equal(rows.setOpacity('byrdit-ocean-missing', 0.5), false);
  assert.equal(
    manager.calls.length,
    before,
    'nothing outside the catalog moves',
  );
  assert.equal(model.writes.length, 3);
});

test('a catalog that arrives late is followed on the next paint', () => {
  const doc = fakeDoc();
  let published = null;
  const rows = createOceanCatalogRows({
    getManager: () => published?.dataManager ?? null,
    getOpacity: () => published?.opacity ?? null,
    fallback: createDataRowBridge(doc),
  });
  // No catalog yet: the fallback has no painted row either, so rows are blank.
  assert.equal(rows.isEnabled(OCEAN_ROWS[0].id), null);
  assert.equal(rows.opacity(OCEAN_ROWS[0].id), null);
  const section = createFishingSection({
    doc,
    autoLoad: false,
    layerRows: rows,
  });
  const id = OCEAN_ROWS[0].id;
  const box = section.element.find(
    (node) => node.attrs['data-layer-toggle'] === id,
  )[0];
  const slider = section.element.find(
    (node) => node.attrs['data-layer-opacity'] === id,
  )[0];
  assert.equal(box.checked, false);
  assert.equal(slider.hidden, true, 'no slider before a model owns the layer');

  // The app's data phase runs now and publishes the real owners.
  const manager = fakeCatalog({ [id]: true });
  const model = fakeOpacity({ [id]: 0.5 });
  published = { dataManager: manager, opacity: model };
  section.update();
  assert.equal(box.checked, true, 'the manager state is what the row shows');
  assert.equal(slider.hidden, false);
  assert.equal(slider.value, '50');
  // ...and the row now writes through that catalog.
  box.checked = false;
  box.dispatchEvent({ type: 'change' });
  assert.deepEqual(manager.calls, [[id, false, 'user']]);
  assert.equal(section.element.find(() => true).includes(box), true);

  // Without either owner there is no opacity control to offer.
  const bare = createOceanCatalogRows({ getManager: () => manager });
  assert.equal(bare.supportsOpacity, false);
});

test('the Map layers Fishing block drives the catalog that arrives after mount', () => {
  const doc = fakeDoc();
  doc.defaultView = {}; // the scene phase: the data phase has not run yet
  const body = new Node('div');
  const card = { body, show() {}, hide() {}, isOpen: () => true };
  const panelEl = new Node('div');
  const options = {
    doc,
    state: { layers: [] },
    onEnabled() {},
    onOpacity() {},
    fishing: { autoLoad: false },
  };
  const deps = {
    ensureCard: () => card,
    create: (opts) => {
      opts.container.append(panelEl);
      return {
        element: panelEl,
        update() {},
        setVisible() {},
        destroy() {
          panelEl.remove();
        },
      };
    },
  };
  const panel = createOverlaysMenuPanel(options, deps);
  const section = body.find((node) => node.attrs.id === FISHING_SECTION_ID)[0];
  const id = OCEAN_ROWS[0].id;
  const box = section.find((node) => node.attrs['data-layer-toggle'] === id)[0];
  const slider = section.find(
    (node) => node.attrs['data-layer-opacity'] === id,
  )[0];
  assert.equal(box.checked, false, 'nothing to drive at mount');

  // The app publishes its catalog AFTER this block is already in the card.
  const manager = fakeCatalog({ [id]: false });
  const model = fakeOpacity({ [id]: 1 });
  doc.defaultView.__gevLayerCatalog = { dataManager: manager, opacity: model };
  panel.update({ layers: [] });

  box.checked = true;
  box.dispatchEvent({ type: 'change' });
  assert.deepEqual(manager.calls, [[id, true, 'user']]);
  assert.equal(box.checked, true, 'no revert once the catalog answers');
  slider.value = '40';
  slider.dispatchEvent({ type: 'input' });
  assert.deepEqual(model.writes.at(-1), [id, 0.4]);
  assert.equal(slider.hidden, false);

  // The catalog stays the single owner: its state repaints the row.
  manager.setEnabled(id, false);
  panel.update({ layers: [] });
  assert.equal(box.checked, false);
  panel.destroy();
  assert.equal(
    body.find((node) => node.attrs.id === FISHING_SECTION_ID).length,
    0,
  );
});

test('the card search box and the card opening both reach the Fishing block', () => {
  const doc = fakeDoc();
  const body = new Node('div');
  const card = { body, show() {}, hide() {}, isOpen: () => true };
  const panelEl = new Node('div');
  let seen = null;
  const options = {
    doc,
    state: { layers: [] },
    onEnabled() {},
    onOpacity() {},
    fishing: { autoLoad: false },
  };
  const deps = {
    ensureCard: () => card,
    create: (opts) => {
      seen = opts;
      opts.container.append(panelEl);
      return {
        element: panelEl,
        update() {},
        setVisible() {},
        destroy() {
          panelEl.remove();
        },
      };
    },
  };
  const panel = createOverlaysMenuPanel(options, deps);
  const section = body.find((node) => node.attrs.id === FISHING_SECTION_ID)[0];
  const id = OCEAN_ROWS[0].id;
  const row = section.find((node) => node.attrs['data-layer'] === id)[0];
  assert.equal(typeof seen.onQuery, 'function', 'the panel reports its search');
  seen.onQuery('depth');
  assert.equal(row.hidden, true, 'the one search box hides a non-match');
  seen.onQuery('');
  assert.equal(row.hidden, false);
  // Opening the card re-syncs the block from the catalog published since.
  doc.defaultView = {
    __gevLayerCatalog: {
      dataManager: fakeCatalog({ [id]: true }),
      opacity: null,
    },
  };
  panel.setVisible(true);
  const box = section.find((node) => node.attrs['data-layer-toggle'] === id)[0];
  assert.equal(box.checked, true, 'the open card shows the live state');
  panel.destroy();
});

// ---- The ocean rows follow the catalog's own activity ----------------------

/** A data manager that reports its changes, like LayerLifecycle does. */
function liveCatalog(entries = {}) {
  const base = fakeCatalog(entries);
  const listeners = new Set();
  return {
    ...base,
    listeners,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Another owner moves the layer: the state and the report are one step. */
    move(id, on) {
      base.layers.set(id, Boolean(on));
      for (const listener of [...listeners])
        listener({ type: 'enabled', layerId: id });
    },
    report(change) {
      for (const listener of [...listeners]) listener(change);
    },
  };
}

/** A per-layer opacity model that reports its changes, like opacityModel.js. */
function liveOpacity(entries = {}) {
  const base = fakeOpacity(entries);
  const listeners = new Set();
  return {
    ...base,
    listeners,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    move(id, value) {
      base.values.set(id, value);
      for (const listener of [...listeners]) listener(id, value);
    },
  };
}

/** The ocean row the tests drive, and its two controls, out of one section. */
function oceanControls(section, id) {
  const box = section.element.find(
    (node) => node.attrs['data-layer-toggle'] === id,
  )[0];
  const row = box.parent.parent;
  const slider = row.find((node) => node.attrs['data-layer-opacity'] === id)[0];
  const out = row.find((node) =>
    String(node.attrs.class ?? '')
      .split(/\s+/)
      .includes('gev-fishing-opacity'),
  )[0];
  return { box, slider, out };
}

test('an ocean row follows the catalog another owner moves', () => {
  const doc = fakeDoc();
  const id = OCEAN_ROWS[0].id;
  const manager = liveCatalog({ [id]: false });
  const model = liveOpacity({ [id]: 1 });
  const rows = createOceanCatalogRows({
    getManager: () => manager,
    getOpacity: () => model,
  });
  const section = createFishingSection({
    doc,
    autoLoad: false,
    layerRows: rows,
  });
  const { box, slider, out } = oceanControls(section, id);
  assert.equal(box.checked, false);
  assert.equal(slider.value, '100');

  // A Data Layers row moves the same layer: this card was never poked, and its
  // switch must still show what the map now draws.
  manager.move(id, true);
  assert.equal(box.checked, true, 'the row followed the catalog');
  // The opacity slider is owned by the data phase, not by this card.
  model.move(id, 0.25);
  assert.equal(slider.value, '25');
  assert.equal(out.textContent, '25%');

  // Activity for a layer this block does not own is not its news.
  const other = OCEAN_ROWS[1].id;
  manager.move(other, true);
  assert.equal(box.checked, true);
  section.destroy();
});

test('a replaced catalog is followed and the one it replaced is let go', () => {
  const doc = fakeDoc();
  const id = OCEAN_ROWS[0].id;
  const first = {
    dataManager: liveCatalog({ [id]: true }),
    opacity: liveOpacity({ [id]: 0.5 }),
  };
  let published = first;
  const rows = createOceanCatalogRows({
    getManager: () => published?.dataManager ?? null,
    getOpacity: () => published?.opacity ?? null,
  });
  const section = createFishingSection({
    doc,
    autoLoad: false,
    layerRows: rows,
  });
  const { box, slider } = oceanControls(section, id);
  assert.equal(box.checked, true);
  assert.equal(slider.value, '50');

  // A remount publishes a replacement catalog: the live one owns the row.
  const next = {
    dataManager: liveCatalog({ [id]: false }),
    opacity: liveOpacity({ [id]: 0.2 }),
  };
  published = next;
  section.update();
  assert.equal(box.checked, false, 'the live catalog is what the row shows');
  assert.equal(slider.value, '20');
  assert.equal(
    first.dataManager.listeners.size,
    0,
    'the replaced owner is let go',
  );
  assert.equal(first.opacity.listeners.size, 0);

  // The catalog that is gone changes nothing; the one that owns does.
  first.dataManager.move(id, true);
  assert.equal(box.checked, false);
  next.dataManager.move(id, true);
  assert.equal(box.checked, true);

  section.destroy();
  assert.equal(
    next.dataManager.listeners.size,
    0,
    'teardown releases the owners',
  );
  assert.equal(next.opacity.listeners.size, 0);
});

// ---- Round four: the catalog's own lanes ----------------------------------

test('the rows follow visibility activity, never the data tick firehose', () => {
  const id = OCEAN_ROWS[0].id;
  const activity = [];
  const raw = [];
  const manager = {
    ...fakeCatalog({ [id]: false }),
    subscribeActivity(listener) {
      activity.push(listener);
      return () => {
        const at = activity.indexOf(listener);
        if (at >= 0) activity.splice(at, 1);
      };
    },
    subscribe(listener) {
      raw.push(listener);
      return () => {
        const at = raw.indexOf(listener);
        if (at >= 0) raw.splice(at, 1);
      };
    },
  };
  const rows = createOceanCatalogRows({ getManager: () => manager });
  const seen = [];
  const off = rows.subscribe(() => seen.push(1));
  // The lifecycle implements BOTH lanes; the typed one is preferred, because
  // the raw one also carries every data tick.
  assert.equal(activity.length, 1, 'the typed lane is the one followed');
  assert.equal(raw.length, 0, 'the tick lane is never taken');

  activity[0]({ type: 'data-updated', layerId: id });
  activity[0]({ type: 'status' });
  activity[0]({ type: 'refresh-transition', layerId: id });
  activity[0]({ type: 'panel', layerId: id });
  assert.equal(seen.length, 0, 'a data tick is not a row change');

  activity[0]({ type: 'visibility-settled', layerId: 'some-other-layer' });
  assert.equal(seen.length, 0, 'another layer activity is not this block');
  activity[0]({ type: 'visibility-settled', layerId: id });
  assert.equal(seen.length, 1, 'a visibility change repaints');

  off();
  assert.equal(activity.length, 0, 'the typed lane is released with the block');
  assert.equal(raw.length, 0);
});

test('an open block follows a catalog the page announces after mount', () => {
  const doc = fakeDoc();
  // The page both panels share (a browser's window): the data phase announces
  // the publish here, and the block hears it without being poked.
  const page = new EventTarget();
  let published = null;
  const rows = createOceanCatalogRows({
    getManager: () => published?.dataManager ?? null,
    getOpacity: () => published?.opacity ?? null,
    fallback: createDataRowBridge(doc),
    events: page,
  });
  const section = createFishingSection({
    doc,
    autoLoad: false,
    layerRows: rows,
  });
  const id = OCEAN_ROWS[0].id;
  const box = section.element.find(
    (node) => node.attrs['data-layer-toggle'] === id,
  )[0];
  const slider = section.element.find(
    (node) => node.attrs['data-layer-opacity'] === id,
  )[0];
  assert.equal(box.checked, false, 'nothing owns the row at mount');

  // The app's data phase publishes LATER and says so on the page, exactly as
  // src/app/data.js does: no panel update is available to carry the news.
  published = {
    dataManager: fakeCatalog({ [id]: true }),
    opacity: fakeOpacity({ [id]: 0.7 }),
  };
  page.dispatchEvent(new Event('gev-layer-catalog'));
  assert.equal(box.checked, true, 'the open block followed the late catalog');
  assert.equal(slider.hidden, false);
  assert.equal(slider.value, '70');

  // A remount publishes a replacement: announced, not waited for.
  published = {
    dataManager: fakeCatalog({ [id]: false }),
    opacity: fakeOpacity({ [id]: 1 }),
  };
  page.dispatchEvent(new Event('gev-layer-catalog'));
  assert.equal(box.checked, false, 'the replacement is the one followed now');
  assert.equal(slider.value, '100');

  // A withdrawn catalog is announced too, and a destroyed block hears nothing.
  section.destroy();
  published = {
    dataManager: fakeCatalog({ [id]: true }),
    opacity: fakeOpacity({ [id]: 0.2 }),
  };
  page.dispatchEvent(new Event('gev-layer-catalog'));
  assert.equal(box.checked, false, 'a torn-down block never repaints');
});

test('the rows follow the real opacity model the data phase publishes', () => {
  const id = OCEAN_ROWS[0].id;
  // The shipped model: `subscribe(listener)` is its only notification lane,
  // and it hands the moved id and fraction to the listener.
  const model = createOpacityModel({ ids: [id] });
  const manager = fakeCatalog({ [id]: true });
  const rows = createOceanCatalogRows({
    getManager: () => manager,
    getOpacity: () => model,
  });
  const seen = [];
  const off = rows.subscribe(() => seen.push(rows.opacity(id)));
  assert.equal(model.set(id, 0.25), true);
  assert.equal(seen.at(-1), 0.25, 'a real model move repaints the row');
  assert.equal(model.set(id, 0.25), false, 'an unchanged value writes nothing');
  const settled = seen.length;
  off();
  model.set(id, 0.5);
  assert.equal(seen.length, settled, 'the model is released with the block');
});
