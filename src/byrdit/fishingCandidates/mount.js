/**
 * @module byrdit/fishingCandidates/mount
 * @description Mounts the fishing-candidates overlay for this session, once.
 *
 * Owner order 2026-11-29: these marks are visible only to the logins in the
 * server allow-list (server/byrdit/fishingCandidates/identity.js), and to
 * nobody else — any other login must not even be able to tell they exist. So
 * the server decides (GET .../me, then the data route's own `enabled` flag)
 * and this module only draws what it is handed: no panel row, no toggle, no
 * menu entry, no retry and no polling. One fetch pair per page load, and for
 * a login the server says no to, an empty handle and no console noise at
 * all. That is the whole footprint, by design.
 *
 * Two rules this module has to hold to on its own, because the renderer and
 * the hub will not hold them for it:
 *
 * 1. The draw port's real toggle is the set's `show` property
 *    (src/render/contract/draw.d.ts, `DrawSet`). There is no per-row
 *    `setShown`: hiding is `set.show = false`, which keeps every item in the
 *    set. A mount that answers "shown" without setting that property is
 *    reporting a state the map is not in.
 * 2. One live set per id: `draw.icons({ id: ICON_SET })` THROWS while a set
 *    with that id is live, and the overlay host holds one entry table per
 *    source name. So the newest mount of ours owns both, and an older mount
 *    settling or being let go LATE must neither draw over nor clear out the
 *    newer one. That is what the per-scene generation below is for.
 */
import { localGeoJsonServices } from '../../app/localGeojsonServices.js';
import { createInfrastructureOverlayEntry } from '../../data/infrastructureOverlayEntry.js';
import { fromDegrees } from '../../geo/ellipsoid.js';
import { drawOf } from '../../render/rendererOf.js';
import {
  ICON_SET,
  MARKER_ACCENT,
  MARKER_RGBA,
  SOURCE_NAME,
  candidateDrawItems,
} from './layer.js';

/** Whether the current login may see the marks; always answers 200. */
export const ME_URL = '/api/byrdit/fishing-candidates/me';
/** The marks themselves: 403 for a login the server does not allow. */
export const POINTS_URL = '/api/byrdit/fishing-candidates';

/** A handle that draws nothing and cleans up nothing. */
const noLayer = () => ({ destroy() {} });

/** One GET, read as JSON; null for any answer that is not a 200. */
async function readJson(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response || response.ok !== true) return null;
  return response.json();
}

/**
 * Who owns the one icon set and the one card source on each scene: the
 * newest mount that claimed it, and a counter that makes every older mount
 * stale from the moment it starts. Per scene (a viewer), so a mount on one
 * map never lets go of another map's set.
 */
const scenes = new WeakMap();
/** The slot for a mount with no viewer to key on (fake viewers, embeds). */
const looseSlot = { generation: 0, drawn: null };

function slotFor(viewer) {
  if (!viewer || typeof viewer !== 'object') return looseSlot;
  let slot = scenes.get(viewer);
  if (!slot) {
    slot = { generation: 0, drawn: null };
    scenes.set(viewer, slot);
  }
  return slot;
}

/**
 * Ask the server whether this login may see the fishing candidates and, if
 * so, draw them. Never throws: a boot sequence calling it cannot be broken
 * by the network, the server, or a scene that cannot draw. Call it once per
 * scene; a later call supersedes an earlier one, including one still
 * awaiting its fetches.
 * @param {{ viewer?: object, fetchImpl?: Function, services?: object,
 *   drawOf?: Function, now?: () => number }} [deps]
 * @returns {Promise<{ destroy: () => void }>}
 */
