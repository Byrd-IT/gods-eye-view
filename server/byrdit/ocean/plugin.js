/**
 * Vite dev/preview plugin that serves the Byrd-IT ocean layers.
 *
 * Five point/line layers and a planner point feed, fetched from public
 * publishers on demand: nothing is downloaded until a request needs it, each
 * source refreshes on its own clock, one refresh runs at a time per source,
 * pages of the same host are a second apart, and a failed source backs off
 * (15 min doubling to a day) instead of retrying in a loop. The last good copy
 * lives in memory and on disk, so a restart or a publisher outage degrades to
 * older data — marked stale — rather than to an empty map.
 *
 * Routes (also in the card's CONTRACT):
 *   GET /api/byrdit/ocean/layer/<layer>?bbox=w,s,e,n
 *   GET /api/byrdit/ocean/points?bbox=w,s,e,n&kinds=...&limit=...
 */

import {
  coalesceProxyRequest,
  readResponseBytesCapped,
  readResponseJsonCapped,
  readResponseTextCapped,
} from '../../providers/common/http.js';
import {
  clientKey,
  makeRateLimiter,
} from '../../providers/common/rate-limit.js';
import {
  BOEM_PLATFORM_URLS,
  ENC_BANDS,
  LAYERS,
  LAYER_CAPS,
  LOUISIANA_REEF_URL,
  MISSISSIPPI_GPX_URLS,
  NDBC_OBSERVATIONS_URL,
  NDBC_STATIONS_URL,
  OCEAN_USER_AGENT,
  POINT_KINDS,
  SOURCES,
  TEXAS_MATERIAL_URL,
  TEXAS_SITE_URL,
  alabamaReefUrl,
  encIdField,
  encPageUrl,
  floridaReefUrl,
  pipelinePageUrl,
} from './sources.js';
import {
  bboxFilter,
  isoDateFromMs,
  latestIsoDate,
  ndbcStationMap,
  normalizeAlReefs,
  normalizeEnc,
  normalizeFlReefs,
  normalizeLaReefs,
  normalizeMsReefs,
  normalizeNdbcObservations,
  normalizePipelines,
  normalizePlatforms,
  normalizeTxReefs,
  parseNdbcStations,
  rankAndCap,
  unzipFirstEntry,
} from './normalize.js';
import { createOceanStore } from './store.js';

const MIB = 1024 * 1024;
/** Sequential pages of one publisher are at least this far apart. */
const PAGE_GAP_MS = 1000;
const ENC_PAGE_SIZE = 1000;
const PIPELINE_PAGE_SIZE = 2000;
const FLORIDA_PAGE_SIZE = 2000;
/** A request waits this long for a refresh, then serves what is usable. */
const DEFAULT_WAIT_MS = 25_000;
/** Upstream reads give up here; a hung publisher is not a hung request. */
const REQUEST_TIMEOUT_MS = 90_000;
const JSON_MAX_BYTES = 32 * MIB;
const TEXT_MAX_BYTES = 16 * MIB;
/** Pipelines are long lines: the whole set is a few megabytes. */
const PIPELINE_MAX_BYTES = 16 * MIB;

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 60;
const RATE_GLOBAL_MAX = 1200;
const DEFAULT_POINT_LIMIT = 2000;
const MAX_POINT_LIMIT = 10_000;

/** A refresh failure carrying the only detail that may leave this module. */
class OceanError extends Error {
  constructor(code) {
    super(code);
    this.name = 'OceanError';
    this.code = code;
  }
}

/** Map any thrown value to one of the short codes the log line allows. */
function failureCode(error) {
  if (error instanceof OceanError) return error.code;
  if (error?.code === 'RESPONSE_TOO_LARGE') return 'invalid_payload';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError')
    return 'timeout';
  if (error instanceof SyntaxError) return 'invalid_payload';
  if (error?.name === 'Error' && /^http_\d+$/.test(error.message))
    return error.message;
  return 'network';
}

