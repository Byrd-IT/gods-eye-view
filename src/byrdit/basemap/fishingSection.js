/**
 * Fishing: the first block of the Map layers rail card.
 *
 * One collapsible block with real layer controls, in this order:
 *
 * - Ocean layers: all ten charted ocean layers the Data Layers "Ocean" group
 *   already owns (src/byrdit/ocean/oceanLayers.js). Each row is an ACTUAL
 *   toggle plus the layer's own opacity, legend colour/icon and a link that
 *   opens the original Data Layers row with that layer searched. The toggle
 *   drives the existing Data Layers row (the one owner of the layer, its
 *   request tokens and its legend) through `layerRows`; nothing is mounted,
 *   fetched or registered twice here.
 * - Sea-floor charts: the runtime depth-contour overlay rows that actually
 *   exist in the Map layers stack and apply to fishing (`lake-depth`,
 *   `gc-bay-depth`, the per-region depth sets), with the same toggle and
 *   opacity the Map layers panel uses. Absent overlays show no row, and the
 *   generic US Topo chart is not offered here: it is not a fishing layer.
 * - Possible structures: the two private feeds (fishing candidates and AIS
 *   loiter candidates). Each row is keyed off THAT feed's OWN mount result,
 *   never off a shared gate: it appears only once the feed's original mount
 *   settles as available, and stays absent while pending or refused. Rows
 *   subscribe to the injected `privateFeeds` hub and toggle the EXISTING
 *   mounts through it (a non-destructive show switch): the section never
 *   fetches either dataset, so nothing private is loaded twice and nothing is
 *   torn down to hide it. No allow-list name, group or source string is ever
 *   written to the DOM.
 * - Boat history: a direct open tool for the one marine panel that has no
 *   layer of its own here. No generic Trip planner / Solunar / Context chips.
 */
import { t } from '../../i18n/index.js';
import { layerFinderFor } from '../../ui/layerFinderFilter.js';
import { OCEAN_LAYERS } from '../ocean/oceanLayers.js';

export const FISHING_SECTION_ID = 'gev-fishing-section';
export const FISHING_BODY_ID = 'gev-fishing-body';

/**
 * The ten ocean layers, read from the one catalog that owns them, in panel
 * order. Nothing is copied but the fields a row draws.
 */
export const OCEAN_ROWS = Object.freeze(
  OCEAN_LAYERS.map((layer) =>
    Object.freeze({
      id: layer.id,
      name: layer.name,
      color: layer.color,
      icon: layer.icon,
      provider: layer.provider,
    }),
  ),
);

/**
 * Runtime overlay ids that apply to fishing: the sea-floor / bay depth
 * contour overlays, and only those. A row is shown only when the running
 * config actually offers it (see `fishingOverlayIds`); the generic US Topo
 * chart is deliberately NOT one of them, it is not a fishing layer.
 */
const DEPTH_OVERLAY = /(?:^|-)(?:lake|bay)-depth$/;

/** Which of the offered overlays count as fishing sea-floor charts. */
export function fishingOverlayIds(layers) {
  return (layers ?? [])
    .map((layer) => layer?.id)
    .filter((id) => typeof id === 'string' && DEPTH_OVERLAY.test(id));
}

/** The private rows: ids are the feeds' own; labels never name a group. */
export const PRIVATE_ROWS = Object.freeze([
  Object.freeze({
    id: 'fishing-candidates',
    label: 'Fishing candidates',
    caveat: 'Private marks, this login only.',
  }),
  Object.freeze({
    id: 'loiter-candidates',
    label: 'AIS loiter candidates',
    caveat: 'Private marks, this login only.',
  }),
]);

/**
 * One hub per page: each private feed is mounted ONCE, by the phase that owns
 * it (the basemap mount for the fishing candidates, the tools phase for the
 * AIS loiter candidates). The Fishing block only subscribes to that feed's own
 * result, so a row appears when — and only when — its OWN mount succeeded.
 * Toggling a row never destroys or re-fetches the mount: it calls the mount's
 * non-destructive `setShow`, which keeps the data and the click cards alive.
 * @returns {{
 *   subscribe: (id: string, listener: Function) => () => boolean,
 *   settle: (id: string, handle: object|null) => boolean,
 *   setEnabled: (id: string, on: boolean) => boolean,
 *   status: (id: string) => object|null,
 *   destroy: (id: string) => void,
 * }}
 */
