// Byrd-IT: load the AIS loiter-candidates layer onto the map, for the two
// accounts the server will actually answer (card t_7224d971). Built on
// `createLocalGeoJsonLayer` (src/data/localGeojsonCore.js) — the same
// production layer factory oceanLayers/usgsWater use — called directly
// here rather than registered as a Data Layers catalog row, so there is NO
// toggle, NO panel entry, and NO row for anyone to see: its existence (and
// its click-card facts, lat/lon, boats, nearest feature, confidence note and
// the caveats) depends entirely on a successful fetch of the gated API.
//
// Earlier version of this module drew through the page's session file
// import (`geoFileImport.importFiles`), the same path boat-history/trip
// planner/saved trips use for THEIR OWN map output. That path turned out to
// discard every GeoJSON property but `name` and attach no click handler at
// all (review finding on this card: per-point facts were written into the
// GeoJSON and unit-tested, but never reached the map UI). createLocalGeo
// JsonLayer's own click handling (registerEntityContext/selectEntityContext,
// wired through its own `services` deps) is what actually shows facts when
// a marker is clicked, via the existing global-context-panel — no new UI
// surface was written for this card.

import { fetchLoiterCandidates } from './client.js';
import { candidatesToFeatures } from './export.js';

export const LAYER_ID = 'byrdit-loiter-candidates';
export const LAYER_NAME = 'AIS loiter candidates (private)';
export const LAYER_SOURCE = 'Private research (byrdit/audis only)';

/**
 * @param {{
 *   viewer?: object,
 *   services?: object,
 *   fetchImpl?: typeof fetch,
 *   createLayer?: (options: object, services: object) => object,
 * }} [deps]
 * @returns {Promise<{ layer: object, setShow: (visible: boolean) =>
 *   Promise<boolean>, destroy(): void }|null>}
 */
export async function initLoiterCandidates({
  viewer = null,
  services = null,
  fetchImpl = globalThis.fetch,
  createLayer = null,
} = {}) {
  if (!viewer || !services || typeof createLayer !== 'function') return null;
  const data = await fetchLoiterCandidates({ fetchImpl });
  if (!data || !data.points.length) return null;
  const features = candidatesToFeatures(data);
  if (!features.length) return null;
  const layer = createLayer(
    {
      id: LAYER_ID,
      name: LAYER_NAME,
      icon: '🚤',
      source: LAYER_SOURCE,
      labels: true,
      // A caller-owned loader: createLocalGeoJsonLayer fetches nothing
      // itself, it only draws what this returns (fetched once already,
      // above). Matches the "Data Library" loader contract it expects.
      loadFeatures: async () => features,
    },
    services,
  );
  if (!layer || typeof layer.enable !== 'function') return null;
  try {
    await layer.enable(viewer);
  } catch {
    try {
      layer.destroy?.(viewer);
    } catch {
      // Already failing; nothing more to do.
    }
    return null;
  }

  // `enable()` is asynchronous on the production layer (it fetches nothing,
  // but it builds and uploads the draw sets), so a switch is only real once
  // its enable has settled. Every switch takes a ticket: a settle that is no
  // longer the newest request — or that lands after a teardown — answers
  // false and leaves nothing drawn, instead of reporting a success the map
  // never reached.
  let destroyed = false;
  let request = 0;

  return {
    layer,
    /**
     * Hide or show the ONE tools-phase mount. disable()/enable() keep the
     * parsed features cached (see localGeojsonCore), so this never refetches.
     * @param {boolean} visible
     * @returns {Promise<boolean>} Whether the map is now in that state.
     */
    async setShow(visible) {
      const ticket = ++request;
      if (destroyed) return false;
      const show = Boolean(visible);
      if (!show) {
        try {
          layer.disable?.(viewer);
        } catch {
          return false;
        }
        return !destroyed && ticket === request;
      }
      try {
        await layer.enable?.(viewer);
      } catch {
        return false;
      }
      if (destroyed) {
        // The owner let this mount go while enable() was in flight: the
        // layer came back drawn after the teardown, so put it down again.
        try {
          layer.disable?.(viewer);
        } catch {
          // Nothing more to do; the owner is destroying it anyway.
        }
        return false;
      }
      // A newer switch (or a hide) landed while this one was in flight: this
      // settle is not the state of the map.
      return ticket === request;
    },
    destroy() {
      destroyed = true;
      request += 1;
      try {
        layer.destroy?.(viewer);
      } catch {
        // Best-effort cleanup only.
      }
    },
  };
}
