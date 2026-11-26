/**
 * RANCH MAPS: one right-rail card that lists every COLMAP map build and every
 * splat, each with a Map switch and a Cameras switch. The Cameras switch
 * mounts the photo coverage panel (src/byrdit/photoCoverage) for that map, so
 * the owner gets the same look/check tools he has in the splat viewer
 * (look-through, overlay, Previous/Next camera, box and circle select, ground
 * footprints, keep/discard, keep sets) without leaving the ranch map he is
 * checking.
 *
 * MAP LAYERS is untouched and keeps owning the imagery stack; this panel only
 * asks the overlays api to show or hide a splat and flies to it, and it never
 * builds or queues anything. Exactly ONE coverage instance is mounted at a
 * time: turning another row on closes and detaches the previous one, because
 * two live coverage layers on the same screen would fight over the draw sets
 * (that is what the '-ranch' tag is for) and over the click handling.
 *
 * The camera list and the panel are injected (listMaps, attachCoverage) and
 * the overlays api is optional, so this module stays testable with fakes and
 * usable in an embed without a rail.
 */
import { formatNumber, msg, t, tn } from '../../i18n/index.js';

export const RANCH_MAPS_CLASS = 'gev-rm-panel';
/** Suffix for the draw set ids of this card's coverage instance (C3). */
export const RANCH_MAPS_TAG = '-ranch';

/** The coverage model id shape (the server checks membership). */
const MODEL_ID = /^[a-z0-9][a-z0-9_-]{0,40}$/;
/** A discovered COLMAP build id (same rule as the coverage store). */
const BUILD_ID = /^cm_s[0-9]{1,2}_[0-9a-f]{10}$/;
/** A model id the coverage store will load: a `cm_` id must be a build id. */
const isModelId = (id) =>
  typeof id === 'string' &&
  MODEL_ID.test(id) &&
  (!id.startsWith('cm_') || BUILD_ID.test(id));
/** A published map version name (same rule as the producer, C6). */
const VERSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
/** A capture day, YYYY-MM-DD (C6). */
const CAPTURE_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PHOTOS = 10_000_000;
const MAX_VERSIONS = 200;
/** Rows that own a coverage instance: the COLMAP builds and the versions. */
const isCoverageRow = (entry) => entry.kind !== 'splat';
/**
 * The overlay rows arrive on every camera move; the camera list (new COLMAP
 * builds, new splat mappings) is re-read on one of them at most this often.
 */
export const RANCH_MAPS_RELIST_MS = 5 * 60 * 1000;

/** The three built-in coverage models, always listed, in this order. */
const STATIC_MAPS = Object.freeze([
  Object.freeze({ id: 's4_today', label: msg('Nov 16 S4 map') }),
  Object.freeze({ id: 's6_shop800', label: msg('Shop 800 S6 map') }),
  Object.freeze({
    id: 'nov16plus',
    label: msg('Nov 16 + Nov 17 combined map'),
  }),
]);

function el(doc, tag, parent, { text, cls, attrs } = {}) {
  const node = doc.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  for (const [name, value] of Object.entries(attrs ?? {}))
    node.setAttribute(name, value);
  parent?.append(node);
  return node;
}

/** A listed build row, or nothing when the row is not usable. */
function cleanBuilds(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isModelId(row?.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push({
      id: row.id,
      label:
        typeof row.label === 'string' && row.label.trim() ? row.label : row.id,
      photos: Number.isFinite(row.photos) ? row.photos : NaN,
    });
  }
  return out;
}

/** The splat camera manifest rows, keyed by their overlay (layer) id. */
function cleanSplats(rows) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.layer !== 'string' || !row.layer) continue;
    // A row without a usable model id has no cameras to open (the store
    // already checks this; repeated so an injected lister cannot slip one in).
    if (!isModelId(row.model)) continue;
    if (out.has(row.layer)) continue;
    out.set(row.layer, {
      layer: row.layer,
      model: row.model,
      label: typeof row.label === 'string' ? row.label : '',
      photos: row.photos,
    });
  }
  return out;
}

