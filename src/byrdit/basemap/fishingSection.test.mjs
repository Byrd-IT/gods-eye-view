import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FISHING_SECTION_ID,
  OCEAN_ROWS,
  createFishingSection,
  createPrivateFeedHub,
  createDataRowBridge,
  fishingOverlayIds,
  openDataLayers,
} from './fishingSection.js';
import { OCEAN_LAYERS } from '../ocean/oceanLayers.js';
import { createOverlaysMenuPanel } from './overlaysPanel.js';
import {
  bindLayerFinder,
  createLayerFinder,
} from '../../ui/layerFinderFilter.js';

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
    ['lake-depth', 'gc-bay-depth'],
    'depth overlays only: no generic topo, no hillshade',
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
      {},
      null,
    ]),
    [
      'lake-depth',
      'gc-bay-depth',
      'r1a-lake-depth',
      'mon-lake-depth',
      'bay-depth',
    ],
  );
  assert.deepEqual(fishingOverlayIds(undefined), []);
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
