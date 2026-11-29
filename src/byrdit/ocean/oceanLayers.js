/**
 * Byrd-IT fork: ocean point-data layers.
 *
 * Five layers under the layer panel's "Ocean" group, all drawn by the shared
 * local GeoJSON layer (src/data/localGeojsonCore.js) from this fork's own
 * server routes (`/api/byrdit/ocean/layer/<layer>`, see the client/server
 * contract in the card's brief):
 *
 * - US Wrecks & Obstructions, Artificial Reefs, Gulf Oil & Gas Platforms and
 *   Gulf Pipelines load only the charted features inside the camera's view
 *   rectangle, and re-load when the camera settles somewhere new. The full
 *   sets are tens of thousands of features, so a view wider than the layer's
 *   own limit loads nothing and asks the operator to zoom in instead of
 *   pulling a whole ocean.
 * - Weather Buoys (NOAA) is a few hundred stations: it loads whole, and
 *   re-fetches every 10 minutes while it is on (buoy reports move).
 *
 * A failed route (503 source_unavailable, 429, 5xx, a network error, or a body
 * with no feature array) is reported as `source unavailable`, never as an
 * empty map that looks like "nothing is there".
 *
 * Every good load dates the layer's row: "<provider> · data as of <date>",
 * with "(last good copy)" when the server served a stale copy and
 * "· showing <n> of <total>" when the view was capped.
 *
 * Wrecks are de-duplicated against the upstream Shipwrecks layer (see
 * ./dedupe.js) so the same charted wreck is not drawn twice.
 */
import { createLocalGeoJsonLayer } from '../../data/localGeojsonCore.js';
import { viewBoxDegrees } from '../usgsWater.js';
import { findCamera } from '../../render/rendererOf.js';
import { dedupeAgainstShipwrecks } from './dedupe.js';

/** The fork's ocean data routes (CONTRACT: /api/byrdit/ocean). */
export const OCEAN_BASE = '/api/byrdit/ocean';
/** The upstream wreck layer the wrecks layer de-duplicates against. */
export const SHIPWRECKS_URL = '/api/shipwrecks';
/** How often the wrecks layer re-reads the upstream wreck set (one hour). */
export const SHIPWRECKS_REFRESH_MS = 60 * 60 * 1000;
/** Weather buoys re-fetch this often while on: their reports move. */
export const BUOY_REFRESH_MS = 10 * 60 * 1000;
/** Camera settle time before a viewport layer reloads (as USGS water). */
export const SETTLE_MS = 400;
/** A view box that moved more than this fraction of its span is a new view. */
export const RELOAD_SPAN_FRACTION = 0.25;
/** The row text when the route has no usable copy of a layer. */
export const SOURCE_UNAVAILABLE = 'source unavailable';
/** The row's line while the server is still filling a cold cache. */
export const SOURCE_WARMING = 'loading from the source, trying again shortly';
/** How long a row waits before asking a still-loading source again. */
export const WARMING_RETRY_MS = 30 * 1000;

/** The error a still-loading route answers with (503 `source_warming`). */
class SourceWarmingError extends Error {
  constructor() {
    super(SOURCE_WARMING);
    this.name = 'SourceWarmingError';
  }
}

/**
 * The ocean layers in panel order.
 * `token` is the layer-panel hotkey letter, `route` the layer name on the
 * route, `maxViewDeg` the widest view (lon or lat span, degrees) the layer
 * still loads — null for a whole-set layer.
 */
