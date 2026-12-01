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
 * Ask the server whether this login may see the fishing candidates and, if
 * so, draw them. Never throws: a boot sequence calling it cannot be broken
 * by the network, the server, or a scene that cannot draw. Call it once.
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
  let set = null;
  try {
    const me = await readJson(fetchImpl, ME_URL);
    if (me?.available !== true) return noLayer();

    const data = await readJson(fetchImpl, POINTS_URL);
    if (data?.enabled !== true) return noLayer();
    const points = Array.isArray(data.points) ? data.points : [];
    const items = candidateDrawItems(points);
    if (!items.icons.length) return noLayer();


    const draw = drawOfImpl(viewer);
    if (typeof draw?.icons !== 'function') return noLayer();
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
    return {
      mountedAt: now(),
      /**
       * Hide or show THIS mount without touching its data: the icon rows stay
       * uploaded and the click cards stay registered, so turning the row back
       * on never refetches and never remounts.
       */
      setShow(visible) {
        if (destroyed) return false;
        shown = Boolean(visible);
        try {
          for (let row = 0; row < items.icons.length; row += 1) {
            set?.setShown?.(row, shown);
          }
          services.overlayHost?.setVisible?.(SOURCE_NAME, shown);
        } catch {
          // A renderer that cannot hide leaves the marks drawn; the row still
          // reflects the requested state rather than destroying the layer.
        }
        return true;
      },
      isShown() {
        return shown && !destroyed;
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        shown = false;
        try {
          set?.dispose?.();
        } catch {
          // The set is the renderer's to fail over; the cards still go.
        }
        set = null;
        try {
          services.overlayHost.clearSource(SOURCE_NAME);
        } catch {
          // Same: a host that cannot clear has nothing of ours to clear.
        }
      },
    };
  } catch {
    // A scene with no draw port, a rejected fetch, a body that is not JSON:
    // all the same here. Give back anything half-drawn and stay quiet.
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