/** Parse one `bbox` query value: west,south,east,north. */
function parseBbox(raw) {
  if (raw === null || raw === undefined) return { ok: true, bbox: null };
  const value = String(raw).trim();
  if (!value) return { ok: true, bbox: null };
  const parts = value.split(',');
  if (parts.length !== 4) return { ok: false };
  const numbers = parts.map((part) => Number(part.trim()));
  if (!numbers.every(Number.isFinite)) return { ok: false };
  const [west, south, east, north] = numbers;
  if (!(west < east) || !(south < north)) return { ok: false };
  if (south < -90 || north > 90) return { ok: false };
  if (west < -180 || east > 180) return { ok: false };
  return { ok: true, bbox: [west, south, east, north] };
}

/** Build the GeoJSON feature for a cached record. */
function toFeature(record) {
  return {
    type: 'Feature',
    id: `${record.properties.__gevSource}:${record.key}`,
    geometry: record.geometry,
    properties: record.properties,
  };
}

/**
 * Card fact order per feature kind. The GEV click card shows at most eight
 * facts in property insertion order, so the eight that matter come first and
 * `dataAsOf` is one of them; everything a kind does not publish is skipped.
 */
const CARD_FACTS = {
  wreck: [
    'name',
    'kind',
    'depth',
    'category',
    'waterLevel',
    'dataAsOf',
    'dataFrom',
    'note',
    'sourceDate',
  ],
  obstruction: [
    'name',
    'kind',
    'depth',
    'category',
    'waterLevel',
    'dataAsOf',
    'dataFrom',
    'note',
    'sourceDate',
  ],
  platform: [
    'name',
    'kind',
    'status',
    'structureType',
    'installed',
    'dataAsOf',
    'dataFrom',
    'block',
    'complexId',
  ],
  pipeline: [
    'name',
    'kind',
    'status',
    'product',
    'size',
    'dataAsOf',
    'dataFrom',
    'operator',
    'segment',
  ],
  reef: [
    'name',
    'kind',
    'depth',
    'material',
    'deployed',
    'established',
    'dataAsOf',
    'dataFrom',
  ],
  buoy: [
    'name',
    'kind',
    'wind',
    'waves',
    'dominantPeriod',
    'waterTemp',
    'observed',
    'dataFrom',
    'waveDirection',
    'averagePeriod',
    'airTemp',
    'pressureHpa',
    'dataAsOf',
  ],
};

/**
 * Rebuild one record's properties in card order: the kind's facts, then every
 * other plain key, then the `__gev*` values. Attribution that the record does
 * not carry is added here, so a published website survives.
 * @param {object} source - SOURCES entry of the cache the record came from.
 * @param {object} record - Cached record.
 * @param {string} id - Source id.
 * @param {string|null} dataAsOf - Data date of the whole source.
 * @returns {object}
 */
function cardProperties(source, record, id, dataAsOf) {
  const published = { ...record.properties };
  published.dataFrom = source.dataFrom;
  published.dataAsOf = dataAsOf;
  published.website = published.website ?? source.website;
  published.__gevSource = id;
  const properties = {};
  for (const key of CARD_FACTS[published.__gevKind] ?? []) {
    if (published[key] === undefined) continue;
    properties[key] = published[key];
    delete published[key];
  }
  const remaining = Object.entries(published);
  for (const [key, value] of remaining)
    if (!key.startsWith('__gev')) properties[key] = value;
  for (const [key, value] of remaining)
    if (key.startsWith('__gev')) properties[key] = value;
  return properties;
}

/**
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] - fetch (injectable for tests).
 * @param {Function} [options.now] - Clock in ms epoch.
 * @param {string} [options.cacheDir] - Overrides the default disk cache.
 * @param {Function} [options.sleep] - Paging delay (injectable for tests).
 * @param {number} [options.waitMs] - Refresh wait cap per request.
 * @returns {{name: string, configureServer: Function, configurePreviewServer: Function}}
 */
