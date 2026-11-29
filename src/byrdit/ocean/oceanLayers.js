/**
 * Byrd-IT fork: ocean map layers — charts, depth, water temperature, water
 * colour and currents.
 *
 * Ten layers under the layer panel's "Ocean" group, all drawn by the shared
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
 * - Depth Contours (10 ft), Charted Depth Contours (NOAA), Sea Surface
 *   Temperature, Water Colour (Chlorophyll) and Ocean Currents are line
 *   layers of the same viewport kind: contours, isotherms, chlorophyll
 *   boundaries and current arrows for the view only.
 * - Sea Surface Temperature and Water Colour (Chlorophyll) also drape
 *   NASA GIBS imagery under their lines ("colours"), through the same imagery
 *   port the open map overlays use (src/data/osmOverlays.js): added once the
 *   lines have a date, replaced when that date moves, removed with the layer.
 *
 * A failed route (503 source_unavailable, 429, 5xx, a network error, or a body
 * with no feature array) is reported as `source unavailable`, never as an
 * empty map that looks like "nothing is there". A route still filling its
 * first copy (503 source_warming) reads as loading instead.
 *
 * Every good load dates the layer's row: "<provider> · data as of <date>",
 * with "(last good copy)" when the server served a stale copy,
 * "· showing <n> of <total>" when the view was capped, "· some sources
 * unavailable" when one upstream of a composite layer failed, and
 * "· colours <product> <date>" where imagery is draped.
 *
 * Wrecks are de-duplicated against the upstream Shipwrecks layer (see
 * ./dedupe.js) so the same charted wreck is not drawn twice.
 */
import { createLocalGeoJsonLayer } from '../../data/localGeojsonCore.js';
import { viewBoxDegrees } from '../usgsWater.js';
import { findCamera, findGlobe } from '../../render/rendererOf.js';
import { dedupeAgainstShipwrecks } from './dedupe.js';