export const OCEAN_LAYERS = Object.freeze([
  Object.freeze({
    id: 'byrdit-ocean-wrecks',
    token: 'zv',
    route: 'wrecks',
    name: 'US Wrecks & Obstructions',
    color: '#ff8c42',
    icon: '⚓',
    provider: 'NOAA charts',
    viewport: true,
    maxViewDeg: 12,
    guidance: 'Zoom in to load charted wrecks',
    shipwrecks: true,
  }),
  Object.freeze({
    id: 'byrdit-ocean-reefs',
    token: 'zu',
    route: 'reefs',
    name: 'Artificial Reefs',
    color: '#3ddc97',
    icon: '◆',
    provider: 'State reef programmes',
    viewport: true,
    maxViewDeg: 40,
    guidance: 'Zoom in to load artificial reefs',
    shipwrecks: false,
  }),
  Object.freeze({
    id: 'byrdit-ocean-platforms',
    token: 'zt',
    route: 'platforms',
    name: 'Gulf Oil & Gas Platforms',
    color: '#ffd166',
    icon: '▲',
    provider: 'BOEM',
    viewport: true,
    maxViewDeg: 40,
    guidance: 'Zoom in to load platforms',
    shipwrecks: false,
  }),
  Object.freeze({
    id: 'byrdit-ocean-pipelines',
    token: 'zs',
    route: 'pipelines',
    name: 'Gulf Pipelines',
    color: '#c77dff',
    icon: '━',
    provider: 'BOEM',
    viewport: true,
    maxViewDeg: 8,
    guidance: 'Zoom in to load pipelines',
    shipwrecks: false,
  }),
  Object.freeze({
    id: 'byrdit-ocean-buoys',
    token: 'zr',
    route: 'buoys',
    name: 'Weather Buoys (NOAA)',
    color: '#4cc9f0',
    icon: '◎',
    provider: 'NOAA NDBC',
    viewport: false,
    maxViewDeg: null,
    guidance: null,
    shipwrecks: false,
  }),
]);

/** One coordinate at the route's 4-decimal precision. */
const degree = (value) => {
  const text = value.toFixed(4);
  return text === '-0.0000' ? '0.0000' : text;
};

/**
 * A view box at the route's precision (`w,s,e,n`), or null.
 * @param {{west:number,south:number,east:number,north:number}|null} box
 * @returns {{west:number,south:number,east:number,north:number}|null}
 */
export function roundBox(box) {
  if (!box) return null;
  const rounded = {
    west: Number(box.west.toFixed(4)),
    south: Number(box.south.toFixed(4)),
    east: Number(box.east.toFixed(4)),
    north: Number(box.north.toFixed(4)),
  };
  return Number.isFinite(rounded.west) &&
    Number.isFinite(rounded.south) &&
    Number.isFinite(rounded.east) &&
    Number.isFinite(rounded.north) &&
    rounded.east > rounded.west &&
    rounded.north > rounded.south
    ? rounded
    : null;
}

/**
 * Whether a view box is too wide for a viewport layer (either span).
 * @param {{west:number,south:number,east:number,north:number}|null} box
 * @param {number|null} maxViewDeg
 * @returns {boolean} True when the layer should ask for a zoom-in.
 */
export function tooWide(box, maxViewDeg) {
  if (!Number.isFinite(maxViewDeg)) return false;
  if (!box) return true;
  return box.east - box.west > maxViewDeg || box.north - box.south > maxViewDeg;
}

/**
 * Whether the camera settled somewhere worth a re-fetch: the guidance state
 * flipped, or an edge of the box moved by more than a quarter of its span (a
 * small nudge or a few pixels of jitter keeps the features already drawn).
 * @param {{west:number,south:number,east:number,north:number}|null} previous
 * @param {{west:number,south:number,east:number,north:number}|null} next
 * @param {number|null} maxViewDeg
 * @returns {boolean}
 */
export function viewChangedEnough(previous, next, maxViewDeg) {
  if (tooWide(previous, maxViewDeg) !== tooWide(next, maxViewDeg)) return true;
  if (tooWide(next, maxViewDeg)) return false;
  if (!previous || !next) return previous !== next;
  const lonSpan = Math.max(
    previous.east - previous.west,
    next.east - next.west,
  );
  const latSpan = Math.max(
    previous.north - previous.south,
    next.north - next.south,
  );
  const moved = Math.max(
    Math.abs(next.west - previous.west),
    Math.abs(next.east - previous.east),
  );
  const risen = Math.max(
    Math.abs(next.south - previous.south),
    Math.abs(next.north - previous.north),
  );
  return (
    moved > lonSpan * RELOAD_SPAN_FRACTION ||
    risen > latSpan * RELOAD_SPAN_FRACTION
  );
}

/**
 * The route URL for one viewport load.
 * @param {string} base
 * @param {string} route
 * @param {{west:number,south:number,east:number,north:number}|null} box
 * @returns {string}
 */
export function layerUrl(base, route, box) {
  const path = `${base}/layer/${route}`;
  if (!box) return path;
  const bbox = [box.west, box.south, box.east, box.north].map(degree).join(',');
  return `${path}?bbox=${bbox}`;
}

/**
 * The row's source text for one good load: the provider, the data's own date,
 * and what the view is showing.
 * @param {{provider: string}} spec
 * @param {{dataAsOf?: string|null, stale?: boolean, truncated?: boolean, total?: number}} body
 * @param {number} shown Features drawn after de-duplication.
 * @returns {string}
 */