export function createPrivateFeedHub() {
  const feeds = new Map();
  const entryFor = (id) => {
    let entry = feeds.get(id);
    if (!entry) {
      entry = {
        handle: null,
        available: false,
        shown: true,
        settled: false,
        listeners: new Set(),
      };
      feeds.set(id, entry);
    }
    return entry;
  };
  const statusOf = (entry) => ({
    available: entry.available,
    shown: entry.available && entry.shown,
    pending: !entry.settled,
  });
  const notify = (entry) => {
    const status = statusOf(entry);
    for (const listener of [...entry.listeners]) {
      try {
        listener(status);
      } catch {
        // One row that throws cannot hide the other feed's row.
      }
    }
  };
  return {
    subscribe(id, listener) {
      if (typeof listener !== 'function') return () => {};
      const entry = entryFor(id);
      entry.listeners.add(listener);
      // Pending mounts answer immediately as pending, then again on settle.
      listener(statusOf(entry));
      return () => entry.listeners.delete(listener);
    },
    /** The feed's OWN mount answered; null means the server refused it. */
    settle(id, handle) {
      const entry = entryFor(id);
      const next = handle && typeof handle === 'object' ? handle : null;
      if (entry.settled && entry.handle) {
        // A second mount is never ours to keep: the original stays authoritative.
        try {
          next?.destroy?.();
        } catch {
          // Nothing to clean further.
        }
        return false;
      }
      entry.settled = true;
      entry.handle = next;
      entry.available = Boolean(next);
      if (!entry.available) entry.shown = true;
      else next.setShow?.(entry.shown);
      notify(entry);
      return true;
    },
    setEnabled(id, on) {
      const entry = feeds.get(id);
      if (!entry || !entry.available) return false;
      // Hiding is the mount's own non-destructive switch. A mount without one
      // refuses the toggle (the row reverts) rather than being torn down.
      if (typeof entry.handle?.setShow !== 'function') return false;
      entry.shown = Boolean(on);
      entry.handle.setShow(entry.shown);
      notify(entry);
      return true;
    },
    status(id) {
      const entry = feeds.get(id);
      return entry ? statusOf(entry) : null;
    },
    destroy(id) {
      const entry = feeds.get(id);
      if (!entry) return;
      entry.listeners.clear();
      try {
        entry.handle?.destroy?.();
      } catch {
        // Best-effort teardown only.
      }
      entry.handle = null;
      entry.available = false;
      entry.shown = true;
      entry.settled = false;
    },
  };
}

/** The one hub a page shares between the basemap, the tools phase and rows. */
export function privateFeedHubFor(win) {
  if (!win) return createPrivateFeedHub();
  if (!win.__gevPrivateFeeds) win.__gevPrivateFeeds = createPrivateFeedHub();
  return win.__gevPrivateFeeds;
}

function el(doc, tag, { cls, text, attrs, parent } = {}) {
  const node = doc.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.setAttribute('class', cls);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    node.setAttribute(key, value);
  }
  if (parent) parent.append(node);
  return node;
}

/**
 * A row's own controls in the Data Layers panel, reached by its layer id.
 * `LayerRows.vue` paints each row as `.data-toggle-row[data-layer-id=…]` with a
 * `.data-toggle-btn` and, when the layer has one, an `OpacityHost` range
 * (0…100 %). The panel stays the single owner of enable state, opacity and
 * legend; this bridge only presses the controls it already paints.
 * @param {Document} doc
 */