// Marks English that stays in data for `npm run i18n` (src/i18n/marker.js is
// not the infrastructure package's to import): a local marker keeps the same
// meaning without loading a catalog.
const msg = (text) => text;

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
export const SOURCE_UNAVAILABLE = msg('source unavailable');
/** The row's line while the server is still filling a cold cache. */
export const SOURCE_WARMING = msg(
  'loading from the source, trying again shortly',
);
/** Appended to a composite layer's row when one of its upstreams failed. */
export const SOME_SOURCES_UNAVAILABLE = msg('some sources unavailable');
/** The word before an imagery underlay's product and date on the row. */
export const COLOURS = msg('colours');
/** How long a row waits before asking a still-loading source again. */
export const WARMING_RETRY_MS = 30 * 1000;
/** NASA GIBS WMTS, read as plain XYZ tiles at its GoogleMapsCompatible level. */
export const GIBS_BASE = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best';
/** The deepest GIBS level a draped underlay loads (the product's own ~2 km). */
export const GIBS_MAX_LEVEL = 7;
/** How opaque a draped colour underlay is (the base map shows through). */
export const IMAGERY_ALPHA = 0.6;
/** One day in milliseconds, for the UTC date a product is days behind on. */
const DAY_MS = 24 * 60 * 60 * 1000;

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
 * still loads — null for a whole-set layer. `imagery`, where present, is the
 * NASA GIBS product draped under the lines: `layer` is its WMTS layer name,
 * `product` the short name the row's "colours" note uses, `credit` the name
 * the globe credit uses, and `fromBody` says the date is the layer's own
 * `dataAsOf` rather than a day behind `now()`.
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
  Object.freeze({
    id: 'byrdit-ocean-depth',
    token: 'zq',
    route: 'depth',
    name: 'Depth Contours (10 ft)',
    color: '#7fdbff',
    icon: '≈',
    provider: 'NOAA NCEI ETOPO 2022',
    viewport: true,
    maxViewDeg: 2,
    guidance: 'Zoom in to load depth contours',
    shipwrecks: false,
  }),
  Object.freeze({
    id: 'byrdit-ocean-charted-depth',
    token: 'zp',
    route: 'charted-depth',
    name: 'Charted Depth Contours (NOAA)',
    color: '#b0c4de',
    icon: '≡',
    provider: 'NOAA charts',
    viewport: true,
    maxViewDeg: 4,
    guidance: 'Zoom in to load charted depth contours',
    shipwrecks: false,
  }),
  Object.freeze({
    id: 'byrdit-ocean-sst',
    token: 'zo',
    route: 'sst',
    name: 'Sea Surface Temperature',
    color: '#ff6b6b',
    icon: '°',
    provider: 'NASA JPL MUR SST',
    viewport: true,
    maxViewDeg: 20,
    guidance: 'Zoom in to load sea temperature lines',
    shipwrecks: false,
    imagery: Object.freeze({
      layer: 'GHRSST_L4_MUR_Sea_Surface_Temperature',
      product: 'MUR',
      credit: 'MUR SST',
      fromBody: true,
    }),
  }),
  Object.freeze({
    id: 'byrdit-ocean-chlorophyll',
    token: 'zn',
    route: 'chlorophyll',
    name: 'Water Colour (Chlorophyll)',
    color: '#7bd389',
    icon: '✿',
    provider: 'NASA MODIS Aqua',
    viewport: true,
    maxViewDeg: 20,
    guidance: 'Zoom in to load water colour lines',
    shipwrecks: false,
    imagery: Object.freeze({
      layer: 'VIIRS_NOAA20_Chlorophyll_a',
      product: 'VIIRS NOAA-20',
      credit: 'VIIRS NOAA-20 chlorophyll-a',
      fromBody: false,
    }),
  }),
  Object.freeze({
    id: 'byrdit-ocean-currents',
    token: 'zm',
    route: 'currents',
    name: 'Ocean Currents',
    color: '#f4f1de',
    icon: '⇢',
    provider: 'NOAA CoastWatch',
    viewport: true,
    maxViewDeg: 20,
    guidance: 'Zoom in to load surface currents',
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
 * The UTC date `days` before an instant, as `YYYY-MM-DD`.
 * @param {number} atMs
 * @param {number} [days]
 * @returns {string}
 */
export function utcDateDaysBefore(atMs, days = 1) {
  return new Date(atMs - days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The GIBS XYZ template for one product layer on one day.
 * @param {string} layer The GIBS WMTS layer name.
 * @param {string} date `YYYY-MM-DD`.
 * @returns {string}
 */
export function gibsUrl(layer, date) {
  return (
    `${GIBS_BASE}/${layer}/default/${date}/` +
    `GoogleMapsCompatible_Level${GIBS_MAX_LEVEL}/{z}/{y}/{x}.png`
  );
}

/**
 * The date of the imagery a spec drapes, or null when it has none yet.
 * A product that publishes days behind the clock (chlorophyll) is dated from
 * the injected `now`; a product that answers with its own date (MUR SST) takes
 * the last good body's `dataAsOf`, so no imagery is drawn before the lines
 * have one.
 * @param {{imagery?: {fromBody?: boolean}}} spec
 * @param {{dataAsOf?: string|null}|null} body
 * @param {number} atMs
 * @returns {string|null}
 */
export function imageryDateFor(spec, body, atMs) {
  const imagery = spec?.imagery;
  if (!imagery) return null;
  // NASA GIBS publishes the daily VIIRS product a day or more late: two days
  // behind the clock is always on the server, yesterday often is not yet.
  if (imagery.fromBody !== true) return utcDateDaysBefore(atMs, 2);
  const text = typeof body?.dataAsOf === 'string' ? body.dataAsOf.trim() : '';
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

/** Whether any upstream named in a body's `sources` map failed. */
function anySourceFailed(body) {
  const sources = body?.sources;
  if (!sources || typeof sources !== 'object') return false;
  return Object.values(sources).some((entry) => entry?.ok === false);
}

/**
 * The row's source text for one good load: the provider, the data's own date,
 * what the view is showing, and — where the layer drapes imagery — the product
 * and day under its lines.
 * @param {{provider: string, imagery?: object}} spec
 * @param {{dataAsOf?: string|null, stale?: boolean, truncated?: boolean,
 *   total?: number, sources?: object}} body
 * @param {number} shown Features drawn after de-duplication.
 * @param {string|null} [imageryDate] The day of the draped imagery, if any.
 * @returns {string}
 */
export function sourceTextFor(spec, body, shown, imageryDate = null) {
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
  if (anySourceFailed(body)) text += ` · ${SOME_SOURCES_UNAVAILABLE}`;
  if (spec.imagery && imageryDate)
    text += ` · ${COLOURS} ${spec.imagery.product} ${imageryDate}`;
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
 * Create the ten ocean layers.
 * @param {object} services Local GeoJSON services (overlay host, contexts, ...).
 * @param {{fetchImpl?: Function, base?: string, screenSpaceEventHandlerFactory?: Function,
 *   now?: () => number, globeOf?: (viewer: object) => object|null}} [options]
 *   `now` lets a test drive the hourly shipwrecks re-read and the UTC day a
 *   day-behind imagery product is dated by; `globeOf` is the viewer's globe
 *   port, so tests run without WebGL.
 * @returns {object[]} The layers in panel order.
 */
export function createOceanLayers(
  services,
  {
    fetchImpl = (...a) => fetch(...a),
    base = OCEAN_BASE,
    screenSpaceEventHandlerFactory,
    now = () => Date.now(),
    globeOf = findGlobe,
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
    /** The last good body: the date of a draped imagery layer comes from it. */
    let lastGoodBody = null;
    /** The day of the imagery layer this instance owns, and that layer. */
    let coloursDate = null;
    let imageryHandle = null;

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

    /** Drop the draped imagery layer, if this instance owns one. */
    const stopImagery = () => {
      imageryHandle?.remove?.();
      imageryHandle = null;
      coloursDate = null;
    };

    /**
     * Add, replace or drop the imagery layer the spec drapes so that it shows
     * the day the lines are drawn for. Nothing is added before a layer has a
     * date (MUR SST waits for its first good body), and a date that has not
     * moved keeps the layer already drawn.
     */
    const syncImagery = (viewer) => {
      if (!spec.imagery) return;
      const target = viewer ?? lastViewer;
      if (!target) return;
      const date = imageryDateFor(spec, lastGoodBody, now());
      if (date === coloursDate) return;
      stopImagery();
      if (!date) return;
      const handle =
        globeOf(target)?.imagery?.add({
          kind: 'xyz',
          url: gibsUrl(spec.imagery.layer, date),
          maxLevel: GIBS_MAX_LEVEL,
          credit: {
            text: `Imagery: NASA GIBS (${spec.imagery.credit}), ${date}`,
          },
        }) ?? null;
      if (!handle) return;
      // Part see-through, so the chart lines and the base map stay readable.
      handle.alpha = IMAGERY_ALPHA;
      imageryHandle = handle;
      coloursDate = date;
    };

    const loadViewFeatures = async (signal, viewer) => {
      if (!spec.viewport) {
        lastUrl = layerUrl(base, spec.route);
        droppedCount = 0;
        const body = await readRoute(lastUrl, signal, viewer);
        const features = body.features;
        lastGoodBody = body;
        sourceText = sourceTextFor(
          spec,
          body,
          features.length,
          imageryDateFor(spec, body, now()),
        );
        syncImagery(viewer);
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
      lastGoodBody = body;
      sourceText = sourceTextFor(
        spec,
        body,
        features.length,
        imageryDateFor(spec, body, now()),
      );
      syncImagery(viewer);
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
      // A product dated from the clock (chlorophyll) drapes even when its
      // lines have not arrived; a body-dated one stays off until they do.
      syncImagery(lastViewer);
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
      stopImagery();
      viewStatus = 'ok';
      lastBox = null;
      droppedCount = 0;
      return baseDisable(viewer);
    };
    layer.destroy = (viewer) => {
      stopTracking();
      stopImagery();
      return baseDestroy(viewer);
    };

    /**
     * The row's status line. A route with no usable copy reads
     * "… · source unavailable" (never a silent empty map), a route still
     * filling its first copy reads as loading — not as a fault — a too-wide
     * view asks for a zoom-in, and a good load dates the data it drew. The
     * panel re-reads stats on its own interval, so the date updates as loads
     * land.
     */
    layer.getStats = () => {
      const stats = baseStats();
      // Still warming: the panel's loading shape, so the row says "loading"
      // with the reason instead of reporting a failed feed.
      if (warming) {
        return {
          ...stats,
          error: null,
          loading: true,
          loadingLabel: SOURCE_WARMING,
          source: sourceText,
          sourceVerbatim: true,
        };
      }
      if (stats.error) {
        return {
          ...stats,
          error: SOURCE_UNAVAILABLE,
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
    /** QA/tests: the draped imagery layer's day and count for this layer. */
    layer.getImageryDiagnostics = () => ({
      date: coloursDate,
      ownedCount: imageryHandle ? 1 : 0,
    });
    return layer;
  });
}
