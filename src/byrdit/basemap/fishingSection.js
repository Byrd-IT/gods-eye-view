/**
 * Fishing: the first block of the Map layers rail card.
 *
 * One collapsible block with real layer controls, in this order:
 *
 * - Structures found: the charted structures themselves, first, because they
 *   are what the card is for: known reefs, platforms, wrecks/obstructions and
 *   charted pipelines (four of the ten ocean layers the Data Layers "Ocean"
 *   group already owns, src/byrdit/ocean/oceanLayers.js). Each row is an
 *   ACTUAL toggle plus the layer's own opacity, legend colour/icon and a link
 *   that opens the original Data Layers row with that layer searched. The
 *   controls drive the application layer catalog that OWNS the layers (the
 *   data manager's enable state and the per-layer opacity model, the same
 *   owners the Data Layers rows and the share codec read) through `layerRows`;
 *   nothing is mounted, fetched or registered twice here. The painted Data
 *   Layers row is only the fallback when no catalog is reachable.
 * - Possible structures: the two private feeds, right after the charted ones
 *   so "found" and "possible" are read together and never confused. Each row
 *   is keyed off THAT feed's OWN mount result, never off a shared gate: it
 *   appears only once the feed's original mount settles as available, and
 *   stays absent while pending or refused. Rows subscribe to the injected
 *   `privateFeeds` hub and toggle the EXISTING mounts through it (a
 *   non-destructive show switch): the section never fetches either dataset, so
 *   nothing private is loaded twice and nothing is torn down to hide it. No
 *   allow-list name, group or source string is ever written to the DOM.
 * - Context layers: the other six ocean layers (weather buoys, depth
 *   contours, charted depth contours, sea surface temperature, water colour
 *   and currents). They describe the water; none of them is a structure, so
 *   they come after the structures and the private gate, under their own
 *   subhead.
 * - Boat history: a direct open tool for the one marine panel that has no
 *   layer of its own here. No generic Trip planner / Solunar / Context chips.
 */
import { msg, t } from '../../i18n/index.js';
import { layerFinderFor } from '../../ui/layerFinderFilter.js';
import { OCEAN_LAYERS } from '../ocean/oceanLayers.js';
import { tearDownMount } from './privateFeedClaims.js';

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
 *
 * BlueTopo Gulf depth rasters are exact catalog ids (not *-depth$ names).
 * Keep this list to the two published merged-overlay ids only.
 */
const DEPTH_OVERLAY = /(?:^|-)(?:lake|bay)-depth$/;
export const BLUETOPO_DEPTH_IDS = Object.freeze([
  'gc-bathy-bluetopo',
  'gc-bathy-surveyed',
]);

/**
 * The ocean layers whose charted features ARE structures: reefs, platforms,
 * wrecks/obstructions and pipelines. Owner grouping draws these FIRST, under
 * "Structures found"; every other ocean layer is context and comes after the
 * private gate.
 */
export const STRUCTURE_LAYER_IDS = Object.freeze([
  'byrdit-ocean-wrecks',
  'byrdit-ocean-reefs',
  'byrdit-ocean-platforms',
  'byrdit-ocean-pipelines',
]);

const isStructure = (row) => STRUCTURE_LAYER_IDS.includes(row.id);

/** The structure rows, in the catalog's own order. */
export const STRUCTURE_ROWS = Object.freeze(OCEAN_ROWS.filter(isStructure));

/** The context rows: every ocean layer that is not a structure. */
export const CONTEXT_ROWS = Object.freeze(
  OCEAN_ROWS.filter((r) => !isStructure(r)),
);

/**
 * Whether a row's own text matches the block's search box: name, provider and
 * id, so "lake", "NOAA" and "depth" all reach the row a user means.
 * @param {object} spec
 * @param {string} query
 * @returns {boolean}
 */
function matchesQuery(spec, query) {
  const needle = String(query ?? '')
    .trim()
    .toLowerCase();
  if (!needle) return true;
  return `${spec.name ?? ''} ${spec.label ?? ''} ${spec.provider ?? ''} ${
    spec.id ?? ''
  }`
    .toLowerCase()
    .includes(needle);
}