/**
 * The published map versions (C6/C7): current first, then the manifest order
 * (newest published first). A row with a field the client cannot trust is
 * repaired where that is safe (parent, build) or dropped otherwise.
 * @returns {object[]} [] when the manifest carries no versions.
 */
const MAX_CAPTURE_DAYS = 1_000_000;

function cleanVersions(ranchMaps) {
  if (!ranchMaps || typeof ranchMaps !== 'object' || Array.isArray(ranchMaps))
    return [];
  const listed = [];
  const seen = new Set();
  for (const row of Array.isArray(ranchMaps.versions)
    ? ranchMaps.versions
    : []) {
    const version = row?.version;
    if (typeof version !== 'string' || !VERSION_NAME.test(version)) continue;
    if (seen.has(version)) continue;
    seen.add(version);
    listed.push({
      version,
      photos:
        Number.isInteger(row.photos) &&
        row.photos >= 0 &&
        row.photos <= MAX_PHOTOS
          ? row.photos
          : null,
      parent:
        typeof row.parent === 'string' && VERSION_NAME.test(row.parent)
          ? row.parent
          : null,
      published: publishedDay(row.published) ? row.published : null,
      capture_first:
        typeof row.capture_first === 'string' &&
        CAPTURE_DAY.test(row.capture_first)
          ? row.capture_first
          : null,
      capture_last:
        typeof row.capture_last === 'string' &&
        CAPTURE_DAY.test(row.capture_last)
          ? row.capture_last
          : null,
      capture_days:
        Number.isInteger(row.capture_days) &&
        row.capture_days >= 0 &&
        row.capture_days <= MAX_CAPTURE_DAYS
          ? row.capture_days
          : 0,
      build:
        isModelId(row.build) && row.build.startsWith('cm_') ? row.build : null,
      marked: row.current === true,
    });
    if (listed.length >= MAX_VERSIONS) break;
  }
  // Same rule as the server and the store: the manifest's `current` must name
  // a row that is itself marked current (the first such row); otherwise no
  // row is current.
  const named =
    typeof ranchMaps.current === 'string' ? ranchMaps.current : null;
  const versions = [];
  let current = null;
  for (const row of listed) {
    const isCurrent =
      !current && named !== null && row.version === named && row.marked;
    if (isCurrent) current = row.version;
    versions.push({ ...row, current: isCurrent });
  }
  return [
    ...versions.filter((row) => row.current),
    ...versions.filter((row) => !row.current),
  ];
}