export function createDataRowBridge(doc) {
  const rowFor = (id) =>
    doc?.querySelector?.(`.data-toggle-row[data-layer-id="${id}"]`) ?? null;
  const bridge = {
    rowFor,
    /** true / false, or null when the panel has no row for the layer. */
    isEnabled(id) {
      const row = rowFor(id);
      const button = row?.querySelector?.('.data-toggle-btn');
      if (!button) return null;
      const pressed = button.getAttribute?.('aria-pressed');
      if (pressed != null) return pressed === 'true';
      if (button.getAttribute?.('aria-disabled') === 'true') return false;
      return Boolean(button.classList?.contains?.('active'));
    },
    /** Press the row's toggle only when it differs; false when it cannot. */
    setEnabled(id, on) {
      const row = rowFor(id);
      const button = row?.querySelector?.('.data-toggle-btn');
      if (!button) return false;
      if (bridge.isEnabled(id) !== Boolean(on)) button.click?.();
      return true;
    },
    /** The row's own opacity, 0..1, or null when it has no slider. */
    opacity(id) {
      const range = rowFor(id)?.querySelector?.('input[type="range"]');
      const fraction = range ? fractionOf(range) : null;
      return fraction;
    },
    setOpacity(id, fraction) {
      const range = rowFor(id)?.querySelector?.('input[type="range"]');
      if (!range) return false;
      const next = Number(fraction);
      if (!Number.isFinite(next)) return false;
      range.value = String(
        Math.round(scaleOf(range) * Math.min(Math.max(next, 0), 1)),
      );
      // A DOM range reports a real input event, so build one: a plain object
      // is not an Event and listeners on real DOM never see it.
      range.dispatchEvent?.(new Event('input', { bubbles: true }));
      return true;
    },
  };
  return bridge;
}

/** A range's 0..1 fraction of its own min..max, not an assumed 0..100. */
function fractionOf(range) {
  const value = Number(range.value);
  if (!Number.isFinite(value)) return null;
  const scale = scaleOf(range);
  return scale > 0 ? Math.min(Math.max(value / scale, 0), 1) : null;
}

/** The top of the range's own scale (100 for a percent slider). */
function scaleOf(range) {
  const max = Number(range.getAttribute?.('max') ?? range.max);
  const min = Number(range.getAttribute?.('min') ?? range.min ?? 0);
  const scale =
    (Number.isFinite(max) ? max : 100) - (Number.isFinite(min) ? min : 0);
  return scale > 0 ? scale : 100;
}

/**
 * Open a rail card and, when it is collapsed, click its own collapse button so
 * the panel chrome keeps its state in sync.
 * @param {Document} doc
 * @param {string} id
 * @returns {boolean}
 */
export function openRailPanel(doc, id) {
  const root = doc?.getElementById?.(id);
  if (!root) return false;
  const classes = String(root.getAttribute?.('class') ?? root.className ?? '');
  if (classes.split(/\s+/).includes('collapsed')) {
    const button = root.querySelector?.('.panel-collapse-btn');
    if (button?.click) button.click();
    else {
      root.setAttribute?.(
        'class',
        classes
          .split(/\s+/)
          .filter((name) => name && name !== 'collapsed')
          .join(' '),
      );
    }
  }
  root.scrollIntoView?.({ block: 'nearest' });
  return true;
}

/**
 * Open DATA LAYERS and pre-fill its existing layer search. This is a link to
 * the original rows: no layer id is added, changed or duplicated.
 * @param {Document} doc
 * @param {string} query
 * @returns {boolean}
 */
export function openDataLayers(doc, query = '') {
  const opened = openRailPanel(doc, 'data-panel');
  const list = doc?.getElementById?.('data-toggles');
  const finder = list ? layerFinderFor(list) : null;
  if (finder?.select) {
    finder.select({ query, show: 'all', category: '', picked: [] });
  }
  list?.scrollIntoView?.({ block: 'nearest' });
  return opened || Boolean(finder);
}

