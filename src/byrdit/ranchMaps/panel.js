/**
 * RANCH MAPS: the COLMAP map builds list (published versions, the three
 * built-in maps, the discovered builds), each row with a Map switch and a
 * Cameras switch. The Cameras switch mounts the photo coverage panel
 * (src/byrdit/photoCoverage) for that map, so the owner gets the same
 * look/check tools he has in the splat viewer (look-through, overlay,
 * Previous/Next camera, box and circle select, ground footprints,
 * keep/discard, keep sets) without leaving the ranch map he is checking.
 *
 * The splat list is a SEPARATE panel driven by the same controller ("I was
 * wanting the Splat tools and the map tools on different menus", owner
 * correction 2026-11-26): its own heading with the count, its own search box,
 * its own On only filter and its own status line, mounted into the SPLAT
 * TOOLS card (`splatContainer`) so the long splat list no longer pushes the
 * map builds out of reach. The COLMAP map builds stay in RANCH MAPS.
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
import {
  CAPTURE_SOURCE,
  registerCaptureDescriber,
} from '../viewCapture/describers.js';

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
/** Longest unavailable reason shown in a tooltip (the server's cap, too). */
const MAX_REASON = 200;

/**
 * The publisher's human-readable "unavailable" reason for a listed version,
 * made safe for a tooltip. The server already sanitizes it; this repeats the
 * rule so an injected lister cannot put control characters or an unbounded
 * string in the DOM.
 * @param {unknown} value
 * @returns {string|null}
 */
function ranchReason(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const clean = value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (clean.length <= MAX_REASON) return clean;
  return `${clean.slice(0, MAX_REASON - 1).trimEnd()}…`;
}