const MONTH_DAY = Object.freeze({ month: 'short', day: 'numeric' });
const MONTH_DAY_YEAR = Object.freeze({
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

/** A YYYY-MM-DD capture day as a local date (never shifted by the time zone). */
function captureDay(value) {
  const match = typeof value === 'string' ? CAPTURE_DAY.exec(value) : null;
  if (!match) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** A publish time as a date; null when it is not one. */
function publishedDay(value) {
  if (typeof value !== 'string' || !value || value.length > 40) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * A version row's info line, e.g.
 * "7,543 photos · Nov 1 – Nov 25 (14 days) · Grew from adjusted_h3weak ·
 * Published Nov 26, 2026". Dates are the user's locale, never the raw ISO.
 */
function versionInfo(version) {
  const parts = [];
  if (Number.isInteger(version.photos))
    parts.push(
      tn(version.photos, '{count} photo', '{count} photos', {
        count: formatNumber(version.photos),
      }),
    );
  const first = captureDay(version.capture_first);
  const last = captureDay(version.capture_last);
  const from = first ? first.toLocaleDateString(undefined, MONTH_DAY) : '';
  const to = last ? last.toLocaleDateString(undefined, MONTH_DAY) : '';
  if (from && to)
    parts.push(
      version.capture_days >= 1
        ? tn(
            version.capture_days,
            '{first} – {last} ({days} day)',
            '{first} – {last} ({days} days)',
            {
              first: from,
              last: to,
              days: formatNumber(version.capture_days),
            },
          )
        : `${from} – ${to}`,
    );
  else if (from || to) parts.push(from || to);
  if (version.parent)
    parts.push(t('Grew from {parent}', { parent: version.parent }));
  const published = publishedDay(version.published);
  if (published)
    parts.push(
      t('Published {date}', {
        date: published.toLocaleDateString(undefined, MONTH_DAY_YEAR),
      }),
    );
  return parts.join(' · ');
}

/**
 * @param {{container: object, doc?: object, listMaps: () => Promise<object>,
 *   attachCoverage: Function, viewer?: object, fetchImpl?: Function,
 *   overlays?: {setEnabled: Function, flyTo: Function}|null}} options
 *   `container` is the card body (C5), `listMaps` the coverage store's
 *   listMaps (C2), `attachCoverage` the photo coverage panel (C3).
 * @returns {{update: (state: object) => void, refresh: () => void,
 *   detach: () => void}|null} null without a container or a document.
 */
export function attachRanchMapsPanel({
  container,
  doc = container?.ownerDocument,
  listMaps,
  attachCoverage,
  viewer,
  fetchImpl,
  overlays = null,
  now = () => Date.now(),
}) {
  if (!container || !doc) return null;

  let closed = false;
  let mapsEpoch = 0;
  // listMaps is asked for once per refresh(): on the first update, on a
  // refresh() call, and on an update once RANCH_MAPS_RELIST_MS has passed.
  let listed = false;
  let listedAt = 0;
  // The COLMAP row ids in their DOM order, joined (see renderColmap).
  let colmapOrder = '';
  let builds = [];
  let versions = [];
  let splatCameras = new Map();
  // The ONE mounted coverage instance: {key, entry, api}.
  let active = null;
  let query = '';
  let onOnly = false;
  let listFailed = false;
  let mountFailed = false;

  const panel = doc.createElement('section');
  panel.className = RANCH_MAPS_CLASS;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', t('RANCH MAPS'));

  const filters = el(doc, 'div', panel, { cls: 'gev-rm-filters' });
  const search = el(doc, 'input', filters, {
    cls: 'gev-rm-search',
    attrs: {
      type: 'search',
      'aria-label': t('Search ranch maps'),
      placeholder: t('Search ranch maps'),
      autocomplete: 'off',
      spellcheck: 'false',
    },
  });
  const onlyLabel = el(doc, 'label', filters, { cls: 'gev-rm-on' });
  const onlyBox = el(doc, 'input', onlyLabel, { attrs: { type: 'checkbox' } });
  el(doc, 'span', onlyLabel, { cls: 'gev-rm-on-text', text: t('On only') });

  const status = el(doc, 'p', panel, {
    cls: 'gev-rm-status',
    attrs: { role: 'status' },
  });
  status.hidden = true;

  const colmapSection = el(doc, 'section', panel, {
    cls: 'gev-rm-section',
    attrs: { 'data-section': 'colmap' },
  });
  el(doc, 'h4', colmapSection, {
    cls: 'gev-rm-title',
    text: t('COLMAP map builds'),
  });
  const colmapBody = el(doc, 'div', colmapSection, { cls: 'gev-rm-rows' });

  const splatSection = el(doc, 'section', panel, {
    cls: 'gev-rm-section',
    attrs: { 'data-section': 'splats' },
  });
  const splatHead = el(doc, 'h4', splatSection, { cls: 'gev-rm-title' });
  el(doc, 'span', splatHead, { cls: 'gev-rm-title-text', text: t('Splats') });
  const splatCount = el(doc, 'span', splatHead, { cls: 'gev-rm-count' });
  const splatBody = el(doc, 'div', splatSection, { cls: 'gev-rm-rows' });

  const colmapRows = new Map();
  const splatRows = new Map();

  // ----------------------------------------------------------------- rows --
  function makeRow(kind, id) {
    const key = `${kind}:${id}`;
    const rowEl = doc.createElement('div');
    rowEl.className = 'gev-rm-row';
    rowEl.setAttribute('data-map', id);
    if (kind === 'splat') rowEl.setAttribute('data-splat', 'true');
    const head = el(doc, 'div', rowEl, { cls: 'gev-rm-head' });
    const nameEl = el(doc, 'span', head, { cls: 'gev-rm-name' });
    const textEl = el(doc, 'span', nameEl, { cls: 'gev-rm-name-text' });
    // A published version row is marked CURRENT: the badge sits with the name,
    // and the row carries data-current for the stylesheet and for tests. It
    // has no text until the row is the current one, so the row reads cleanly.
    const badge =
      kind === 'version'
        ? el(doc, 'span', nameEl, { cls: 'gev-rm-current' })
        : null;
    if (badge) badge.hidden = true;
    const mapLabel = el(doc, 'label', head, { cls: 'gev-rm-toggle' });
    const mapSwitch = el(doc, 'input', mapLabel, {
      cls: 'gev-rm-switch',
      attrs: { type: 'checkbox', role: 'switch' },
    });
    el(doc, 'span', mapLabel, {
      cls: 'gev-rm-switch-text',
      text: t('Map'),
    });
    const camLabel = el(doc, 'label', head, { cls: 'gev-rm-toggle' });
    const camSwitch = el(doc, 'input', camLabel, {
      cls: 'gev-rm-switch',
      attrs: { type: 'checkbox', role: 'switch' },
    });
    el(doc, 'span', camLabel, {
      cls: 'gev-rm-switch-text',
      text: t('Cameras'),
    });
    const go =
      kind === 'splat'
        ? el(doc, 'button', head, {
            cls: 'gev-rm-go',
            text: t('Go to'),
            attrs: { type: 'button' },
          })
        : null;
    const info =
      kind === 'version' ? el(doc, 'p', rowEl, { cls: 'gev-rm-info' }) : null;
    const detail = el(doc, 'div', rowEl, { cls: 'gev-rm-detail' });
    detail.hidden = true;
    const entry = {
      key,
      kind,
      id,
      label: '',
      parent: '',
      model: kind === 'splat' ? null : id,
      version: null,
      rowEl,
      nameEl,
      textEl,
      badge,
      info,
      mapSwitch,
      camSwitch,
      go,
      detail,
      mapOn: false,
      camOn: false,
      enabled: false,
    };
    mapSwitch.addEventListener('change', () => onMapSwitch(entry));
    camSwitch.addEventListener('change', () => onCamSwitch(entry));
    go?.addEventListener('click', () => {
      if (!go.disabled) overlays?.flyTo?.(entry.id);
    });
    return entry;
  }

  function onMapSwitch(entry) {
    const on = Boolean(entry.mapSwitch.checked);
    if (isCoverageRow(entry)) {
      // Map = this build's ground coverage. It carries the camera tools, so
      // turning it off takes the Cameras switch with it.
      if (!entry.model) {
        entry.mapOn = false;
        paint(entry);
        return;
      }
      entry.mapOn = on;
      if (!on) entry.camOn = false;
      if (entry.mapOn || entry.camOn) activate(entry);
      else release();
      paint(entry);
      applyFilters();
      return;
    }
    // The overlays api owns the splat: it says whether the switch stuck, and
    // the next update() hands the authoritative state back.
    const applied = Boolean(overlays?.setEnabled?.(entry.id, on));
    entry.enabled = applied ? on : !on;
    entry.mapSwitch.checked = entry.enabled;
    paint(entry);
    applyFilters();
  }

  function onCamSwitch(entry) {
    const on = Boolean(entry.camSwitch.checked);
    if (isCoverageRow(entry)) {
      if (!entry.model) {
        entry.camOn = false;
        paint(entry);
        return;
      }
      entry.camOn = on;
      // The cameras sit on the coverage, so Cameras implies Map.
      if (on) entry.mapOn = true;
      if (entry.mapOn || entry.camOn) activate(entry);
      else release();
      paint(entry);
      applyFilters();
      return;
    }
    if (!on) {
      entry.camOn = false;
      if (active?.key === entry.key) release();
      paint(entry);
      applyFilters();
      return;
    }
    // A splat with no camera manifest row has nothing to look through.
    if (!splatCameras.has(entry.id)) {
      entry.camOn = false;
      entry.camSwitch.checked = false;
      return;
    }
    entry.camOn = true;
    activate(entry);
    paint(entry);
    applyFilters();
  }

  // ------------------------------------------------------- coverage mount --
  /** Mount, or retune the one instance that is already on this row. */
  function activate(entry) {
    const cameras = isCoverageRow(entry) ? entry.camOn : true;
    if (active?.key === entry.key) {
      active.api?.setCameras?.(cameras);
      return;
    }
    release();
    const mapping = entry.kind === 'splat' ? splatCameras.get(entry.id) : null;
    if (entry.kind === 'splat' && !mapping) return;
    // A version row opens the coverage of the COLMAP build it was published
    // from; a build or static row opens its own model.
    const model = mapping ? mapping.model : entry.model;
    if (!isModelId(model)) return;
    entry.detail.replaceChildren();
    let api = null;
    try {
      api =
        attachCoverage?.({
          container: entry.detail,
          viewer,
          fetchImpl,
          tag: RANCH_MAPS_TAG,
          heading: entry.label,
          initialModel: model,
          initialLabel: mapping ? mapping.label || entry.label : entry.label,
          cameras,
        }) ?? null;
    } catch {
      api = null;
    }
    if (!api) {
      // A splat's Map switch is the overlay layer's own state: leave it.
      if (isCoverageRow(entry)) entry.mapOn = false;
      entry.camOn = false;
      mountFailed = true;
      renderStatus();
      paint(entry);
      return;
    }
    entry.detail.hidden = false;
    active = {
      key: entry.key,
      entry,
      api,
      model,
    };
    api.open?.();
    mountFailed = false;
    renderStatus();
  }

  /** Close and detach the mounted instance, and reset its row's switches. */
  function release() {
    const prev = active;
    if (!prev) return;
    active = null;
    try {
      prev.api?.close?.();
    } catch {
      // The instance is going away either way.
    }
    try {
      if (typeof prev.api === 'function') prev.api();
    } catch {
      // Ditto: nothing left to do with a failed teardown.
    }
    prev.entry.detail.replaceChildren();
    prev.entry.detail.hidden = true;
    if (isCoverageRow(prev.entry)) {
      prev.entry.mapOn = false;
      prev.entry.camOn = false;
    } else {
      prev.entry.camOn = false;
    }
    paint(prev.entry);
  }

  // --------------------------------------------------------------- paint --
  function paint(entry) {
    if (isCoverageRow(entry)) {
      entry.mapSwitch.checked = entry.mapOn;
      entry.camSwitch.checked = entry.camOn;
      if (entry.kind !== 'version') return;
      // A version with no published COLMAP build has no ground coverage to
      // open: both switches stay off and say why.
      const noBuild = !entry.model;
      for (const control of [entry.mapSwitch, entry.camSwitch]) {
        control.disabled = noBuild;
        if (noBuild)
          control.setAttribute('title', t('No coverage data for this map yet'));
        else control.removeAttribute('title');
      }
      return;
    }
    entry.mapSwitch.checked = Boolean(entry.enabled);
    if (entry.go) entry.go.disabled = !entry.enabled;
    const mapping = splatCameras.get(entry.id);
    entry.camSwitch.disabled = !mapping;
    entry.camSwitch.checked = Boolean(entry.camOn);
    if (mapping) entry.camSwitch.removeAttribute('title');
    else
      entry.camSwitch.setAttribute('title', t('No camera data for this map'));
  }

  function paintLabels(entry) {
    entry.mapSwitch.setAttribute('aria-label', `${t('Map')}: ${entry.label}`);
    entry.camSwitch.setAttribute(
      'aria-label',
      `${t('Cameras')}: ${entry.label}`,
    );
  }

  function renderStatus() {
    const text = listFailed
      ? t('Camera list is unavailable')
      : mountFailed
        ? t('Coverage map is unavailable')
        : '';
    status.textContent = text;
    status.hidden = !text;
  }

  // ---------------------------------------------------------- COLMAP rows --
  /** Set a version row's CURRENT mark: badge, row attribute, info line. */
  function paintVersion(entry) {
    if (entry.kind !== 'version' || !entry.version) return;
    const version = entry.version;
    if (version.current) entry.rowEl.setAttribute('data-current', 'true');
    else entry.rowEl.removeAttribute('data-current');
    entry.badge.hidden = !version.current;
    entry.badge.textContent = version.current ? t('Current') : '';
    entry.info.textContent = versionInfo(version);
  }

  function renderColmap() {
    const wanted = [];
    // The published versions come first, CURRENT on top, then the three static
    // maps and the builds. A build a version was published from is not listed
    // again below: the version row owns it.
    const linked = new Set();
    // A version's build is usable only when this same listing names it: the
    // builds manifest is the server's only allowlist for cm_ ids.
    const listedBuilds = new Set(builds.map((build) => build.id));
    for (const version of versions) {
      const model = listedBuilds.has(version.build) ? version.build : null;
      wanted.push({
        kind: 'version',
        id: version.version,
        label: version.version,
        photos: NaN,
        model,
        version,
      });
      if (model) linked.add(model);
    }
    for (const map of STATIC_MAPS)
      wanted.push({
        kind: 'colmap',
        id: map.id,
        label: t(map.label),
        photos: NaN,
        model: map.id,
        version: null,
      });
    for (const build of builds) {
      if (linked.has(build.id)) continue;
      wanted.push({
        kind: 'colmap',
        id: build.id,
        label: build.label,
        photos: build.photos,
        model: build.id,
        version: null,
      });
    }
    const order = [];
    const seen = new Set();
    for (const row of wanted) {
      if (!row?.id) continue;
      const key = `${row.kind}:${row.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      order.push(key);
      let entry = colmapRows.get(key);
      if (!entry) {
        entry = makeRow(row.kind, row.id);
        colmapRows.set(key, entry);
      }
      entry.model = row.model ?? null;
      entry.version = row.version;
      entry.label = String(row.label ?? row.id);
      entry.parent = row.version?.parent ?? '';
      entry.textEl.textContent =
        row.kind === 'version'
          ? entry.label
          : Number.isFinite(row.photos)
            ? tn(
                row.photos,
                '{label} ({count} photo)',
                '{label} ({count} photos)',
                { label: entry.label },
              )
            : entry.label;
      paintVersion(entry);
      paintLabels(entry);
      paint(entry);
    }
    for (const [key, entry] of [...colmapRows]) {
      if (seen.has(key)) continue;
      if (active?.key === entry.key) release();
      entry.rowEl.remove();
      colmapRows.delete(key);
    }
    // Re-append only when the order changed: moving a row blurs its switch.
    const orderKey = order.join('\n');
    if (orderKey !== colmapOrder) {
      colmapOrder = orderKey;
      for (const key of order) colmapBody.append(colmapRows.get(key).rowEl);
    }
  }

  // ----------------------------------------------------------- splat rows --
  function syncSplats(layers) {
    const seen = new Set();
    // update() runs on every overlay refresh (each camera move). Moving a row
    // in the DOM blurs a focused switch, so rows are only re-appended when
    // the order or the set of rows actually changed.
    const before = [...splatRows.keys()].join('\n');
    const order = [];
    for (const layer of layers) {
      if (!layer?.id) continue;
      seen.add(layer.id);
      let entry = splatRows.get(layer.id);
      if (!entry) {
        entry = makeRow('splat', layer.id);
        splatRows.set(layer.id, entry);
      }
      entry.label = String(layer.name ?? layer.id);
      entry.textEl.textContent = entry.label;
      entry.enabled = Boolean(layer.enabled);
      paintLabels(entry);
      if (!order.includes(layer.id)) order.push(layer.id);
      paint(entry);
    }
    for (const [id, entry] of [...splatRows]) {
      if (seen.has(id)) continue;
      if (active?.key === entry.key) release();
      entry.rowEl.remove();
      splatRows.delete(id);
    }
    if (order.join('\n') !== before) {
      // Appending in state order keeps the rows in the MAP LAYERS order.
      const sorted = new Map(order.map((id) => [id, splatRows.get(id)]));
      splatRows.clear();
      for (const [id, entry] of sorted) {
        splatRows.set(id, entry);
        splatBody.append(entry.rowEl);
      }
    }
    splatCount.textContent = tn(
      splatRows.size,
      '{count} splat',
      '{count} splats',
    );
  }

  // -------------------------------------------------------------- filters --
  function isOn(entry) {
    return isCoverageRow(entry)
      ? entry.mapOn || entry.camOn
      : Boolean(entry.enabled) || entry.camOn;
  }

  function applyFilters() {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    for (const entry of [...colmapRows.values(), ...splatRows.values()]) {
      // A version row is found by its name and by the version it grew from.
      const hay = `${entry.label} ${entry.id} ${entry.parent}`.toLowerCase();
      const hit = words.every((word) => hay.includes(word));
      entry.rowEl.hidden = !hit || (onOnly && !isOn(entry));
    }
  }

  search.addEventListener('input', () => {
    query = String(search.value ?? '');
    applyFilters();
  });
  onlyBox.addEventListener('change', () => {
    onOnly = Boolean(onlyBox.checked);
    applyFilters();
  });

  // --------------------------------------------------------- camera list --
  function applyMaps(result) {
    const ok = Boolean(result) && !Array.isArray(result);
    listFailed = !ok;
    builds = ok ? cleanBuilds(result.builds) : [];
    splatCameras = ok ? cleanSplats(result.splats) : new Map();
    versions = ok ? cleanVersions(result.ranchMaps) : [];
    // A splat whose camera mapping is gone (or a failed list) cannot keep
    // its cameras open: the switch is disabled below, so release it too.
    if (
      active?.entry.kind === 'splat' &&
      splatCameras.get(active.entry.id)?.model !== active.model
    )
      release();
    // Same for a version row whose build link went away or now points at
    // another build: the open coverage is for the old model.
    if (active?.entry.kind === 'version') {
      // Usable only while the builds manifest (the server allowlist) lists
      // it too - the same rule renderColmap applies to the switches.
      const named =
        versions.find((version) => version.version === active.entry.id)
          ?.build ?? null;
      const linked = builds.some((build) => build.id === named) ? named : null;
      if (linked !== active.model) release();
    }
    renderStatus();
    renderColmap();
    for (const entry of splatRows.values()) paint(entry);
    applyFilters();
  }

  async function loadMaps() {
    const epoch = ++mapsEpoch;
    let result = null;
    let failed = false;
    try {
      result = await listMaps();
    } catch {
      failed = true;
    }
    // A detach or a newer refresh wins: an old answer is dropped whole.
    if (closed || epoch !== mapsEpoch) return;
    applyMaps(failed ? null : result);
  }

  // ------------------------------------------------------------- public ----
  function update(next) {
    if (closed || !next) return;
    const layers = Array.isArray(next.layers) ? next.layers : [];
    // Only rows the overlays api marks as splats belong here; mesh builds
    // (odm-3d-*) stay in MAP LAYERS.
    syncSplats(layers.filter((layer) => layer?.splat === true));
    applyFilters();
    if (!listed || now() - listedAt >= RANCH_MAPS_RELIST_MS) refresh();
  }

  function refresh() {
    if (closed) return;
    // A refresh always re-reads the camera list, and never twice.
    listed = true;
    listedAt = now();
    loadMaps();
  }

  function detach() {
    if (closed) return;
    closed = true;
    mapsEpoch += 1;
    release();
    panel.remove();
  }

  container.append(panel);
  renderColmap();
  splatCount.textContent = tn(0, '{count} splat', '{count} splats');

  return { update, refresh, detach };
}
