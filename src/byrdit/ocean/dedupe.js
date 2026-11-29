/**
 * Byrd-IT fork: drop NOAA charted wrecks the upstream Shipwrecks layer already
 * shows under the same name, so switching the ocean wrecks layer on does not
 * double every wreck the other layer draws.
 *
 * The two sets overlap but are not the same data: NOAA's ENC wrecks are
 * charted obstructions and hulks (often unnamed), the Shipwrecks layer is
 * EMODnet + Wikidata (named vessels). So the rules are conservative:
 *
 * - a NOAA feature whose name key matches a shipwreck record within 2 km is
 *   the same wreck, and is dropped;
 * - an UNNAMED charted wreck or obstruction within 0.3 km of a shipwreck
 *   record is the same thing charted twice, and is dropped.
 *
 * Everything else stays: a named wreck 3 km from a same-named record is a
 * different wreck, and an unnamed chart 500 m from a named one is a separate
 * obstruction until proven otherwise.
 *
 * Pure: no network, no clock, no Cesium.
 * @module byrdit/ocean/dedupe
 */
import { greatCircleKm } from '../../geoDistance.js';

/** Names the ocean layer gives an unnamed charted hazard (see CONTRACT). */
export const UNNAMED_HAZARD_NAMES = Object.freeze([
  'charted wreck',
  'charted obstruction',
]);

/** A same-name record must be this close (km) to be the same wreck. */
export const SAME_NAME_RADIUS_KM = 2;
/** An unnamed NOAA hazard this close (km) to any record is already drawn. */
export const UNNAMED_RADIUS_KM = 0.3;

/** Words that name a kind of ship rather than the ship, dropped from a key. */
const VESSEL_WORDS = new Set(['wreck', 'ss', 'uss', 'mv', 'the']);

/**
 * A ship name reduced to the part that identifies the vessel: lower case, no
 * accents, no vessel prefix or the word "wreck", and only alphanumerics.
 * "SS Edmund Fitzgerald" and "Edmund Fitzgerald" share a key.
 * @param {unknown} name
 * @returns {string} Empty string when nothing identifying is left.
 */
export function shipwreckNameKey(name) {
  const folded = String(name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const words = folded
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((word) => word && !VESSEL_WORDS.has(word));
  return words.join(' ');
}

/** Whether a feature's `name` is one of the layer's unnamed-hazard names. */
function isUnnamedHazard(name) {
  const text = String(name ?? '')
    .trim()
    .toLowerCase();
  return UNNAMED_HAZARD_NAMES.includes(text);
}

/** The lon/lat of a Point feature, or null for any other geometry. */
function pointOf(feature) {
  const geometry = feature?.geometry;
  if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates))
    return null;
  const [lon, lat] = geometry.coordinates;
  return Number.isFinite(lon) && Number.isFinite(lat) ? { lon, lat } : null;
}

/** A record's coordinate, from plain `lat`/`lon` fields. */
function recordPoint(record) {
  const lat = Number(record?.lat);
  const lon = Number(record?.lon);
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

/**
 * Degree-cell key. Cells are coarse on purpose: every candidate within the
 * 2 km rule falls in the 3×3 neighbourhood at US latitudes (0.05° is at least
 * 2.7 km of latitude, and 4.2 km of longitude at 40°N), and the exact
 * great-circle check filters the rest.
 */
const CELL_DEG = 0.05;
const cellKey = (lat, lon) =>
  `${Math.floor(lat / CELL_DEG)}:${Math.floor(lon / CELL_DEG)}`;

/** The 3×3 cells around a point, so a candidate near a cell edge is seen. */
function neighbourhood(lat, lon) {
  const i = Math.floor(lat / CELL_DEG);
  const j = Math.floor(lon / CELL_DEG);
  const keys = [];
  for (let di = -1; di <= 1; di++)
    for (let dj = -1; dj <= 1; dj++) keys.push(`${i + di}:${j + dj}`);
  return keys;
}

/**
 * Drop the NOAA features the upstream Shipwrecks layer already draws.
 *
 * A record with no usable coordinate, or a feature that is not a Point, is
 * left alone: the two layers place it differently, so nothing proves it is a
 * duplicate.
 * @param {object[]} features GeoJSON features from the ocean wrecks route.
 * @param {Array<{name?: string, lat?: number, lon?: number}>|null|undefined} records
 *   `/api/shipwrecks` records; null/absent means no dedupe (no failure path
 *   ever costs the map its wrecks).
 * @returns {{features: object[], dropped: number}} The kept features, and how
 *   many were dropped.
 */
export function dedupeAgainstShipwrecks(features, records) {
  const list = Array.isArray(features) ? features : [];
  const rows = Array.isArray(records) ? records : [];
  if (!rows.length) return { features: list, dropped: 0 };

  /** Cell -> records in it, for the 0.3 km unnamed rule. */
  const grid = new Map();
  /** Name key -> records with that name, each list ordered by cell. */
  const named = new Map();
  for (const record of rows) {
    const point = recordPoint(record);
    if (!point) continue;
    const entry = { ...point, key: shipwreckNameKey(record.name) };
    const cell = cellKey(point.lat, point.lon);
    if (!grid.has(cell)) grid.set(cell, []);
    grid.get(cell).push(entry);
    if (!entry.key) continue;
    const byCell = named.get(entry.key) || new Map();
    if (!byCell.has(cell)) byCell.set(cell, []);
    byCell.get(cell).push(entry);
    named.set(entry.key, byCell);
  }

  const kept = [];
  let dropped = 0;
  for (const feature of list) {
    const point = pointOf(feature);
    if (!point) {
      kept.push(feature);
      continue;
    }
    const { lat, lon } = point;
    const cells = neighbourhood(lat, lon);
    let duplicate = false;

    const name = feature?.properties?.name;
    const key = isUnnamedHazard(name) ? '' : shipwreckNameKey(name);
    if (key) {
      const byCell = named.get(key);
      for (const cell of cells) {
        const candidates = byCell?.get(cell) || [];
        if (
          candidates.some(
            (candidate) =>
              greatCircleKm({ lat, lon }, candidate) <= SAME_NAME_RADIUS_KM,
          )
        ) {
          duplicate = true;
          break;
        }
      }
    } else if (isUnnamedHazard(name)) {
      for (const cell of cells) {
        const candidates = grid.get(cell) || [];
        if (
          candidates.some(
            (candidate) =>
              greatCircleKm({ lat, lon }, candidate) <= UNNAMED_RADIUS_KM,
          )
        ) {
          duplicate = true;
          break;
        }
      }
    }

    if (duplicate) dropped++;
    else kept.push(feature);
  }
  return { features: kept, dropped };
}
