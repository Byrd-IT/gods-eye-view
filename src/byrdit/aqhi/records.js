/**
 * ECCC AQHI records, fork-owned (Byrd-IT). Upstream retired AQHI from
 * `src/layers/airQuality/model.js` when it moved the layer to OpenAQ/US AQI,
 * but Byrd-IT still records ECCC AQHI in Elasticsearch (`gev-history-aqhi`)
 * and still serves it: the time-travel AQHI slider, the ES-live bridge and
 * the `/api/es-live/aqhi*` routes all read the shapes below.
 *
 * Pure — no Cesium, no network, no i18n (labels stay English data; the UI
 * translates them). Air-quality indices are not interchangeable numbers:
 * Canada's AQHI runs 1 to 10+ on health risk, the US AQI runs 0 to 500 on
 * concentration breakpoints. A reading is carried as
 * `{ provider, scale, value, band }` so nothing pretends the two share a
 * numeric meaning.
 */

/** Band identifiers shared across providers, in ascending severity. */
export const AQHI_BANDS = Object.freeze([
  Object.freeze({
    id: 'low',
    label: 'Low',
    risk: 'Low health risk',
    color: '#4cc9f0',
  }),
  Object.freeze({
    id: 'moderate',
    label: 'Moderate',
    risk: 'Moderate health risk',
    color: '#ffd43b',
  }),
  Object.freeze({
    id: 'high',
    label: 'High',
    risk: 'High health risk',
    color: '#ff6b35',
  }),
  Object.freeze({
    id: 'very-high',
    label: 'Very High',
    risk: 'Very High health risk',
    color: '#c1121f',
  }),
]);

const BAND_BY_ID = new Map(AQHI_BANDS.map((band) => [band.id, band]));

/** Colour used when a station reports no usable reading. */
export const AIR_QUALITY_UNKNOWN_COLOR = '#6b7785';

/** A reading this old is stale enough that displaying it would misinform. */
export const OBSERVATION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** The ECCC provider descriptor these records belong to. */
export const ECCC_PROVIDER = Object.freeze({
  id: 'eccc',
  scale: 'AQHI',
  label: 'Air quality',
  network: 'Environment and Climate Change Canada',
  coverage: 'Canada only · ECCC AQHI network',
  /** ECCC's published band thresholds, evaluated in order. */
  bands: Object.freeze([
    Object.freeze({ id: 'low', max: 3 }),
    Object.freeze({ id: 'moderate', max: 6 }),
    Object.freeze({ id: 'high', max: 10 }),
    Object.freeze({ id: 'very-high', max: Infinity }),
  ]),
});

/** Band descriptor for an id, or null. */
export function aqhiBandById(bandId) {
  return BAND_BY_ID.get(String(bandId ?? '')) || null;
}

/** Accent colour for a band id, falling back to neutral grey. */
export function aqhiColor(bandId) {
  return aqhiBandById(bandId)?.color || AIR_QUALITY_UNKNOWN_COLOR;
}

/**
 * The published AQHI value for a raw ECCC reading: an integer from 1 up.
 *
 * ECCC reports whole numbers with a floor of 1 — there is no "AQHI 0".
 * The empty forms are guarded BEFORE coercing: Number(null) and Number('')
 * are both 0, which would floor to a confident "AQHI 1" for a station that
 * reported nothing at all.
 *
 * @param {number|string|null|undefined} raw - Raw `aqhi` value from the API.
 * @returns {number|null} Published integer AQHI, or null when unusable.
 */
export function aqhiDisplayValue(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.max(1, Math.round(value));
}

/** The band id for a value on the AQHI scale (already in published form). */
export function bandForAqhi(value) {
  if (!Number.isFinite(value)) return null;
  return ECCC_PROVIDER.bands.find((band) => value <= band.max)?.id ?? null;
}

/** AQHI collapses everything above ten into the open-ended "10+". */
export function aqhiLabel(value) {
  if (!Number.isFinite(value)) return '--';
  return value > 10 ? '10+' : String(value);
}

/** Plain-language risk phrase for a band id. */
export function bandRiskText(bandId) {
  return aqhiBandById(bandId)?.risk ?? null;
}

/**
 * Validate a station FeatureCollection into an id-keyed catalog.
 *
 * Atomic: a structurally broken response returns null so the caller keeps its
 * last good catalog. A station missing coordinates is skipped, since one
 * unusable station is not evidence the catalog is broken.
 *
 * @param {object} geojson - GeoJSON FeatureCollection from `aqhi-stations`.
 * @returns {Map<string, object>|null} Stations by location_id, or null.
 */
export function normalizeAqhiStations(geojson) {
  if (!Array.isArray(geojson?.features)) return null;
  const stations = new Map();
  for (const feature of geojson.features) {
    const properties = feature?.properties;
    if (
      !properties ||
      typeof properties !== 'object' ||
      Array.isArray(properties)
    )
      return null;
    const coordinates = feature?.geometry?.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length < 2) continue;
    const [lon, lat] = coordinates.map(Number);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    const id = String(properties.location_id ?? feature.id ?? '').trim();
    if (!id) continue;
    stations.set(id, {
      id,
      name: String(properties.location_name_en || id).trim(),
      // ECCC's administrative zone: atl, que, ont, pnr, pyr.
      zone: String(properties['eccc_administrative-zone'] || '').trim(),
      lat,
      lon,
    });
  }
  return stations;
}

/**
 * Join latest ECCC observations onto known stations into provider-shaped rows.
 *
 * The catalog is the only thing that supplies a reading its coordinates, so an
 * observation without a matching station cannot be placed and is dropped.
 * Readings older than OBSERVATION_MAX_AGE_MS are dropped too — a six-hour-old
 * air-quality number presented as current is worse than no number.
 *
 * @param {object} geojson - FeatureCollection from `aqhi-observations-realtime`.
 * @param {Map<string, object>} stations - Known stations by location_id.
 * @param {number} [now=Date.now()] - Clock seam for tests.
 * @returns {Array<object>|null} Normalized readings, or null when malformed.
 */
export function normalizeAqhiObservations(geojson, stations, now = Date.now()) {
  if (!Array.isArray(geojson?.features)) return null;
  if (!(stations instanceof Map)) return null;
  const provider = ECCC_PROVIDER;
  const newest = new Map();
  for (const feature of geojson.features) {
    const properties = feature?.properties;
    if (
      !properties ||
      typeof properties !== 'object' ||
      Array.isArray(properties)
    )
      return null;
    const stationId = String(properties.location_id ?? '').trim();
    const station = stations.get(stationId);
    if (!station) continue;

    const value = aqhiDisplayValue(properties.aqhi);
    if (value === null) continue;
    const observedMs = Date.parse(properties.observation_datetime);
    if (!Number.isFinite(observedMs)) continue;
    if (now - observedMs > OBSERVATION_MAX_AGE_MS) continue;

    const previous = newest.get(stationId);
    if (previous && previous.observedMs >= observedMs) continue;
    const band = bandForAqhi(value);
    newest.set(stationId, {
      id: `${provider.id}:${stationId}`,
      provider: provider.id,
      scale: provider.scale,
      value,
      band,
      stationId,
      name: station.name,
      zone: station.zone,
      lat: station.lat,
      lon: station.lon,
      observedMs,
      color: aqhiColor(band),
      label: aqhiLabel(value),
      risk: bandRiskText(band),
      note: String(properties.special_notes_en || '').trim() || null,
    });
  }
  return [...newest.values()].sort(
    (a, b) => b.value - a.value || a.stationId.localeCompare(b.stationId),
  );
}