export function sourceTextFor(spec, body, shown) {
  const date =
    typeof body?.dataAsOf === 'string' && body.dataAsOf.trim()
      ? body.dataAsOf.trim()
      : null;
  let text = date
    ? `${spec.provider} · data as of ${date}`
    : `${spec.provider} · data undated`;
  if (body?.stale === true) text += ' (last good copy)';
  const total = Number(body?.total);
  if (body?.truncated === true && Number.isFinite(total))
    text += ` · showing ${shown} of ${total}`;
  return text;
}

/** Parse a route body, or throw `source unavailable` (or still loading). */
async function readBody(response) {
  if (!response) throw new Error(SOURCE_UNAVAILABLE);
  let body;
  try {
    body = JSON.parse(await response.text());
  } catch {
    throw new Error(SOURCE_UNAVAILABLE);
  }
  if (response.ok !== true) {
    // The server is still on its first fill: say so and ask again later.
    if (response.status === 503 && body?.error === 'source_warming')
      throw new SourceWarmingError();
    throw new Error(SOURCE_UNAVAILABLE);
  }
  if (!body || !Array.isArray(body.features))
    throw new Error(SOURCE_UNAVAILABLE);
  return body;
}

/**
 * Fetch one route and parse it, with every empty-handed outcome reported the
 * same way. A network failure (offline, DNS, abort) is a `source unavailable`
 * like a 503: the row says so instead of staying silent.
 * @param {string} url
 * @param {AbortSignal|undefined} signal
 * @param {Function} fetchImpl
 * @returns {Promise<object>} The parsed body.
 */
async function fetchBody(url, signal, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, { signal, cache: 'no-store' });
  } catch {
    throw new Error(SOURCE_UNAVAILABLE);
  }
  return readBody(response);
}

/**
 * Create the five ocean layers.
 * @param {object} services Local GeoJSON services (overlay host, contexts, ...).
 * @param {{fetchImpl?: Function, base?: string, screenSpaceEventHandlerFactory?: Function,
 *   now?: () => number}} [options] `now` lets a test drive the hourly
 *   shipwrecks re-read.
 * @returns {object[]} The layers in panel order.
 */
