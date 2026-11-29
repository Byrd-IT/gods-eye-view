/**
 * Vessel directory doc normalisation for the boat finder pop-up.
 *
 * The `gev-history-vessel-directory` index is built by another card and its field
 * names are not yet fixed, so every read here is tolerant: `flag` or
 * `flag_country`, `width_m` or `width`, a geo_point as `{lat, lon}`,
 * `[lon, lat]`, `"lat,lon"` or WKT. Whatever shape arrives, the panel gets one
 * record with the same keys, and a missing type name falls back to the AIS ship
 * type code. Pure and browser-safe: no DOM, no network, no imports.
 */

/** Nine digits, nothing else: the only MMSI shape AIS can carry. */
export const MMSI = /^\d{9}$/;

const FEET_PER_METRE = 3.28084;

/** A finite number from a number or a non-empty numeric string, else null. */
function toFinite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

/** First non-empty string of the candidates, else null. */
function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value))
      return String(value);
  }
  return null;
}

/**
 * A 9-digit MMSI as a string, or null. Accepts `'369112000'` and
 * `369112000`; rejects short, long and non-numeric input.
 * @param {string|number} raw
 * @returns {string|null}
 */
export function cleanMmsi(raw) {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0) return null;
    const text = String(raw);
    return MMSI.test(text) ? text : null;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  return MMSI.test(text) ? text : null;
}

/**
 * AIS ship type code to a plain name.
 * @param {number|string} code
 * @returns {string|null}
 */
export function aisTypeName(code) {
  const value = toFinite(code);
  if (value === null) return null;
  const type = Math.trunc(value);
  switch (type) {
    case 30:
      return 'Fishing';
    case 31:
    case 32:
      return 'Towing';
    case 33:
      return 'Dredging';
    case 34:
      return 'Diving';
    case 35:
      return 'Military';
    case 36:
      return 'Sailing';
    case 37:
      return 'Pleasure craft';
    case 50:
      return 'Pilot';
    case 51:
      return 'Search and rescue';
    case 52:
      return 'Tug';
    case 53:
      return 'Port tender';
    case 55:
      return 'Law enforcement';
    default:
      break;
  }
  if (type >= 40 && type <= 49) return 'High-speed craft';
  if (type >= 60 && type <= 69) return 'Passenger';
  if (type >= 70 && type <= 79) return 'Cargo';
  if (type >= 80 && type <= 89) return 'Tanker';
  if (type >= 90 && type <= 99) return 'Other';
  return null;
}

const WKT_POINT =
  /POINT\s*\(\s*(-?[\d.]+(?:e[-+]?\d+)?)\s+(-?[\d.]+(?:e[-+]?\d+)?)\s*\)/i;

/**
 * A geo_point or a point-like value as `{ lat, lon }`, or null.
 * Accepts `{lat, lon}`, `[lon, lat]`, `"lat,lon"` and WKT `POINT (lon lat)`.
 * @param {unknown} value
 * @returns {{ lat: number, lon: number }|null}
 */
export function parseLatLon(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    if (value.length < 2) return null;
    const lon = toFinite(value[0]);
    const lat = toFinite(value[1]);
    return lat === null || lon === null ? null : { lat, lon };
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    const wkt = WKT_POINT.exec(text);
    if (wkt) {
      const lon = toFinite(wkt[1]);
      const lat = toFinite(wkt[2]);
      return lat === null || lon === null ? null : { lat, lon };
    }
    const parts = text.split(',');
    if (parts.length !== 2) return null;
    const lat = toFinite(parts[0]);
    const lon = toFinite(parts[1]);
    return lat === null || lon === null ? null : { lat, lon };
  }
  if (typeof value === 'object') {
    const lat = toFinite(value.lat);
    const lon = toFinite(value.lon);
    if (lat === null || lon === null) return null;
    return { lat, lon };
  }
  return null;
}

/** One `names[]` entry normalised, or null when it carries no name. */
function normalizeName(entry) {
  if (typeof entry === 'string') {
    const name = firstText(entry);
    return name ? { name, firstSeen: null, lastSeen: null } : null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const name = firstText(entry.name);
  if (!name) return null;
  return {
    name,
    firstSeen: firstText(entry.first_seen),
    lastSeen: firstText(entry.last_seen),
  };
}

/** A directory document's date-ish value as a string, or null. */
function toDateText(value) {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return null;
}

/**
 * Normalise one `gev-history-vessel-directory` hit (or its `_source`) to the record the
 * finder renders.
 * @param {Object} hit an Elasticsearch hit or a bare source document
 * @returns {{
 *   mmsi: string|null, name: string|null,
 *   names: Array<{ name: string, firstSeen: string|null, lastSeen: string|null }>,
 *   callSign: string|null, imo: string|null, typeCode: number|null,
 *   typeName: string|null, lengthM: number|null, lengthFt: number|null,
 *   widthM: number|null, flag: string|null, transceiverClass: string|null,
 *   firstSeen: string|null, lastSeen: string|null, daysSeen: number|null,
 *   lastPosition: { lat: number, lon: number }|null
 * }}
 */
export function normalizeDirectoryDoc(hit) {
  const doc =
    hit &&
    typeof hit === 'object' &&
    hit._source &&
    typeof hit._source === 'object'
      ? hit._source
      : hit;
  if (!doc || typeof doc !== 'object') return null;

  const names = [];
  if (Array.isArray(doc.names)) {
    for (const entry of doc.names) {
      const name = normalizeName(entry);
      if (name) names.push(name);
    }
  }
  // A boat's newest name is the one to show; `names[]` may arrive unordered.
  let newest = null;
  for (const entry of names) {
    if (
      !newest ||
      String(entry.lastSeen || '') > String(newest.lastSeen || '')
    ) {
      newest = entry;
    }
  }
  const name = firstText(doc.name, newest?.name, names[0]?.name);

  const typeCode = toFinite(doc.type_code);
  const lengthM = toFinite(doc.length_m);
  const lengthFt = toFinite(doc.length_ft);
  const lastPosition = parseLatLon(
    doc.last_position ?? doc.last_location ?? doc.position,
  );

  return {
    mmsi: cleanMmsi(doc.mmsi),
    name,
    names,
    callSign: firstText(doc.call_sign),
    imo: firstText(doc.imo),
    typeCode: typeCode === null ? null : Math.trunc(typeCode),
    typeName:
      firstText(doc.type_name) ??
      aisTypeName(typeCode === null ? null : Math.trunc(typeCode)),
    lengthM,
    lengthFt:
      lengthFt ??
      (lengthM === null
        ? null
        : Math.round(lengthM * FEET_PER_METRE * 10) / 10),
    widthM: toFinite(doc.width_m) ?? toFinite(doc.width),
    flag: firstText(doc.flag, doc.flag_country),
    transceiverClass: firstText(doc.transceiver_class),
    firstSeen: toDateText(doc.first_seen),
    lastSeen: toDateText(doc.last_seen),
    daysSeen: toFinite(doc.days_seen),
    lastPosition,
  };
}