/** One ocean-layer row: legend, real toggle, opacity, link to its own row. */
function oceanRow(doc, list, spec, { layerRows, onOpenDataLayers }) {
  const row = el(doc, 'li', {
    cls: 'gev-fishing-row',
    parent: list,
    attrs: { 'data-layer': spec.id },
  });
  const legend = el(doc, 'span', {
    cls: 'gev-fishing-legend',
    parent: row,
    attrs: { 'aria-hidden': 'true', title: `${spec.provider}` },
  });
  el(doc, 'span', {
    cls: 'gev-fishing-swatch',
    parent: legend,
    attrs: { style: `background:${spec.color}` },
  });
  el(doc, 'span', {
    cls: 'gev-fishing-icon',
    parent: legend,
    text: spec.icon,
    attrs: { style: `color:${spec.color}` },
  });
  const label = el(doc, 'label', {
    cls: 'gev-fishing-toggle',
    parent: row,
  });
  const box = el(doc, 'input', {
    parent: label,
    attrs: {
      type: 'checkbox',
      'data-layer-toggle': spec.id,
      'aria-label': spec.name,
    },
  });
  el(doc, 'span', {
    cls: 'gev-fishing-name',
    parent: label,
    text: spec.name,
  });
  box.addEventListener('change', () => {
    if (!layerRows.setEnabled(spec.id, Boolean(box.checked))) {
      box.checked = !box.checked;
    }
  });
  const opacity = el(doc, 'input', {
    parent: row,
    attrs: {
      type: 'range',
      min: '0',
      max: '100',
      step: '5',
      'data-layer-opacity': spec.id,
      'aria-label': `${spec.name}: ${t('Opacity')}`,
    },
  });
  const out = el(doc, 'output', {
    cls: 'gev-fishing-opacity',
    parent: row,
  });
  opacity.addEventListener('input', () => {
    const value = Number(opacity.value);
    out.textContent = `${Math.round(value)}%`;
    layerRows.setOpacity(spec.id, value / 100);
  });
  const open = el(doc, 'button', {
    cls: 'gev-fishing-link',
    text: t('Data Layers'),
    parent: row,
    attrs: {
      type: 'button',
      'data-fishing-find': spec.id,
      'aria-label': `${t('Open in Data Layers')}: ${spec.name}`,
    },
  });
  open.addEventListener('click', () => onOpenDataLayers(spec.name));
  return { row, box, opacity, out, spec };
}

/**
 * Build the Fishing block.
 * @param {{
 *   doc?: Document,
 *   fetchImpl?: Function,
 *   autoLoad?: boolean,
 *   layerRows?: object,
 *   overlays?: {rows: () => object[], setEnabled: Function, setOpacity: Function}|null,
 *   privateFeeds?: {subscribe: Function, setEnabled: Function}|null,
 *   onOpenDataLayers?: (query: string) => void,
 *   onOpenPanel?: (id: string) => void,
 * }} [options]
 * @returns {{element: object, ready: Promise<void>, update: Function,
 *   destroy: () => void}}
 */