/** Which of the offered overlays count as fishing sea-floor charts. */
export function fishingOverlayIds(layers) {
  return (layers ?? [])
    .map((layer) => layer?.id)
    .filter(
      (id) =>
        typeof id === 'string' &&
        (DEPTH_OVERLAY.test(id) || BLUETOPO_DEPTH_IDS.includes(id)),
    );
}

/** The private rows: ids are the feeds' own; labels never name a group. */
export const PRIVATE_ROWS = Object.freeze([
  Object.freeze({
    id: 'fishing-candidates',
    label: msg('Fishing candidates'),
    caveat: msg('Private marks, this login only.'),
  }),
  Object.freeze({
    id: 'loiter-candidates',
    label: msg('AIS loiter candidates'),
    caveat: msg('Private marks, this login only.'),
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
 *   destroy: (id: string, only?: object|null) => boolean,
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
        // The last state the mount itself confirmed, so a later refusal reverts
        // to what the map shows rather than to a request that never landed.
        confirmed: true,
        settled: false,
        listeners: new Set(),
        // A mount (settle/destroy) outranks every switch in flight, and each
        // switch outranks its predecessors: an async answer only publishes
        // while it carries the newest pair. Stale answers change nothing.
        mountToken: 0,
        toggleSeq: 0,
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
  /** A mount's `setShow` may answer later; a thenable is never a refusal. */
  const thenable = (value) => value != null && typeof value.then === 'function';
  /** Drop an async answer nobody can carry: it must never go unhandled. */
  const silence = (value) => {
    Promise.resolve(value).catch(() => {});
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
      const previous = entry.settled ? entry.handle : null;
      if (previous && previous !== next) {
        // A newer mount owns this row now (a remount that started before the
        // previous phase released). The old handle is not ours to keep, and
        // refusing the new one would leave the row bound to a dead layer, so
        // let the old layer go and install the mount that is live.
        tearDownMount(previous);
      }
      entry.settled = true;
      entry.handle = next;
      entry.available = Boolean(next);
      // A different mount now owns this row: switches started by the previous
      // handle are no longer the map's state.
      entry.mountToken += 1;
      entry.toggleSeq += 1;
      entry.confirmed = true;
      if (!entry.available) entry.shown = true;
      else {
        entry.shown = true;
        try {
          const priming = next.setShow?.(entry.shown);
          // A mount that primes with an async refusal still owns a shown row;
          // the promise must not surface as an unhandled rejection.
          if (thenable(priming)) silence(priming);
        } catch {
          // A mount that cannot prime is simply left at its own default.
        }
      }
      notify(entry);
      return true;
    },
    setEnabled(id, on) {
      const entry = feeds.get(id);
      if (!entry || !entry.available) return false;
      // Hiding is the mount's own non-destructive switch. A mount without one
      // refuses the toggle (the row reverts) rather than being torn down.
      if (typeof entry.handle?.setShow !== 'function') return false;
      const next = Boolean(on);
      const previous = entry.shown;
      const mountToken = entry.mountToken;
      const seq = ++entry.toggleSeq;
      entry.shown = next;
      let applied;
      try {
        applied = entry.handle.setShow(next);
      } catch {
        // A renderer that throws refused the toggle: the published state must
        // stay what the map still shows, never the requested one.
        entry.shown = previous;
        notify(entry);
        return false;
      }
      if (thenable(applied)) {
        // The mount answers later (a layer that has to enable async). The row
        // keeps the requested state only until it settles; a false or a
        // rejection then reverts it to the last state the map confirmed. An
        // answer superseded by a newer switch or by a remount is dropped, so a
        // stale rejection can never move a new handle's row.
        const settleToggle = (ok) => {
          if (entry.mountToken !== mountToken || entry.toggleSeq !== seq)
            return;
          if (ok) {
            entry.confirmed = next;
            return;
          }
          if (entry.shown === entry.confirmed) return;
          entry.shown = entry.confirmed;
          notify(entry);
        };
        applied.then(
          (value) => settleToggle(value !== false),
          () => settleToggle(false),
        );
        notify(entry);
        return true;
      }
      // Only an explicit false is a refusal (legacy mounts return nothing).
      if (applied === false) {
        entry.shown = previous;
        notify(entry);
        return false;
      }
      entry.confirmed = next;
      notify(entry);
      return true;
    },
    status(id) {
      const entry = feeds.get(id);
      return entry ? statusOf(entry) : null;
    },
    destroy(id, only = undefined) {
      const entry = feeds.get(id);
      if (!entry) return false;
      // `only` scopes the clear to one handle: a phase releasing its own
      // settled mount marks the row pending only while the row still holds
      // THAT handle. A remount that has already published a newer handle keeps
      // it — its layer is live and is not this phase's to clear.
      const scoped = only !== undefined;
      if (scoped && entry.handle !== only) return false;
      // Invalidate every switch in flight: its answer describes a mount that is
      // gone, and the handle a remount publishes must not inherit the verdict.
      entry.mountToken += 1;
      entry.toggleSeq += 1;
      const handle = entry.handle;
      entry.handle = null;
      entry.available = false;
      entry.shown = true;
      entry.confirmed = true;
      entry.settled = false;
      // A scoped clear forgets the row AND tears the layer down: the phase
      // that published it is going away, and a handle left running with no row
      // to reach it is a leak.
      tearDownMount(handle);
      // The section's subscriptions stay: the hub outlives the phase, so the
      // same rows hear about the remount that settles next. Publish the removal
      // now, or a live block keeps a row whose layer the map no longer has.
      notify(entry);
      return true;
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
 * Adapter over the data manager that OWNS the catalog rows: enable state and
 * opacity come from the catalog's own live state, not from whether a row
 * happens to be painted in DATA LAYERS. The DOM bridge below cannot answer
 * once that panel is unmounted (collapsed rail card never built, phone sheet
 * closed) or when the layer finder filters the row out, so every control built
 * on it silently reverted. Opacity is only offered when the manager exposes a
 * setter; a catalog with no opacity control reports null and draws no slider.
 *
 * @param {{
 *   rows: () => Array<{id: string, enabled?: boolean, opacity?: number}>,
 *   setEnabled?: (id: string, on: boolean) => boolean|void,
 *   setOpacity?: ((id: string, fraction: number) => boolean|void)|null,
 * }} manager
 */
export function createLayerStateAdapter(manager) {
  const rowFor = (id) =>
    (manager?.rows?.() ?? []).find((row) => row?.id === id);
  const hasOpacity = typeof manager?.setOpacity === 'function';
  return {
    /** The catalog's live opacity support decides whether a slider is drawn. */
    supportsOpacity: hasOpacity,
    isEnabled(id) {
      const enabled = rowFor(id)?.enabled;
      return typeof enabled === 'boolean' ? enabled : null;
    },
    setEnabled(id, on) {
      if (!rowFor(id) || typeof manager?.setEnabled !== 'function')
        return false;
      manager.setEnabled(id, Boolean(on));
      return true;
    },
    opacity(id) {
      if (!hasOpacity) return null;
      const value = Number(rowFor(id)?.opacity ?? 1);
      return Number.isFinite(value) ? value : null;
    },
    setOpacity(id, fraction) {
      if (!hasOpacity || !rowFor(id)) return false;
      const next = Number(fraction);
      if (!Number.isFinite(next)) return false;
      manager.setOpacity(id, Math.min(Math.max(next, 0), 1));
      return true;
    },
  };
}

/**
 * The ocean rows' real owner: the application's layer catalog (the data
 * manager LayerPanel reads) plus the per-layer opacity model that owns the
 * Data Layers sliders. The Map layers panel's own `state.layers` is the
 * OVERLAY list (imagery and vector charts from /basemap/config.json) and
 * carries none of the ocean ids, so an adapter built on it answered "no such
 * row" for every ocean toggle and each control reverted. The catalog is
 * created AFTER the basemap mounts (the app's data phase runs later than the
 * scene phase), so it is resolved on every read, never captured once.
 *
 * Only the ten ocean ids are answered for: a row here can never enable or dim
 * another layer. A layer the catalog does not register has no row state
 * (null), and a toggle for one is refused, so nothing else in the app moves.
 *
 * @param {{
 *   getManager?: () => object|null,
 *   getOpacity?: () => {get: Function, set: Function, has?: Function}|null,
 *   fallback?: object|null,
 * }} [options]
 */
export function createOceanCatalogRows({
  getManager = () => null,
  getOpacity = () => null,
  fallback = null,
  events = null,
} = {}) {
  /** The registered catalog, or null while the data phase has not run. */
  const catalog = () => {
    const next = getManager();
    if (!next || typeof next.isEnabled !== 'function') return null;
    return typeof next.setEnabled === 'function' ? next : null;
  };
  const registered = (manager, id) =>
    typeof manager?.layers?.has === 'function'
      ? manager.layers.has(id) === true
      : true;
  const opacityModel = () => {
    const next = getOpacity();
    return next &&
      typeof next.get === 'function' &&
      typeof next.set === 'function'
      ? next
      : null;
  };
  /** The ids this adapter answers for: nothing else can move a row here. */
  const ownedIds = new Set(OCEAN_ROWS.map((row) => row.id));
  /** Section listeners, told after every move this adapter actually hears. */
  const listeners = new Set();
  let boundManager = null;
  let boundModel = null;
  let detachBindings = [];
  let detachPublish = null;
  /**
   * The catalog's own activity types that can move a row: a layer appeared or
   * went away, or its visibility settled. Everything else it publishes —
   * `data-updated`, `status`, `refresh-*`, `panel` — is a data tick that fires
   * many times a second and changes nothing a toggle or slider shows, so the
   * rows stay still through it.
   */
  const VISIBILITY_ACTIVITY = new Set(['visibility-settled', 'registrations']);
  /**
   * The event the app's data phase fires when it publishes or withdraws the
   * layer catalog. Without it, a block that mounted before the data phase ran
   * only learned about the catalog on the next paint it was handed.
   */
  const CATALOG_PUBLISHED = 'gev-layer-catalog';
  /** The page that announces a publish: the window the panels live on. */
  const eventTarget = () => {
    if (events && typeof events.addEventListener === 'function') return events;
    const win = globalThis?.window;
    if (win && typeof win.addEventListener === 'function') return win;
    return typeof globalThis?.addEventListener === 'function'
      ? globalThis
      : null;
  };
  /**
   * Follow whatever owns the rows NOW. The data phase publishes the catalog
   * after this block mounts, and a remount publishes a replacement, so the
   * pair is re-resolved on every bind. The previous pair's subscriptions are
   * dropped in the same step: a catalog that is gone must not keep repainting
   * rows the live one owns.
   */
  const bind = () => {
    const manager = catalog();
    const model = opacityModel();
    if (manager === boundManager && model === boundModel) return;
    for (const off of detachBindings.splice(0)) {
      try {
        off?.();
      } catch {
        // A subscription that cannot be undone is still not this block's.
      }
    }
    boundManager = manager;
    boundModel = model;
    const follow = (source) => {
      let off = null;
      try {
        if (typeof source?.subscribeActivity === 'function') {
          // The typed lane: it carries what moved, so data ticks are dropped
          // here instead of repainting every row on the map's tick rate.
          off = source.subscribeActivity((change) => {
            if (
              change &&
              typeof change.type === 'string' &&
              !VISIBILITY_ACTIVITY.has(change.type)
            )
              return;
            announce(change);
          });
        } else if (typeof source?.subscribe === 'function') {
          // The opacity model has only this lane, and it carries no payload: a
          // value it publishes IS a row change, so every notice repaints.
          off = source.subscribe(announce);
        }
      } catch {
        // A catalog that cannot be watched is re-read on the next paint.
        off = null;
      }
      if (typeof off === 'function') detachBindings.push(off);
    };
    follow(manager);
    follow(model);
  };
  /**
   * A catalog owner moved. The section's rows repaint from live state, so the
   * activity is passed on as "look again", never as a value: the catalog stays
   * the only source of truth.
   */
  const announce = (change) => {
    // Activity for a layer this block does not own is not its news.
    if (
      change &&
      typeof change.layerId === 'string' &&
      !ownedIds.has(change.layerId)
    )
      return;
    // A change can arrive from a catalog that has already been replaced.
    bind();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One row that throws cannot hide the other rows' state.
      }
    }
  };
  /**
   * Hear the data phase publish (or withdraw) the catalog. The block normally
   * mounts BEFORE that phase runs, and its own `bind()` cannot see a catalog
   * that does not exist yet, so this event is what makes an already open panel
   * follow the catalog the moment it arrives — and a replacement, when a
   * remount publishes one — instead of waiting to be poked.
   */
  const followPublishing = () => {
    if (detachPublish) return;
    const target = eventTarget();
    if (!target) return;
    // No row is listening: a torn-down block must not re-bind itself to a
    // catalog that would outlive it.
    const onPublish = () => {
      if (!listeners.size) return;
      announce(null);
    };
    try {
      target.addEventListener(CATALOG_PUBLISHED, onPublish);
    } catch {
      // A page that cannot carry the event is re-read on the next paint.
      return;
    }
    detachPublish = () => {
      try {
        target.removeEventListener(CATALOG_PUBLISHED, onPublish);
      } catch {
        // Nothing left to detach.
      }
    };
  };
  return {
    /** Opacity is offered only while a model controls the rows. */
    get supportsOpacity() {
      if (opacityModel()) return true;
      return Boolean(fallback) && fallback.supportsOpacity !== false;
    },
    isEnabled(id) {
      const manager = catalog();
      if (manager) {
        return registered(manager, id) ? manager.isEnabled(id) === true : null;
      }
      return fallback?.isEnabled?.(id) ?? null;
    },
    /**
     * `revert` runs when the catalog answers LATER with a refusal: an async
     * enable that throws or rejects left the layer off, so the row must be
     * repainted from live state rather than keep the requested switch.
     */
    setEnabled(id, on, revert) {
      const manager = catalog();
      if (manager) {
        if (!registered(manager, id)) return false;
        // The catalog's own user-intent lane: share codes, restoration and
        // every other row read the state this writes.
        let applied;
        try {
          applied = manager.setEnabled(id, Boolean(on), { origin: 'user' });
        } catch {
          return false;
        }
        if (applied != null && typeof applied.then === 'function') {
          const refused = () => {
            try {
              revert?.();
            } catch {
              // A row that cannot repaint is still not a successful switch.
            }
          };
          applied.then((ok) => {
            if (ok === false) refused();
          }, refused);
        } else if (applied === false) {
          // An explicit synchronous refusal is the catalog's own answer.
          return false;
        }
        return true;
      }
      return fallback?.setEnabled?.(id, on) ?? false;
    },
    opacity(id) {
      const model = opacityModel();
      if (model) {
        if (typeof model.has === 'function' && !model.has(id)) return null;
        const value = Number(model.get(id));
        return Number.isFinite(value) ? value : null;
      }
      return fallback?.opacity?.(id) ?? null;
    },
    setOpacity(id, fraction) {
      const model = opacityModel();
      const next = Number(fraction);
      if (!Number.isFinite(next)) return false;
      if (model) {
        if (typeof model.has === 'function' && !model.has(id)) return false;
        model.set(id, Math.min(Math.max(next, 0), 1));
        return true;
      }
      return fallback?.setOpacity?.(id, fraction) ?? false;
    },
    /**
     * Repaint whenever the catalog's own owners move — a Data Layers row, a
     * share code, the opacity model — instead of only when this block is
     * poked. Binds immediately, so a catalog published before this call is
     * followed from its first change.
     * @param {() => void} listener
     * @returns {() => void} Unsubscribe function.
     */
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      bind();
      followPublishing();
      return () => {
        listeners.delete(listener);
        // The last row to let go releases the owners' subscriptions too, or a
        // destroyed block would keep repainting itself from a live catalog.
        if (listeners.size) return;
        for (const off of detachBindings.splice(0)) {
          try {
            off?.();
          } catch {
            // Nothing left to hear from a source that cannot be released.
          }
        }
        // The publish event outlives the block: let it go too.
        detachPublish?.();
        detachPublish = null;
        boundManager = null;
        boundModel = null;
      };
    },
    /**
     * Re-resolve the owners. A catalog can arrive (the data phase runs after
     * the scene phase) or be replaced (a remount) without any event this
     * adapter can hear, so every paint checks who owns the rows now.
     */
    sync() {
      bind();
      followPublishing();
    },
  };
}

/**
 * A row's own controls in the Data Layers panel, reached by its layer id.
 * Only a fallback: it can only answer while the panel is mounted AND the row is
 * not filtered out, so callers that have the data manager pass
 * `createLayerStateAdapter` instead.
 * `LayerRows.vue` paints each row as `.data-toggle-row[data-layer-id=…]` with a
 * `.data-toggle-btn` and, when the layer has one, an `OpacityHost` range
 * (0…100 %).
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
    // A catalog that answers later can still refuse: repaint this row from the
    // layer's live state instead of leaving a checkbox the map does not follow.
    const revert = () => {
      const live = layerRows.isEnabled(spec.id);
      box.checked = live == null ? !box.checked : live;
    };
    if (!layerRows.setEnabled(spec.id, Boolean(box.checked), revert)) {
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
  // A catalog without an opacity control gets no slider here either: an input
  // that cannot reach the layer is worse than no input. The listener is bound
  // ONCE, unconditionally: the opacity model that controls a layer can arrive
  // after this row was built (the app's data phase runs later than the scene
  // phase), so a slider that only becomes visible later must still drive it.
  const paint = () => {
    const value = layerRows.opacity(spec.id);
    if (value == null) return;
    opacity.value = String(Math.round(value * 100));
    out.textContent = `${Math.round(value * 100)}%`;
  };
  opacity.addEventListener('input', () => {
    const value = Number(opacity.value);
    out.textContent = `${Math.round(value)}%`;
    // A refused write (no model, or a layer this row does not own) shows the
    // live value again, never a number the layer is not using.
    if (layerRows.setOpacity(spec.id, value / 100) === false) paint();
  });
  if (layerRows?.supportsOpacity === false) {
    opacity.hidden = true;
    out.hidden = true;
  }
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

  /** One labelled group: its subhead, its note and the list that holds rows. */
  const fishingGroup = ({ title, note, cls = '', tag = 'ul', attrs = {} }) => {
    const wrap = el(doc, 'div', {
      cls: `gev-fishing-group${cls ? ` ${cls}` : ''}`,
      parent: body,
    });
    el(doc, 'h3', {
      cls: 'gev-fishing-subhead',
      text: t(title),
      parent: wrap,
    });
    if (note) {
      el(doc, 'p', { cls: 'gev-fishing-note', text: t(note), parent: wrap });
    }
    const list = el(doc, tag, {
      cls: 'gev-fishing-list',
      parent: wrap,
      attrs: { 'aria-label': t(title), ...attrs },
    });
    return { wrap, list };
  };
  /** Every group that owns rows, in the order the owner reads them. */
  const groups = [];

  let expanded = true;
  const setExpanded = (next) => {
    expanded = Boolean(next);
    section.setAttribute('data-expanded', String(expanded));
    head.setAttribute('aria-expanded', String(expanded));
    caret.textContent = expanded ? '\u25BE' : '\u25B8';
    body.hidden = !expanded;
  };
  head.addEventListener('click', () => {
    setExpanded(!expanded);
    // Opening the block re-reads the live catalog: the app's data phase can
    // publish the layer catalog (and its opacity model) while the card is
    // collapsed, and a row that opened showing nothing must show its state.
    if (expanded) update();
  });

  // ---- Structures found: the charted structures themselves, FIRST ---------
  // Owner grouping: a fishing card is read for the structures, so the four
  // ocean layers that draw a charted reef, platform, wreck/obstruction or
  // pipeline open the block. Water, weather and depth are context and sit
  // after the private gate.
  const structures = fishingGroup({
    title: msg('Structures found'),
    note: msg('Charted reefs, platforms, wrecks, obstructions and pipelines.'),
    cls: 'gev-fishing-structures',
  });
  groups.push(structures.wrap);
  const structureRows = STRUCTURE_ROWS.map((spec) =>
    oceanRow(doc, structures.list, spec, { layerRows: rows, onOpenDataLayers }),
  );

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
          // A private row's label is translated exactly like every other row's.
          'aria-label': t(spec.label),
        },
      });
      el(doc, 'span', {
        cls: 'gev-fishing-name',
        parent: label,
        text: t(spec.label),
      });
      el(doc, 'span', {
        cls: 'gev-fishing-caveat',
        parent: row,
        text: t(spec.caveat),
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

  // ---- Context layers: the water itself, never a structure ---------------
  const context = fishingGroup({
    title: msg('Context layers'),
    note: msg(
      'Water, weather and depth context. None of these is a structure.',
    ),
    cls: 'gev-fishing-context',
  });
  groups.push(context.wrap);
  const contextRows = CONTEXT_ROWS.map((spec) =>
    oceanRow(doc, context.list, spec, { layerRows: rows, onOpenDataLayers }),
  );
  /** Every ocean row: state sync and search cover both groups the same way. */
  const oceanRows = [...structureRows, ...contextRows];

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
  const chartList = el(doc, 'div', {
    cls: 'gev-fishing-list gev-fishing-chart-rows',
    parent: charts,
    attrs: { role: 'list', 'aria-label': t('Sea-floor charts') },
  });
  /** overlay id -> {row, box, range, moved} */
  const chartRows = new Map();
  /** Rows borrowed from the panel, with the parent they came from. */
  const borrowed = new Map();

  /** Give every borrowed row back where it came from (panel rebuild/destroy). */
  const restoreBorrowed = () => {
    for (const [element, home] of borrowed) {
      try {
        home?.append?.(element);
      } catch {
        // A removed home means the panel is gone too: nothing to restore.
      }
    }
    borrowed.clear();
  };

  const renderCharts = (nextRows) => {
    // The runtime chart rows are the Map layers panel's OWN rows, moved here in
    // panel order. Building a second checkbox/slider per overlay put two
    // controls for one layer inside one card, and the duplicate went stale the
    // moment the panel's own row changed. Only a row the panel cannot hand over
    // (headless test doc, or an overlay with no element) is drawn here.
    // Hand the previous batch back before clearing: the section is removed as a
    // whole when the panel rebuilds, and a borrowed row would go with it.
    restoreBorrowed();
    chartList.replaceChildren?.();
    if (!chartList.replaceChildren) chartList.children.length = 0;
    chartRows.clear();
    for (const overlay of nextRows) {
      if (overlay.element) {
        borrowed.set(
          overlay.element,
          overlay.element.parentNode ?? overlay.element.parent ?? null,
        );
        overlay.element.setAttribute?.('data-fishing-chart', 'true');
        chartList.append?.(overlay.element);
        const box = overlay.element.querySelector?.('input[type="checkbox"]');
        const range = overlay.element.querySelector?.('input[type="range"]');
        if (box) box.checked = Boolean(overlay.enabled);
        if (range)
          range.value = String(Math.round(Number(overlay.opacity ?? 1) * 100));
        chartRows.set(overlay.id, {
          row: overlay.element,
          box,
          range,
          label: overlay.label ?? overlay.id,
          moved: true,
        });
        continue;
      }
      const row = el(doc, 'div', {
        cls: 'gev-fishing-row',
        parent: chartList,
        attrs: { 'data-overlay-row': overlay.id, role: 'listitem' },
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
      chartRows.set(overlay.id, {
        row,
        box,
        range,
        label: overlay.label ?? overlay.id,
      });
    }
    charts.hidden = chartRows.size === 0;
  };
  renderCharts(overlays?.rows?.() ?? []);

  /** The block's own search text; '' shows everything. */
  let query = '';

  /** Rows an element owns, on a real DOM node or the test's fake tree. */
  const rowsIn = (root) =>
    typeof root?.find === 'function'
      ? root.find((node) => node?.attrs?.['data-layer'] !== undefined)
      : [...(root?.querySelectorAll?.('[data-layer]') ?? [])];

  /**
   * Hide the rows the search box does not match, and hide a group whose rows
   * are all filtered out. The chart rows are the panel's own rows, moved here,
   * so the panel's search cannot reach them: this is how they stay searchable
   * from the one box at the top of the card.
   */
  const applyQuery = () => {
    for (const { row, spec } of oceanRows)
      row.hidden = !matchesQuery(spec, query);
    for (const wrap of groups) {
      const owned = rowsIn(wrap);
      wrap.hidden =
        owned.length > 0 && owned.every((row) => row.hidden === true);
    }
    for (const [id, entry] of chartRows)
      entry.row.hidden = !matchesQuery({ label: entry.label, id }, query);
    if (chartRows.size > 0) {
      let shown = 0;
      for (const entry of chartRows.values())
        if (entry.row.hidden !== true) shown += 1;
      charts.hidden = shown === 0;
    }
  };

  /**
   * The panel's rows are borrowed, not copied: a reorder or a state update in
   * the Map layers panel can append one back into its own group. Put it back
   * here, once, so the card never loses a chart row to the panel it came from.
   */
  const reclaimCharts = () => {
    for (const entry of chartRows.values()) {
      const parent = entry.row?.parentNode ?? entry.row?.parent ?? null;
      if (parent !== chartList) chartList.append?.(entry.row);
    }
  };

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
    // The catalog that owns these rows can arrive AFTER this block mounted,
    // and a remount publishes a replacement: re-resolve the owners before
    // reading, then make sure this block is listening to whoever owns now.
    rows?.sync?.();
    followCatalog();
    for (const { box, opacity, out, spec } of oceanRows) {
      const enabled = rows.isEnabled(spec.id);
      if (enabled != null) box.checked = enabled;
      const value = rows.opacity(spec.id);
      // The catalog can arrive after the block was built (the app's data
      // phase runs later than the scene phase), so the slider follows the
      // layer's LIVE opacity support: shown once a model controls it, hidden
      // while none does. An input that cannot reach the layer is worse than
      // no input.
      const canDim = rows.supportsOpacity !== false && value != null;
      opacity.hidden = !canDim;
      out.hidden = !canDim;
      if (value != null) {
        opacity.value = String(Math.round(value * 100));
        out.textContent = `${Math.round(value * 100)}%`;
      }
    }
    const nextRows = next?.overlays ?? overlays?.rows?.() ?? [];
    const ids = nextRows.map((overlay) => overlay.id).join();
    if (ids !== [...chartRows.keys()].join()) renderCharts(nextRows);
    // Same rows offered: the Map layers panel's own update may have appended
    // one back into its group. Claim it again before syncing its value, so the
    // card shows each chart exactly once.
    else reclaimCharts();
    for (const overlay of nextRows) {
      const entry = chartRows.get(overlay.id);
      if (!entry) continue;
      if (entry.box) entry.box.checked = Boolean(overlay.enabled);
      // A borrowed row keeps its own slider; only the value is synced.
      const pct = Math.round(Number(overlay.opacity ?? 1) * 100);
      if (entry.range) entry.range.value = String(pct);
    }
    applyQuery();
  };

  /**
   * Follow the catalog's own activity. The Data Layers rows, the share codec
   * and the opacity sliders all move these same layers, so a row that only
   * repainted when this card was poked showed a switch the map had already
   * changed. One subscription per block; `destroy()` lets it go.
   */
  let oceanUnsub = null;
  const followCatalog = () => {
    if (oceanUnsub || typeof rows?.subscribe !== 'function') return;
    const off = rows.subscribe(() => update());
    oceanUnsub = typeof off === 'function' ? off : null;
  };

  // The row's live state is the catalog's, so read it once at build: a
  // manager that already exists (a remount, or a page that restored state)
  // has to show its own toggles and opacities, not an empty row.
  followCatalog();
  update();

  return {
    element: section,
    ready,
    update,
    /** The card's search box: hide the rows that do not match ('' shows all). */
    setQuery(nextQuery) {
      if (destroyed) return;
      query = String(nextQuery ?? '');
      applyQuery();
    },
    /** Re-read the live catalog: the card opened, or a model arrived. */
    sync() {
      update();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const unsubscribe of privateUnsubs.splice(0)) unsubscribe?.();
      // Stop following the layer catalog: a removed block must not repaint
      // itself from the catalog that outlives it.
      oceanUnsub?.();
      oceanUnsub = null;
      // Never take the panel's own rows down with this section.
      restoreBorrowed();
      section.remove?.();
    },
  };
}