function cleanVersions(ranchMaps) {
  if (!ranchMaps || typeof ranchMaps !== 'object' || Array.isArray(ranchMaps))
    return [];
  const listed = [];
  const seen = new Set();
  // The manifest may explain, per version, why it cannot be opened. It is
  // read once here; only listed versions get a reason and only a sanitized
  // string is kept, so a bad map is simply no reasons.
  const unavailableRaw =
    ranchMaps.unavailable_versions &&
    typeof ranchMaps.unavailable_versions === 'object' &&
    !Array.isArray(ranchMaps.unavailable_versions)
      ? ranchMaps.unavailable_versions
      : null;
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
      unavailable: unavailableRaw
        ? ranchReason(unavailableRaw[version])
        : null,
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
 * @param {{container: object, splatContainer?: object|null, doc?: object,
 *   listMaps: () => Promise<object>, attachCoverage: Function,
 *   viewer?: object, fetchImpl?: Function,
 *   overlays?: {setEnabled: Function, flyTo: Function}|null}} options
 *   `container` is the RANCH MAPS card body (C5), `splatContainer` the SPLAT
 *   TOOLS card body (the splat list is prepended there; without it the splat
 *   list follows the map list in `container`), `listMaps` the coverage
 *   store's listMaps (C2), `attachCoverage` the photo coverage panel (C3).
 * @returns {{update: (state: object) => void, refresh: () => void,
 *   detach: () => void}|null} null without a container or a document.
 */
export function attachRanchMapsPanel({
  container,
  splatContainer = null,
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
  // The two lists filter independently: one query per panel.
  let mapQuery = '';
  let mapOnOnly = false;
  let splatQuery = '';
  let splatOnOnly = false;
  let listFailed = false;
  // A coverage mount failure belongs to the panel that owns the failed row:
  // the splat list or the map list. A successful mount clears both.
  let mapMountFailed = false;
  let splatMountFailed = false;
  // Why the last load failed, from the coverage panel: 'nas-missing' and
  // 'nas-unreachable' get their own fixed text, anything else ('draw',
  // 'terrain', 'unavailable') keeps the generic one.
  let mapLoadReason = '';
  let splatLoadReason = '';
  // Bumped per mount, so a callback from an instance that has been replaced
  // or released is recognised as stale and ignored.
  let mountSeq = 0;

  // ---- the map root: RANCH MAPS, the COLMAP map builds only --------------
  const mapRoot = doc.createElement('section');
  mapRoot.className = RANCH_MAPS_CLASS;
  mapRoot.setAttribute('role', 'group');
  mapRoot.setAttribute('aria-label', t('RANCH MAPS'));

  const mapFilters = el(doc, 'div', mapRoot, { cls: 'gev-rm-filters' });
  const mapSearch = el(doc, 'input', mapFilters, {
    cls: 'gev-rm-search',
    attrs: {
      type: 'search',
      'aria-label': t('Search ranch maps'),
      placeholder: t('Search ranch maps'),
      autocomplete: 'off',
      spellcheck: 'false',
    },
  });
  const mapOnlyLabel = el(doc, 'label', mapFilters, { cls: 'gev-rm-on' });
  const mapOnlyBox = el(doc, 'input', mapOnlyLabel, {
    attrs: { type: 'checkbox' },
  });
  el(doc, 'span', mapOnlyLabel, { cls: 'gev-rm-on-text', text: t('On only') });

  const mapStatus = el(doc, 'p', mapRoot, {
    cls: 'gev-rm-status',
    attrs: { role: 'status' },
  });
  mapStatus.hidden = true;

  const colmapSection = el(doc, 'section', mapRoot, {
    cls: 'gev-rm-section',
    attrs: { 'data-section': 'colmap' },
  });
  el(doc, 'h4', colmapSection, {
    cls: 'gev-rm-title',
    text: t('COLMAP map builds'),
  });
  const colmapBody = el(doc, 'div', colmapSection, { cls: 'gev-rm-rows' });

  // ---- the splat root: its own panel, mounted in the SPLAT TOOLS card -----
  const splatRoot = doc.createElement('section');
  splatRoot.className = `${RANCH_MAPS_CLASS} gev-rm-splats`;
  splatRoot.setAttribute('data-section-root', 'splats');
  splatRoot.setAttribute('role', 'group');
  splatRoot.setAttribute('aria-label', t('Splats'));

  const splatHead = el(doc, 'h4', splatRoot, { cls: 'gev-rm-title' });
  el(doc, 'span', splatHead, { cls: 'gev-rm-title-text', text: t('Splats') });
  const splatCount = el(doc, 'span', splatHead, { cls: 'gev-rm-count' });

  const splatFilters = el(doc, 'div', splatRoot, { cls: 'gev-rm-filters' });
  const splatSearch = el(doc, 'input', splatFilters, {
    cls: 'gev-rm-search',
    attrs: {
      type: 'search',
      'aria-label': t('Search splats'),
      placeholder: t('Search splats'),
      autocomplete: 'off',
      spellcheck: 'false',
    },
  });
  const splatOnlyLabel = el(doc, 'label', splatFilters, { cls: 'gev-rm-on' });
  const splatOnlyBox = el(doc, 'input', splatOnlyLabel, {
    attrs: { type: 'checkbox' },
  });
  el(doc, 'span', splatOnlyLabel, {
    cls: 'gev-rm-on-text',
    text: t('On only'),
  });

  const splatStatus = el(doc, 'p', splatRoot, {
    cls: 'gev-rm-status',
    attrs: { role: 'status' },
  });
  splatStatus.hidden = true;

  const splatBody = el(doc, 'div', splatRoot, {
    cls: 'gev-rm-rows gev-rm-splat-rows',
  });
  // The ONE shared detail host of the splat list: only one coverage instance
  // is ever mounted, so the selected splat's tools open below the list (where
  // the list can be height-capped) instead of inside a row that may be
  // filtered out.
  const splatDetail = el(doc, 'div', splatRoot, {
    cls: 'gev-rm-detail gev-rm-splat-detail',
  });
  splatDetail.hidden = true;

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
            cls: 'data-toggle-chip gev-rm-go',
            text: t('Go to'),
            attrs: { type: 'button' },
          })
        : null;
    const info =
      kind === 'version' ? el(doc, 'p', rowEl, { cls: 'gev-rm-info' }) : null;
    // A splat row's detail is the one shared host under the splat list; a
    // COLMAP row keeps its own detail block inside the row.
    const detail =
      kind === 'splat'
        ? splatDetail
        : el(doc, 'div', rowEl, { cls: 'gev-rm-detail' });
    // Only a row's OWN detail starts hidden. The shared splat host is already
    // hidden at creation and its visibility belongs to activate()/release():
    // hiding it here would shut the open splat's tools whenever a later
    // update() added another splat row.
    if (kind !== 'splat') detail.hidden = true;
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
      // The live-mount token (0 = nothing mounted for this row), see activate.
      mount: 0,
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
    // This mount's own token: a callback that arrives after another row took
    // over (or after release) belongs to an instance that is gone, and the
    // token no longer matches, so it is dropped.
    const token = ++mountSeq;
    entry.mount = token;
    const live = () => !closed && entry.mount === token;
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
          // The map loads after the mount returns, so its failure has to be
          // reported back here: this card owns the status line the owner reads.
          onLoadError: (info) => {
            if (!live()) return;
            setMountFailure(entry.kind, info?.code);
            // The row stays on: the owner should see WHICH map failed.
            entry.rowEl.setAttribute('data-load-error', 'true');
            renderStatus();
          },
          onLoaded: () => {
            if (!live()) return;
            clearMountFailure(entry.kind);
            entry.rowEl.removeAttribute('data-load-error');
            renderStatus();
          },
        }) ?? null;
    } catch {
      api = null;
    }
    if (!api) {
      // A splat's Map switch is the overlay layer's own state: leave it.
      if (isCoverageRow(entry)) entry.mapOn = false;
      entry.camOn = false;
      entry.mount = 0;
      // Nothing named a reason: the generic text is the honest one.
      if (entry.kind === 'splat') {
        splatMountFailed = true;
        splatLoadReason = '';
      } else {
        mapMountFailed = true;
        mapLoadReason = '';
      }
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
    mapMountFailed = false;
    splatMountFailed = false;
    mapLoadReason = '';
    splatLoadReason = '';
    entry.rowEl.removeAttribute('data-load-error');
    renderStatus();
  }

  /** Note that one panel's row could not load its map, and why. */
  function setMountFailure(kind, code) {
    const reason = typeof code === 'string' ? code : '';
    if (kind === 'splat') {
      splatMountFailed = true;
      splatLoadReason = reason;
    } else {
      mapMountFailed = true;
      mapLoadReason = reason;
    }
  }

  /** Drop one panel's load note (a later load, or the row was turned off). */
  function clearMountFailure(kind) {
    if (kind === 'splat') {
      splatMountFailed = false;
      splatLoadReason = '';
    } else {
      mapMountFailed = false;
      mapLoadReason = '';
    }
  }

  /** Close and detach the mounted instance, and reset its row's switches. */
  function release() {
    const prev = active;
    if (!prev) return;
    active = null;
    // From here on this instance is gone: a late callback from it is stale.
    prev.entry.mount = 0;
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
    // The row was turned off: its failure note belonged to that attempt.
    if (prev.entry.rowEl.hasAttribute('data-load-error')) {
      prev.entry.rowEl.removeAttribute('data-load-error');
      clearMountFailure(prev.entry.kind);
      renderStatus();
    }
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
      // open: both switches stay off and say why. When the manifest explains
      // that version in `unavailable_versions`, that sanitized reason is the
      // tooltip; otherwise the generic sentence stays.
      const noBuild = !entry.model;
      const reason = noBuild ? entry.version?.unavailable : null;
      for (const control of [entry.mapSwitch, entry.camSwitch]) {
        control.disabled = noBuild;
        if (noBuild)
          control.setAttribute(
            'title',
            reason ?? t('No coverage data for this map yet'),
          );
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

  /** The status text for a coverage map that could not be loaded or drawn. */
  function mountText(reason) {
    if (reason === 'nas-missing')
      return `${t('Coverage map is unavailable')}: ${t('Map data is not on the NAS yet')}`;
    if (reason === 'nas-unreachable')
      return `${t('Coverage map is unavailable')}: ${t('Map storage is not reachable')}`;
    return t('Coverage map is unavailable');
  }

  function renderStatus() {
    // A failed camera list affects both panels; a failed coverage mount only
    // the panel that owns the row whose mount failed. The list text wins.
    const mapText = listFailed
      ? t('Camera list is unavailable')
      : mapMountFailed
        ? mountText(mapLoadReason)
        : '';
    const splatText = listFailed
      ? t('Camera list is unavailable')
      : splatMountFailed
        ? mountText(splatLoadReason)
        : '';
    mapStatus.textContent = mapText;
    mapStatus.hidden = !mapText;
    splatStatus.textContent = splatText;
    splatStatus.hidden = !splatText;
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
    // The two panels filter independently: each row list only reads its own
    // search box and its own On only switch. A version row is found by its
    // name and by the version it grew from (label + id + parent, lowercased,
    // every word must match).
    const hit = (entry, query) => {
      const hay = `${entry.label} ${entry.id} ${entry.parent}`.toLowerCase();
      return query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
        .every((word) => hay.includes(word));
    };
    for (const entry of colmapRows.values())
      entry.rowEl.hidden = !hit(entry, mapQuery) || (mapOnOnly && !isOn(entry));
    for (const entry of splatRows.values())
      entry.rowEl.hidden =
        !hit(entry, splatQuery) || (splatOnOnly && !isOn(entry));
  }

  mapSearch.addEventListener('input', () => {
    mapQuery = String(mapSearch.value ?? '');
    applyFilters();
  });
  mapOnlyBox.addEventListener('change', () => {
    mapOnOnly = Boolean(mapOnlyBox.checked);
    applyFilters();
  });
  splatSearch.addEventListener('input', () => {
    splatQuery = String(splatSearch.value ?? '');
    applyFilters();
  });
  splatOnlyBox.addEventListener('change', () => {
    splatOnOnly = Boolean(splatOnlyBox.checked);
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

  // ------------------------------------------------------------ capture ----
  /** The photo count a row's map carries, as far as the panel knows it. */
  function photosOfRow(entry) {
    const photos =
      entry.kind === 'version'
        ? entry.version?.photos
        : entry.kind === 'splat'
          ? splatCameras.get(entry.id)?.photos
          : builds.find((build) => build.id === entry.id)?.photos;
    return Number.isInteger(photos) ? photos : null;
  }

  /**
   * What this card has on screen, for the view capture (never a hardcoded
   * map list: the rows are the card's own state). The map whose cameras are
   * open, then every row whose Map switch is on.
   * @returns {object[]|null}
   */
  function describeRanchMaps() {
    const entries = [];
    const opened = active?.entry ?? null;
    if (opened) {
      const version = opened.version ?? null;
      const parts = [];
      if (version?.current === true) parts.push('CURRENT');
      if (version?.version) parts.push(`v ${version.version}`);
      const photos = photosOfRow(opened);
      if (photos !== null)
        parts.push(photos === 1 ? '1 photo' : `${formatNumber(photos)} photos`);
      const detail = parts.length ? ` (${parts.join(' · ')})` : '';
      const cameras = opened.camOn ? ' · cameras on' : '';
      entries.push({
        title: 'Ranch map',
        text: `${opened.label || opened.id}${detail}${cameras}`,
      });
    }
    const on = [];
    for (const entry of [...colmapRows.values(), ...splatRows.values()])
      if (isCoverageRow(entry) ? entry.mapOn : entry.enabled)
        on.push(entry.label || entry.id);
    if (on.length)
      entries.push({ title: 'Ranch maps on', text: on.join(', ') });
    return entries.length ? entries : null;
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

  // The view capture asks this card what it has on screen; one call, undone
  // by detach() below.
  const unregisterCapture = registerCaptureDescriber(
    CAPTURE_SOURCE.ranchMaps,
    describeRanchMaps,
  );

  function detach() {
    if (closed) return;
    closed = true;
    mapsEpoch += 1;
    unregisterCapture();
    release();
    // Both roots go: the map list and the splat list live in different cards.
    mapRoot.remove();
    splatRoot.remove();
  }

  container.append(mapRoot);
  // The splat list belongs in the SPLAT TOOLS card, above that card's own
  // sections. Without a separate card (an embed with one rail) it follows the
  // map list in `container`, still its own section with its own filters.
  if (
    splatContainer &&
    splatContainer !== container &&
    typeof splatContainer.prepend === 'function'
  )
    splatContainer.prepend(splatRoot);
  else container.append(splatRoot);
  renderColmap();
  splatCount.textContent = tn(0, '{count} splat', '{count} splats');

  return { update, refresh, detach };
}
