/**
 * Ground height under a list of points for the site design feature: the
 * globe's terrain provider when that provider has real heights, else the
 * `/api/terrain/heights` proxy (lon,lat;lon,lat …, 64 points per call,
 * `results[i].ellipsoid`). Heights are ellipsoidal (WGS84), the datum the
 * globe draws in and the design's `groundM` means.
 *
 * NOTHING here reads a height from the Google Photorealistic 3D Tiles: no
 * sampleHeight, clampToHeight or scene pick of any kind. The operator places
 * cameras on the terrain surface, and the terms forbid measuring the tiles in
 * code. A guard test greps this directory for those calls.
 *
 * Answers are cached by five decimal places (~1.1 m), the same rounding the
 * terrain proxy uses, so a drag along one building asks once. The lookup never
 * rejects: a point nobody could answer is null, and the caller draws it at its
 * own fallback.
 */
import * as Cesium from 'cesium';
import { hasRealTerrain } from '../skyView/observer.js';

/** The proxy route (server/providers/terrain.js). */
export const TERRAIN_HEIGHTS_URL = '/api/terrain/heights';
/** Points per request: the proxy's batch size, and well under a header limit. */
export const MAX_POINTS_PER_CALL = 64;
/** Terrain samples per batch: one tile request covers a batch of points. */
const SAMPLE_BATCH = 400;
const SAMPLE_TIMEOUT_MS = 20000;
const FETCH_TIMEOUT_MS = 20000;

/** Rounded cache key for a point: 5 decimal places is about 1.1 m. */
export function groundKey(point) {
  const lon = Number(point?.lon);
  const lat = Number(point?.lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return `${lon.toFixed(5)},${lat.toFixed(5)}`;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('terrain timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * @param {{ viewer?: object, cesium?: object, fetchImpl?: Function,
 *   cache?: Map<string, number> }} [deps]
 * @returns {(points: {lon:number,lat:number}[]) => Promise<(number|null)[]>}
 */
export function createGroundLookup({
  viewer = null,
  cesium = Cesium,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  cache = new Map(),
} = {}) {
  const known = (point) => {
    const key = groundKey(point);
    return key && cache.has(key) ? cache.get(key) : null;
  };
  const providerOf = () => {
    try {
      return viewer?.terrainProvider ?? viewer?.scene?.globe?.terrainProvider;
    } catch {
      return null;
    }
  };
  const canSample = () =>
    Boolean(
      cesium &&
      typeof cesium.sampleTerrainMostDetailed === 'function' &&
      hasRealTerrain(cesium, providerOf()),
    );

  /** Ask the globe's own terrain provider for whatever is not cached yet. */
  async function sample(points) {
    const provider = providerOf();
    const wanted = new Map();
    for (const point of points) {
      const key = groundKey(point);
      if (key && !cache.has(key)) wanted.set(key, point);
    }
    if (!wanted.size) return;
    const entries = [...wanted.entries()];
    for (let i = 0; i < entries.length; i += SAMPLE_BATCH) {
      const slice = entries.slice(i, i + SAMPLE_BATCH);
      const cartos = slice.map(([, p]) =>
        cesium.Cartographic.fromDegrees(p.lon, p.lat),
      );
      const sampled = await withTimeout(
        cesium.sampleTerrainMostDetailed(provider, cartos),
        SAMPLE_TIMEOUT_MS,
      );
      slice.forEach(([key], j) => {
        const h = sampled?.[j]?.height;
        if (Number.isFinite(h)) cache.set(key, h);
      });
    }
  }

  /** Ask the terrain heights proxy for whatever is still unknown. */
  async function fetchHeights(points) {
    if (!fetchImpl) return;
    const wanted = new Map();
    for (const point of points) {
      const key = groundKey(point);
      if (key && !cache.has(key)) wanted.set(key, point);
    }
    const entries = [...wanted.entries()];
    for (let i = 0; i < entries.length; i += MAX_POINTS_PER_CALL) {
      const slice = entries.slice(i, i + MAX_POINTS_PER_CALL);
      const query = slice
        .map(([, p]) => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`)
        .join(';');
      let json = null;
      try {
        const res = await withTimeout(
          fetchImpl(`${TERRAIN_HEIGHTS_URL}?points=${query}`, {
            credentials: 'same-origin',
            headers: { 'x-requested-with': 'gev' },
          }),
          FETCH_TIMEOUT_MS,
        );
        if (!res?.ok) continue;
        json = await res.json();
      } catch {
        continue;
      }
      const results = Array.isArray(json?.results) ? json.results : [];
      slice.forEach(([key], j) => {
        const h = Number(results[j]?.ellipsoid);
        if (Number.isFinite(h)) cache.set(key, h);
      });
    }
  }

  /**
   * @param {{lon:number,lat:number}[]} points
   * @returns {Promise<(number|null)[]>} The ellipsoid height under each point,
   *   in the same order; null where neither source could answer. Never rejects.
   */
  return async function lookupGround(points) {
    const list = (Array.isArray(points) ? points : [])
      .map((p) => {
        const lon = Number(p?.lon);
        const lat = Number(p?.lat);
        return Number.isFinite(lon) && Number.isFinite(lat)
          ? { lon, lat }
          : null;
      })
      .filter(Boolean);
    if (!list.length) return [];
    const missing = () =>
      list.filter((p) => {
        const key = groundKey(p);
        return key && !cache.has(key);
      });
    try {
      if (canSample() && missing().length) await sample(list);
    } catch {
      /* the terrain tiles may not be loaded: the proxy can still answer */
    }
    try {
      if (missing().length) await fetchHeights(list);
    } catch {
      /* a failed request leaves those points unknown, not the call failed */
    }
    return list.map((p) => known(p));
  };
}