export function byrditOceanProxy({
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  cacheDir,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  waitMs = DEFAULT_WAIT_MS,
} = {}) {
  const store = createOceanStore({ cacheDir });
  const refreshes = new Map();
  const allow = makeRateLimiter({
    windowMs: RATE_WINDOW_MS,
    max: RATE_MAX,
    globalMax: RATE_GLOBAL_MAX,
  });

  /** One upstream read with the project's politeness headers and no redirects. */
  async function upstream(
    url,
    { maxBytes = JSON_MAX_BYTES, as = 'json' } = {},
  ) {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetchImpl(url, {
      signal,
      redirect: 'error',
      headers: {
        'User-Agent': OCEAN_USER_AGENT,
        Accept:
          as === 'json'
            ? 'application/geo+json, application/json;q=0.9, */*;q=0.8'
            : '*/*',
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new OceanError(`http_${response.status}`);
    }
    if (as === 'json')
      return readResponseJsonCapped(response, maxBytes, signal);
    if (as === 'text')
      return readResponseTextCapped(response, maxBytes, signal);
    return readResponseBytesCapped(response, maxBytes, signal);
  }

  // ------------------------------------------------------------------ loaders

  /**
   * Every ENC band, wrecks and obstructions, paged. Eight independent layer
   * queries are concatenated and then de-duplicated across bands.
   */
  async function loadEnc() {
    const pages = [];
    let queries = 0;
    for (const band of ENC_BANDS) {
      for (const kind of ['wrecks', 'obstructions']) {
        const featureKind = kind === 'wrecks' ? 'wreck' : 'obstruction';
        let offset = 0;
        for (;;) {
          // Every query is a separate ask of the same host: bands included.
          if (queries > 0) await sleep(PAGE_GAP_MS);
          queries += 1;
          const payload = await upstream(encPageUrl(band, kind, offset));
          if (!Array.isArray(payload?.features))
            throw new OceanError('invalid_payload');
          pages.push({
            band: band.band,
            kind: featureKind,
            idField: encIdField(band, kind),
            payload,
          });
          if (payload.features.length < ENC_PAGE_SIZE) break;
          if (payload.exceededTransferLimit === false) break;
          offset += ENC_PAGE_SIZE;
        }
      }
    }
    return normalizeEnc(pages);
  }

  /** The two BOEM platform archives, joined, dated by their entry timestamps. */
  async function loadPlatforms() {
    const locations = await upstream(BOEM_PLATFORM_URLS.locations, {
      as: 'bytes',
      maxBytes: TEXT_MAX_BYTES,
    });
    await sleep(PAGE_GAP_MS);
    const structures = await upstream(BOEM_PLATFORM_URLS.structures, {
      as: 'bytes',
      maxBytes: TEXT_MAX_BYTES,
    });
    const locationsZip = unzipFirstEntry(locations);
    const structuresZip = unzipFirstEntry(structures);
    const parsed = normalizePlatforms(
      locationsZip.data.toString('latin1'),
      structuresZip.data.toString('latin1'),
    );
    const stamps = [locationsZip.modifiedAt, structuresZip.modifiedAt].filter(
      (value) => Number.isFinite(value),
    );
    return {
      records: parsed.records,
      dataAsOf: stamps.length ? isoDateFromMs(Math.max(...stamps)) : null,
    };
  }

  /** OCS pipeline segments, paged. */
  async function loadPipelines() {
    const records = [];
    let offset = 0;
    for (;;) {
      if (offset > 0) await sleep(PAGE_GAP_MS);
      const payload = await upstream(pipelinePageUrl(offset), {
        maxBytes: PIPELINE_MAX_BYTES,
      });
      if (!Array.isArray(payload?.features))
        throw new OceanError('invalid_payload');
      records.push(...normalizePipelines(payload).records);
      if (payload.features.length < PIPELINE_PAGE_SIZE) break;
      if (payload.exceededTransferLimit === false) break;
      offset += PIPELINE_PAGE_SIZE;
    }
    return { records };
  }

  /** Alabama publishes no paging: two halves of the FID range. */
  async function loadAlabama() {
    const pages = [];
    for (const where of ['FID<1000', 'FID>=1000']) {
      if (pages.length) await sleep(PAGE_GAP_MS);
      const payload = await upstream(alabamaReefUrl(where));
      if (!Array.isArray(payload?.features))
        throw new OceanError('invalid_payload');
      pages.push(payload);
    }
    return normalizeAlReefs(pages);
  }

  /** Florida FWC reefs, paged. */
  async function loadFlorida() {
    const pages = [];
    let offset = 0;
    for (;;) {
      if (offset > 0) await sleep(PAGE_GAP_MS);
      const payload = await upstream(floridaReefUrl(offset));
      if (!Array.isArray(payload?.features))
        throw new OceanError('invalid_payload');
      pages.push(payload);
      if (payload.features.length < FLORIDA_PAGE_SIZE) break;
      if (payload.exceededTransferLimit === false) break;
      offset += FLORIDA_PAGE_SIZE;
    }
    const records = [];
    let dataAsOf = null;
    for (const payload of pages) {
      const parsed = normalizeFlReefs(payload);
      records.push(...parsed.records);
      dataAsOf = latestIsoDate(dataAsOf, parsed.dataAsOf);
    }
    return { records, dataAsOf };
  }

  /** Mississippi reef waypoints, one GPX per zone. */
  async function loadMississippi() {
    const files = [];
    for (const file of MISSISSIPPI_GPX_URLS) {
      if (files.length) await sleep(PAGE_GAP_MS);
      const text = await upstream(file.url, {
        as: 'text',
        maxBytes: TEXT_MAX_BYTES,
      });
      files.push({ zone: file.zone, text });
    }
    return normalizeMsReefs(files);
  }

  /** Louisiana permitted reef areas (polygons, served as centres). */
  async function loadLouisiana() {
    const payload = await upstream(LOUISIANA_REEF_URL);
    if (!Array.isArray(payload?.features))
      throw new OceanError('invalid_payload');
    return normalizeLaReefs(payload);
  }

  /** Texas reef sites joined to their material rows. */
  async function loadTexas() {
    const sites = await upstream(TEXAS_SITE_URL);
    await sleep(PAGE_GAP_MS);
    const materials = await upstream(TEXAS_MATERIAL_URL, {
      maxBytes: TEXT_MAX_BYTES,
    });
    if (!Array.isArray(sites?.features) || !Array.isArray(materials?.features))
      throw new OceanError('invalid_payload');
    return normalizeTxReefs(sites, materials);
  }

  /** NDBC station names, cached on their own daily refresh. */
  async function loadNdbcStations() {
    const xml = await upstream(NDBC_STATIONS_URL, {
      as: 'text',
      maxBytes: TEXT_MAX_BYTES,
    });
    const parsed = parseNdbcStations(xml);
    if (!parsed.records.length) throw new OceanError('invalid_payload');
    return parsed;
  }

  /** NDBC latest observations, named from the station list. */
  async function loadBuoys(at) {
    const stationsEntry = await ensureSource('noaa-ndbc-stations', at);
    const stations = ndbcStationMap(stationsEntry?.records ?? []);
    const observations = await upstream(NDBC_OBSERVATIONS_URL, {
      as: 'text',
      maxBytes: TEXT_MAX_BYTES,
    });
    return normalizeNdbcObservations(observations, stations, at);
  }

  const loaders = {
    'noaa-enc': loadEnc,
    'boem-platforms': loadPlatforms,
    'boem-pipelines': loadPipelines,
    'al-adcnr': loadAlabama,
    'fl-fwc': loadFlorida,
    'ms-dmr': loadMississippi,
    'la-ldwf': loadLouisiana,
    'tx-tpwd': loadTexas,
    'noaa-ndbc': loadBuoys,
    'noaa-ndbc-stations': loadNdbcStations,
  };

  // ------------------------------------------------------------- cache policy

  async function runRefresh(id, at) {
    try {
      const result = await loaders[id](at);
      const records = result?.records ?? [];
      if (!records.length) throw new OceanError('invalid_payload');
      const dataAsOf = result.dataAsOf ?? isoDateFromMs(at);
      const stamped = stamp(records, id, dataAsOf);
      const committed = await store.commit(id, {
        records: stamped,
        dataAsOf,
        at,
        maxStaleMs: SOURCES[id].maxStaleMs,
      });
      // A refused (shrunk) answer is a failed refresh; the old copy stays.
      if (!committed.accepted) throw new OceanError('shrunk');
      return id;
    } catch (error) {
      const code = failureCode(error);
      await store.fail(id, { at }).catch(() => {});
      // One line per failed refresh: no URL, no body, no exception text.
      console.warn(`[byrdit-ocean] ${id} refresh failed (${code})`);
      return null;
    }
  }

  /**
   * Stamp publisher attribution and the data date into every record, in the
   * order the GEV click card shows them: the card renders at most eight facts
   * in property insertion order, so the kind's own list comes first and the
   * data date has to be inside it. Anything else plain follows, then the
   * `__gev*` values, which the card never counts as facts.
   */
  function stamp(records, id, dataAsOf) {
    const source = SOURCES[id];
    return records.map((record) => ({
      key: record.key,
      geometry: record.geometry,
      rank: record.rank ?? 0,
      properties: cardProperties(source, record, id, dataAsOf),
    }));
  }

  /** Single-flight: concurrent requests share one refresh per source. */
  function refreshSource(id, at) {
    return coalesceProxyRequest(refreshes, id, () => runRefresh(id, at))
      .promise;
  }

  const maxStaleMsOf = (id) => SOURCES[id].maxStaleMs;
  const refreshMsOf = (id) => SOURCES[id].refreshMs;

  function usableEntry(entry, id, at) {
    if (!entry || !entry.records.length) return null;
    if (!Number.isFinite(entry.fetchedAt)) return null;
    return at - entry.fetchedAt <= maxStaleMsOf(id) ? entry : null;
  }

  function freshEntry(entry, id, at) {
    return (
      entry !== null &&
      Number.isFinite(entry.fetchedAt) &&
      at - entry.fetchedAt < refreshMsOf(id)
    );
  }

  function dueEntry(entry, id, at) {
    if (freshEntry(entry, id, at)) return false;
    return at >= (entry?.retryAt ?? 0);
  }

  /** Resolve after the cap even when a refresh is still running. */
  function waitCap() {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    });
  }

  /** Refresh the sources of a layer that are due, waiting up to the cap. */
  async function ensureFresh(ids, at) {
    const due = [];
    for (const id of ids) {
      const entry = await store.read(id);
      if (dueEntry(entry, id, at)) due.push(id);
    }
    if (!due.length) return;
    const work = Promise.allSettled(due.map((id) => refreshSource(id, at)));
    await Promise.race([work, waitCap()]);
  }

  /** A usable entry for a support source, refreshing it if it is due. */
  async function ensureSource(id, at) {
    let entry = usableEntry(await store.read(id), id, at);
    if (!entry && dueEntry(await store.read(id), id, at)) {
      await refreshSource(id, at);
      entry = usableEntry(await store.read(id), id, at);
    }
    return entry;
  }

  // ----------------------------------------------------------------- serving

  /**
   * Collect a layer's usable sources, filter to the box, rank and cap.
   * @returns {Promise<{status: number, body: object}>}
   */
  async function serveLayer(layer, bbox, at) {
    await ensureFresh(LAYERS[layer], at);
    const sources = {};
    const collected = [];
    let fetchedAt = null;
    let dataAsOf = null;
    let stale = false;
    for (const id of LAYERS[layer]) {
      const entry = usableEntry(await store.read(id), id, at);
      if (!entry) {
        sources[id] = {
          ok: false,
          count: 0,
          fetchedAt: null,
          dataAsOf: null,
          error: 'source_unavailable',
        };
        continue;
      }
      if (!freshEntry(entry, id, at)) stale = true;
      fetchedAt = Math.min(fetchedAt ?? Infinity, entry.fetchedAt);
      dataAsOf = latestIsoDate(dataAsOf, entry.dataAsOf);
      const picked = bbox ? bboxFilter(entry.records, bbox) : entry.records;
      collected.push(...picked);
      sources[id] = {
        ok: true,
        count: picked.length,
        fetchedAt: entry.fetchedAt,
        dataAsOf: entry.dataAsOf,
        error: null,
      };
    }
    if (!Object.values(sources).some((source) => source.ok))
      return {
        status: 503,
        body: { error: 'source_unavailable', layer, sources },
      };
    const capped = rankAndCap(collected, LAYER_CAPS[layer] ?? 5000);
    return {
      status: 200,
      body: {
        layer,
        fetchedAt: Number.isFinite(fetchedAt) ? fetchedAt : null,
        dataAsOf,
        stale,
        sources,
        total: capped.total,
        truncated: capped.truncated,
        type: 'FeatureCollection',
        features: capped.records.map(toFeature),
      },
    };
  }

  /** Planner points from the wreck, reef and platform layers. */
  async function servePoints({ bbox, kinds, limit }, at) {
    const wanted = new Set(kinds);
    const neededLayers = [...new Set(kinds.map((kind) => POINT_KINDS[kind]))];
    await Promise.all(
      neededLayers.map((layer) => ensureFresh(LAYERS[layer], at)),
    );
    const points = [];
    const unavailable = new Set();
    for (const layer of neededLayers) {
      let anyUsable = false;
      for (const id of LAYERS[layer]) {
        const entry = usableEntry(await store.read(id), id, at);
        if (!entry) continue;
        anyUsable = true;
        for (const record of bboxFilter(entry.records, bbox)) {
          const kind = record.properties.__gevKind;
          if (!wanted.has(kind)) continue;
          const [lon, lat] = record.geometry.coordinates;
          points.push({
            id: `${record.properties.__gevSource}:${record.key}`,
            name: record.properties.name,
            kind,
            lat,
            lon,
            depthM: record.properties.__gevDepthM ?? null,
            source: record.properties.__gevSource,
            dataAsOf: record.properties.dataAsOf ?? null,
          });
        }
      }
      if (!anyUsable)
        for (const kind of kinds)
          if (POINT_KINDS[kind] === layer) unavailable.add(kind);
    }
    points.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const total = points.length;
    return {
      points: points.slice(0, limit),
      total,
      truncated: total > limit,
      unavailable: kinds.filter((kind) => unavailable.has(kind)),
    };
  }

  function parseKinds(raw) {
    if (raw === null || raw === undefined) return Object.keys(POINT_KINDS);
    const parts = String(raw)
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);
    const kinds = [...new Set(parts.filter((part) => part in POINT_KINDS))];
    return kinds.length ? kinds : Object.keys(POINT_KINDS);
  }

  function parseLimit(raw) {
    if (raw === null || raw === undefined || String(raw).trim() === '')
      return DEFAULT_POINT_LIMIT;
    const value = Number(String(raw).trim());
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    if (value < 1 || value > MAX_POINT_LIMIT) return null;
    return value;
  }

  // ------------------------------------------------------------------ routing

  async function handler(req, res) {
    const json = (status, value, headers = {}) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...headers,
      });
      res.end(JSON.stringify(value));
    };
    if (req.method !== 'GET')
      return json(405, { error: 'method_not_allowed' }, { Allow: 'GET' });
    if (!allow(clientKey(req)))
      return json(429, { error: 'rate_limited' }, { 'Retry-After': '60' });

    let url;
    try {
      url = new URL(req.url || '/', 'http://ocean.local');
    } catch {
      return json(404, { error: 'unknown_route' });
    }
    const at = now();
    try {
      if (url.pathname === '/points' || url.pathname === '/points/') {
        const parsedBbox = parseBbox(url.searchParams.get('bbox'));
        if (!parsedBbox.ok || !parsedBbox.bbox)
          return json(400, { error: 'bad_bbox' });
        const limit = parseLimit(url.searchParams.get('limit'));
        if (limit === null) return json(400, { error: 'bad_limit' });
        const body = await servePoints(
          {
            bbox: parsedBbox.bbox,
            kinds: parseKinds(url.searchParams.get('kinds')),
            limit,
          },
          at,
        );
        return json(200, body);
      }
      const match = /^\/layer\/([^/]+)\/?$/.exec(url.pathname);
      if (match) {
        let layer;
        try {
          layer = decodeURIComponent(match[1]);
        } catch {
          return json(404, { error: 'unknown_layer' });
        }
        if (!Object.hasOwn(LAYERS, layer))
          return json(404, { error: 'unknown_layer' });
        const parsedBbox = parseBbox(url.searchParams.get('bbox'));
        if (!parsedBbox.ok) return json(400, { error: 'bad_bbox' });
        const { status, body } = await serveLayer(layer, parsedBbox.bbox, at);
        const stale = status === 200 && body.stale === true;
        return json(status, body, stale ? { 'X-Data-Stale': 'true' } : {});
      }
      return json(404, { error: 'unknown_route' });
    } catch {
      return json(500, { error: 'proxy_failed' });
    }
  }

  return {
    name: 'byrdit-ocean',
    configureServer({ middlewares }) {
      middlewares.use('/api/byrdit/ocean', handler);
    },
    configurePreviewServer({ middlewares }) {
      middlewares.use('/api/byrdit/ocean', handler);
    },
  };
}