export function createFishingSection({
  doc = globalThis.document,
  autoLoad = true,
  layerRows = null,
  overlays = null,
  privateFeeds = null,
  onOpenDataLayers = (query) => openDataLayers(doc, query),
  onOpenPanel = (id) => openRailPanel(doc, id),
} = {}) {
  const rows = layerRows ?? createDataRowBridge(doc);
  const section = el(doc, 'section', {
    cls: 'gev-fishing',
    attrs: {
      id: FISHING_SECTION_ID,
      'data-expanded': 'true',
      role: 'group',
      'aria-label': t('Fishing'),
    },
  });
  const head = el(doc, 'button', {
    cls: 'gev-fishing-head',
    parent: section,
    attrs: {
      type: 'button',
      'aria-expanded': 'true',
      'aria-controls': FISHING_BODY_ID,
    },
  });
  const caret = el(doc, 'span', {
    cls: 'gev-fishing-caret',
    text: '\u25BE',
    parent: head,
    attrs: { 'aria-hidden': 'true' },
  });
  el(doc, 'span', {
    cls: 'gev-fishing-title',
    text: t('Fishing'),
    parent: head,
  });

  const body = el(doc, 'div', {
    cls: 'gev-fishing-body',
    parent: section,
    attrs: { id: FISHING_BODY_ID },
  });

  let expanded = true;
  const setExpanded = (next) => {
    expanded = Boolean(next);
    section.setAttribute('data-expanded', String(expanded));
    head.setAttribute('aria-expanded', String(expanded));
    caret.textContent = expanded ? '\u25BE' : '\u25B8';
    body.hidden = !expanded;
  };
  head.addEventListener('click', () => setExpanded(!expanded));

  // ---- Ocean layers (all ten, real controls over the Data Layers rows) ----
  el(doc, 'h3', {
    cls: 'gev-fishing-subhead',
    text: t('Ocean layers'),
    parent: body,
  });
  el(doc, 'p', {
    cls: 'gev-fishing-note',
    text: t('Each toggle drives its own Data Layers row.'),
    parent: body,
  });
  const oceanList = el(doc, 'ul', {
    cls: 'gev-fishing-list',
    parent: body,
    attrs: { 'aria-label': t('Ocean layers') },
  });
  const oceanRows = OCEAN_ROWS.map((spec) =>
    oceanRow(doc, oceanList, spec, { layerRows: rows, onOpenDataLayers }),
  );

  // ---- Sea-floor charts: only the runtime overlays that exist ----
  const charts = el(doc, 'div', {
    cls: 'gev-fishing-charts',
    parent: body,
  });
  el(doc, 'h3', {
    cls: 'gev-fishing-subhead',
    text: t('Sea-floor charts'),
    parent: charts,
  });
  const chartList = el(doc, 'ul', {
    cls: 'gev-fishing-list',
    parent: charts,
    attrs: { 'aria-label': t('Sea-floor charts') },
  });
  /** overlay id -> {row, box, range} */
  const chartRows = new Map();

  const renderCharts = (nextRows) => {
    chartList.replaceChildren?.();
    if (!chartList.replaceChildren) chartList.children.length = 0;
    chartRows.clear();
    for (const overlay of nextRows) {
      const row = el(doc, 'li', {
        cls: 'gev-fishing-row',
        parent: chartList,
        attrs: { 'data-overlay-row': overlay.id },
      });
      const label = el(doc, 'label', {
        cls: 'gev-fishing-toggle',
        parent: row,
      });
      const box = el(doc, 'input', {
        parent: label,
        attrs: {
          type: 'checkbox',
          'data-overlay-toggle': overlay.id,
          'aria-label': overlay.label,
        },
      });
      el(doc, 'span', {
        cls: 'gev-fishing-name',
        parent: label,
        text: overlay.label,
      });
      const range = el(doc, 'input', {
        parent: row,
        attrs: {
          type: 'range',
          min: '0',
          max: '100',
          step: '5',
          'data-overlay-opacity': overlay.id,
          'aria-label': `${overlay.label}: ${t('Opacity')}`,
        },
      });
      box.checked = Boolean(overlay.enabled);
      range.value = String(Math.round(Number(overlay.opacity ?? 1) * 100));
      box.addEventListener('change', () =>
        overlays?.setEnabled?.(overlay.id, Boolean(box.checked)),
      );
      range.addEventListener('input', () =>
        overlays?.setOpacity?.(overlay.id, Number(range.value) / 100),
      );
      chartRows.set(overlay.id, { row, box, range });
    }
    charts.hidden = chartRows.size === 0;
  };
  renderCharts(overlays?.rows?.() ?? []);

  // ---- Possible structures (private, only after established auth) ---------
  const possible = el(doc, 'div', {
    cls: 'gev-fishing-possible',
    parent: body,
    attrs: { 'data-authorized': 'false' },
  });
  possible.hidden = true;
  el(doc, 'h3', {
    cls: 'gev-fishing-subhead',
    text: t('Possible structures'),
    parent: possible,
  });
  el(doc, 'p', {
    cls: 'gev-fishing-note',
    text: t(
      'Private marks this login may draw. Nothing here is a charted structure.',
    ),
    parent: possible,
  });
  const privateList = el(doc, 'ul', {
    cls: 'gev-fishing-list',
    parent: possible,
    attrs: { 'aria-label': t('Possible structures') },
  });
  const privateBoxes = new Map();
  let privateUnsubs = [];

  /**
   * Draw one row per private feed, each hidden until that feed's OWN mount
   * settles as available. Rows never share a gate: fishing and loiter are
   * different mounts, different permissions and different lifetimes.
   */
  const renderPrivate = () => {
    privateList.replaceChildren?.();
    if (!privateList.replaceChildren) privateList.children.length = 0;
    for (const unsubscribe of privateUnsubs.splice(0)) unsubscribe?.();
    privateBoxes.clear();
    const applyVisibility = () => {
      if (destroyed) return;
      let available = 0;
      for (const { row, box } of privateBoxes.values()) {
        const visible = row.hidden !== true;
        if (visible) available += 1;
        box.disabled = !visible;
      }
      possible.hidden = available === 0;
      possible.setAttribute(
        'data-authorized',
        available > 0 ? 'true' : 'false',
      );
    };
    for (const spec of PRIVATE_ROWS) {
      const row = el(doc, 'li', {
        cls: 'gev-fishing-row',
        parent: privateList,
        attrs: { 'data-private': spec.id },
      });
      const label = el(doc, 'label', {
        cls: 'gev-fishing-toggle',
        parent: row,
      });
      const box = el(doc, 'input', {
        parent: label,
        attrs: {
          type: 'checkbox',
          'data-private-toggle': spec.id,
          'aria-label': spec.label,
        },
      });
      el(doc, 'span', {
        cls: 'gev-fishing-name',
        parent: label,
        text: spec.label,
      });
      el(doc, 'span', {
        cls: 'gev-fishing-caveat',
        parent: row,
        text: spec.caveat,
      });
      box.addEventListener('change', () => {
        const on = Boolean(box.checked);
        const applied = privateFeeds?.setEnabled?.(spec.id, on);
        if (applied === false) box.checked = !on;
      });
      row.hidden = true;
      box.disabled = true;
      privateBoxes.set(spec.id, { row, box });
      const unsubscribe = privateFeeds?.subscribe?.(spec.id, (status) => {
        if (destroyed) return;
        const mounted = status?.available === true;
        row.hidden = !mounted;
        box.disabled = !mounted;
        // `pending` mounts and refused ones are both invisible: a row must
        // never advertise a feed this login's mount has not produced.
        if (mounted) box.checked = status.shown !== false;
        applyVisibility();
      });
      if (typeof unsubscribe === 'function') privateUnsubs.push(unsubscribe);
    }
    applyVisibility();
  };

  let destroyed = false;

  const ready = autoLoad
    ? (async () => {
        try {
          renderPrivate();
        } catch {
          // A refused or broken controller leaves the private block
          // unrendered, exactly like an unauthorized login.
        }
      })()
    : Promise.resolve();

  // ---- The one direct tool that owns no layer here ------------------------
  const links = el(doc, 'div', {
    cls: 'gev-fishing-links',
    parent: body,
    attrs: { role: 'group', 'aria-label': t('Fishing tools') },
  });
  const history = el(doc, 'button', {
    cls: 'gev-fishing-chip',
    text: t('Boat history'),
    parent: links,
    attrs: { type: 'button', 'data-open-panel': 'boat-history-panel' },
  });
  history.addEventListener('click', () => onOpenPanel('boat-history-panel'));

  /** Re-read every row's live state; overlay rows are rebuilt when offered. */
  const update = (next = null) => {
    if (destroyed) return;
    for (const { box, opacity, out, spec } of oceanRows) {
      const enabled = rows.isEnabled(spec.id);
      if (enabled != null) box.checked = enabled;
      const value = rows.opacity(spec.id);
      if (value != null) {
        opacity.value = String(Math.round(value * 100));
        out.textContent = `${Math.round(value * 100)}%`;
      }
    }
    const nextRows = next?.overlays ?? overlays?.rows?.() ?? [];
    const ids = nextRows.map((overlay) => overlay.id).join();
    if (ids !== [...chartRows.keys()].join()) renderCharts(nextRows);
    for (const overlay of nextRows) {
      const entry = chartRows.get(overlay.id);
      if (!entry) continue;
      entry.box.checked = Boolean(overlay.enabled);
      const pct = Math.round(Number(overlay.opacity ?? 0) * 100);
      entry.range.value = String(pct);
    }
  };

  return {
    element: section,
    ready,
    update,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const unsubscribe of privateUnsubs.splice(0)) unsubscribe?.();
      section.remove?.();
    },
  };
}