export async function attachFishingCandidatesLayer({
  viewer,
  fetchImpl = (...args) => fetch(...args),
  services = localGeoJsonServices,
  drawOf: drawOfImpl = drawOf,
  now = () => Date.now(),
} = {}) {
  const slot = slotFor(viewer);
  // Claim the scene before the first await: whatever a later mount does, this
  // one's fetches settling afterwards draw nothing.
  const token = ++slot.generation;
  const stale = () => token !== slot.generation;
  let set = null;
  try {
    const me = await readJson(fetchImpl, ME_URL);
    if (stale()) return noLayer();
    if (me?.available !== true) return noLayer();

    const data = await readJson(fetchImpl, POINTS_URL);
    if (stale()) return noLayer();
    if (data?.enabled !== true) return noLayer();
    const points = Array.isArray(data.points) ? data.points : [];
    const items = candidateDrawItems(points);
    if (!items.icons.length) return noLayer();

    const draw = drawOfImpl(viewer);
    if (typeof draw?.icons !== 'function') return noLayer();

    // A superseded mount of ours still holding ICON_SET would make the
    // renderer refuse this one ("a set with id … is live"), and its cards
    // would be cleared from under this mount when its owner let it go late.
    // Let it go here, before this mount draws.
    if (slot.drawn) {
      const previous = slot.drawn;
      slot.drawn = null;
      previous.letGo();
    }

    set = draw.icons({ id: ICON_SET, show: true });
    set.set(
      items.icons.map((icon) => ({
        id: icon.id,
        // The one conversion layer.js leaves to this side.
        pos: fromDegrees(icon.lon, icon.lat, 0),
        image: icon.image,
        size: icon.size,
        scale: icon.scale,
        anchor: icon.anchor,
        label: icon.label,
        meta: { source: SOURCE_NAME },
      })),
    );
    services.overlayHost.setEntries(
      SOURCE_NAME,
      items.cards.map((card) =>
        createInfrastructureOverlayEntry({
          id: card.id,
          source: SOURCE_NAME,
          position: fromDegrees(card.lon, card.lat, 0),
          title: card.title,
          details: card.details,
          accent: MARKER_ACCENT,
          priority: 1,
        }),
      ),
    );

    let destroyed = false;
    let shown = true;
    const record = {
      token,
      /** Let this mount go without asking its owner: a newer one took over. */
      letGo() {
        destroyed = true;
        shown = false;
        try {
          set?.dispose?.();
        } catch {
          // The set is the renderer's to fail over.
        }
        set = null;
        try {
          services.overlayHost?.clearSource?.(SOURCE_NAME);
        } catch {
          // A host that cannot clear has nothing of ours to clear.
        }
      },
    };
    slot.drawn = record;

    return {
      mountedAt: now(),
      /**
       * Hide or show THIS mount without touching its data: the set's items
       * stay uploaded and the click cards stay registered, so turning the row
       * back on never refetches and never remounts. Answers false — never a
       * pretend success — for a mount that is gone, superseded, or whose
       * renderer refused the switch.
       */
      setShow(visible) {
        if (destroyed || slot.drawn !== record) return false;
        const next = Boolean(visible);
        try {
          if (set) set.show = next;
          services.overlayHost?.setVisible?.(SOURCE_NAME, next);
        } catch {
          // A renderer that cannot switch leaves the marks as they were: say
          // so, so the row reverts instead of lying about the map.
          return false;
        }
        shown = next;
        return true;
      },
      isShown() {
        return shown && !destroyed && slot.drawn === record;
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        shown = false;
        // A mount of ours still in flight is stale from here: it must not
        // draw after this teardown.
        if (slot.generation === token) slot.generation += 1;
        // Only the mount still holding the source clears it; a newer mount's
        // set and cards are not ours to remove.
        const mine = slot.drawn === record;
        if (mine) slot.drawn = null;
        try {
          set?.dispose?.();
        } catch {
          // The set is the renderer's to fail over; the cards still go.
        }
        set = null;
        if (mine) {
          try {
            services.overlayHost.clearSource(SOURCE_NAME);
          } catch {
            // Same: a host that cannot clear has nothing of ours to clear.
          }
        }
      },
    };
  } catch {
    // A scene with no draw port, a rejected fetch, a body that is not JSON,
    // or a renderer that refused the id (a live set this mount could not
    // supersede): all the same here. Give back anything half-drawn and stay
    // quiet.
    try {
      set?.dispose?.();
    } catch {
      // Nothing more to do; the set stays the renderer's.
    }
    return noLayer();
  }
}

/** The pin colour this mount draws, for callers that badge it in a legend. */
export const PIN_RGBA = MARKER_RGBA;