export function createOceanLayers(
  services,
  {
    fetchImpl = (...a) => fetch(...a),
    base = OCEAN_BASE,
    screenSpaceEventHandlerFactory,
    now = () => Date.now(),
  } = {},
) {
  /** The upstream wreck records, shared by the wrecks layer's loads. */
  let shipwrecks = null;
  let shipwrecksReadAt = null;

  /** Read `/api/shipwrecks` at most once an hour; failures cost nothing. */
  async function shipwreckRecords(signal) {
    const at = now();
    if (
      shipwrecksReadAt !== null &&
      at - shipwrecksReadAt < SHIPWRECKS_REFRESH_MS
    )
      return shipwrecks;
    shipwrecksReadAt = at;
    try {
      const response = await fetchImpl(SHIPWRECKS_URL, {
        signal,
        cache: 'no-store',
      });
      if (!response || response.ok !== true) return shipwrecks;
      const body = JSON.parse(await response.text());
      if (Array.isArray(body?.records)) shipwrecks = body.records;
    } catch {
      // No dedupe rather than no wrecks: the layer still draws its own set.
    }
    return shipwrecks;
  }

  return OCEAN_LAYERS.map((spec) => {
    let viewStatus = 'ok';
    let lastBox = null;
    let droppedCount = 0;
    let lastUrl = null;
    let sourceText = spec.provider;
    let moveRemover = null;
    let reloadTimer = null;
    let refreshTimer = null;
    let lastViewer = null;
    let warming = false;
    let warmTimer = null;

    // A cold server answers `source_warming`: the row says it is loading and
    // asks once more after WARMING_RETRY_MS (cleared on disable/destroy).
    const readRoute = async (url, signal, viewer) => {
      try {
        const body = await fetchBody(url, signal, fetchImpl);
        warming = false;
        return body;
      } catch (error) {
        warming = error instanceof SourceWarmingError;
        if (warming && !warmTimer) {
          warmTimer = setTimeout(() => {
            warmTimer = null;
            layer.reload(viewer ?? lastViewer);
          }, WARMING_RETRY_MS);
        }
        throw error;
      }
    };

    const loadViewFeatures = async (signal, viewer) => {
      if (!spec.viewport) {
        lastUrl = layerUrl(base, spec.route);
        droppedCount = 0;
        const body = await readRoute(lastUrl, signal, viewer);
        const features = body.features;
        sourceText = sourceTextFor(spec, body, features.length);
        viewStatus = 'ok';
        return features;
      }

      const box = roundBox(viewBoxDegrees(viewer));
      if (tooWide(box, spec.maxViewDeg)) {
        viewStatus = 'zoom-in';
        lastBox = box;
        droppedCount = 0;
        lastUrl = null;
        return [];
      }
      viewStatus = 'ok';
      lastBox = box;
      lastUrl = layerUrl(base, spec.route, box);
      const body = await readRoute(lastUrl, signal, viewer);
      let features = body.features;
      droppedCount = 0;
      if (spec.shipwrecks) {
        const records = await shipwreckRecords(signal);
        const deduped = dedupeAgainstShipwrecks(features, records);
        features = deduped.features;
        droppedCount = deduped.dropped;
      }
      sourceText = sourceTextFor(spec, body, features.length);
      return features;
    };

    const layer = createLocalGeoJsonLayer(
      {
        id: spec.id,
        url: layerUrl(base, spec.route),
        name: spec.name,
        color: spec.color,
        icon: spec.icon,
        source: spec.provider,
        labels: true,
        labelMax: 700,
        labelGridPx: 138,
        loadViewFeatures,
        ...(screenSpaceEventHandlerFactory
          ? { screenSpaceEventHandlerFactory }
          : {}),
      },
      services,
    );

    const baseEnable = layer.enable;
    const baseDisable = layer.disable;
    const baseDestroy = layer.destroy;
    const baseStats = layer.getStats;

    const stopTracking = () => {
      clearTimeout(reloadTimer);
      reloadTimer = null;
      clearTimeout(warmTimer);
      warmTimer = null;
      warming = false;
      clearInterval(refreshTimer);
      refreshTimer = null;
      if (moveRemover) {
        moveRemover();
        moveRemover = null;
      }
    };

    layer.enable = async (viewer) => {
      lastViewer = viewer ?? lastViewer;
      await baseEnable(viewer);
      if (spec.viewport) {
        // The renderer's camera port, not the engine's scene: `on` returns
        // the remover `stopTracking` calls on disable/destroy.
        if (moveRemover) return;
        moveRemover =
          findCamera(viewer)?.on('moveEnd', () => {
            clearTimeout(reloadTimer);
            // Settle briefly so a fling does not fetch every intermediate view.
            reloadTimer = setTimeout(() => {
              reloadTimer = null;
              const next = roundBox(viewBoxDegrees(viewer));
              if (!viewChangedEnough(lastBox, next, spec.maxViewDeg)) return;
              layer.reload(viewer);
            }, SETTLE_MS);
          }) ?? null;
        return;
      }
      if (refreshTimer) return;
      refreshTimer = setInterval(() => {
        if (lastViewer) layer.reload(lastViewer);
      }, BUOY_REFRESH_MS);
    };

    layer.disable = (viewer) => {
      stopTracking();
      viewStatus = 'ok';
      lastBox = null;
      droppedCount = 0;
      return baseDisable(viewer);
    };
    layer.destroy = (viewer) => {
      stopTracking();
      return baseDestroy(viewer);
    };

    /**
     * The row's status line. A route with no usable copy reads
     * "… · source unavailable" (never a silent empty map), a too-wide view
     * asks for a zoom-in, and a good load dates the data it drew. The panel
     * re-reads stats on its own interval, so the date updates as loads land.
     */
    layer.getStats = () => {
      const stats = baseStats();
      if (stats.error) {
        return {
          ...stats,
          error: warming ? SOURCE_WARMING : SOURCE_UNAVAILABLE,
          source: sourceText,
          sourceVerbatim: true,
        };
      }
      const dated = { ...stats, source: sourceText, sourceVerbatim: true };
      if (spec.viewport && viewStatus === 'zoom-in') {
        return {
          ...dated,
          status: 'zoom-in',
          statusMessage: spec.guidance,
        };
      }
      return dated;
    };

    /** QA/tests: what the last view load asked for, and what it dropped. */
    layer.getViewportDiagnostics = () => ({
      status: viewStatus,
      bbox: lastBox,
      url: lastUrl,
      dropped: droppedCount,
    });
    return layer;
  });
}
