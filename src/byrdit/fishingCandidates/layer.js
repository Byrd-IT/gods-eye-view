/**
 * @module byrdit/fishingCandidates/layer
 * @description Fishing candidates: a private set of marks (owner order
 * 2026-11-29) standing where the same boats keep turning up away from any
 * charted feature. Every mark is a pin on the point and an ambient card
 * naming the boats. This module is the pure half: `candidateLabel`,
 * `candidateDetails` and `candidateDrawItems` read plain point records and
 * answer draw items and card payloads, with no Cesium, no DOM and no
 * network, so everything the layer shows is unit-testable; `mount.js`
 * converts the positions and pushes the items.
 */
import { plainPin } from '../../data/geojsonPins.js';

/** The overlay host source these cards live in; unique to this feature. */
export const SOURCE_NAME = 'fishing-candidates';
/** The one draw set of pins this feature owns. */
export const ICON_SET = 'fishing-candidates:icons';
/**
 * Neon chartreuse, picked to be unlike anything the map already draws with:
 * checked the ocean layer's palette (#ff8c42, #3ddc97, #ffd166, #c77dff,
 * #4cc9f0, #7fdbff, #b0c4de, #ff6b6b, #7bd389, #f4f1de in
 * byrdit/ocean/oceanLayers.js), data/infrastructure.js (#00ffff, #0088ff),
 * and the splat build areas' amber and cyan. The magenta first suggested
 * ([1, 0.1, 0.75, 1]) is NOT free: the local ADS-B layer draws its aircraft
 * in #ff4fd8 (layers/localAdsb/policy.js), so pink marks would read as
 * aircraft. Linear rgb 0..1, as the draw port takes colours.
 */
export const MARKER_RGBA = Object.freeze([0.72, 1, 0.13, 1]);
/** The same colour as a card accent (CSS), for the overlay host. */
export const MARKER_ACCENT = '#b8ff21';
/** Drawn size of a pin, CSS pixels. */
export const MARKER_SIZE_PX = 28;

/** The card's label clamp: 34 characters, as data/localGeojsonCore.js has it. */
const LABEL_MAX = 34;
const LABEL_KEEP = 31;
/** The card's fact-line clamp: 48 characters, as data/localGeojsonCore.js has it. */
const DETAIL_MAX = 48;
const DETAIL_KEEP = 45;
/** A feature name is cut shorter than a line so the facts after it survive. */
const FEATURE_MAX = 14;
/** The confidence wording when the server sends none. */
export const DEFAULT_CONFIDENCE_NOTE = 'AIS candidate only';
/** No boat named: the honest stand-in. */
export const UNKNOWN_BOAT = 'Unknown boat';

const clamp = (text, max, keep) =>
  text.length > max ? `${text.slice(0, keep)}...` : text;

const clean = (value) => String(value ?? '').trim();

const pinImage = plainPin(MARKER_RGBA, MARKER_SIZE_PX);

/** The boats of a point that carry a usable name, in server order. */
function namedBoats(point) {
  const boats = Array.isArray(point?.boats) ? point.boats : [];
  return boats.filter((boat) => boat && clean(boat.name));
}

/**
 * Most card lines a point may bring itself (`details` in the data file, card
 * t_b1458923): enough for a dated, sourced mark, few enough that 22 ambient
 * cards on one coast do not turn into a wall of text.
 */
export const MAX_OWN_DETAILS = 6;

/**
 * The point's own card lines, when the data file gives them: the strings of
 * `details` (numbers are written out; anything else, and blank lines, are
 * skipped), at most MAX_OWN_DETAILS, each clamped to 48 characters. Empty
 * when the point brings none, so the boats/distance lines apply.
 * @param {object} point
 * @returns {string[]}
 */
function ownDetails(point) {
  if (!Array.isArray(point?.details)) return [];
  const lines = [];
  for (const raw of point.details) {
    if (lines.length >= MAX_OWN_DETAILS) break;
    if (typeof raw !== 'string' && !Number.isFinite(raw)) continue;
    const line = clean(raw);
    if (line) lines.push(clamp(line, DETAIL_MAX, DETAIL_KEEP));
  }
  return lines;
}

/**
 * The marker's label: the point's own `label` when the data file gives one
 * (card t_b1458923, e.g. "Possible reef deployment stop"), else the boat
 * names, comma-separated ('Unknown boat' when the server named none).
 * Clamped to 34 characters either way.
 * @param {object} point A fishing candidate point.
 * @returns {string}
 */
export function candidateLabel(point) {
  const own = typeof point?.label === 'string' ? clean(point.label) : '';
  if (own) return clamp(own, LABEL_MAX, LABEL_KEEP);
  const names = namedBoats(point).map((boat) => clean(boat.name));
  const text = names.length ? names.join(', ') : UNKNOWN_BOAT;
  return clamp(text, LABEL_MAX, LABEL_KEEP);
}

/**
 * The card's fact lines, each clamped to 48 characters: the point's own
 * `details` (up to MAX_OWN_DETAILS) when it brings them, else these two.
 * Line 1 carries the boats and how long they were seen; line 2 the distance
 * to the nearest known feature and the confidence wording. The day count is
 * the longest run any ONE boat was seen on, not a sum: boats that share days
 * would count those days twice.
 * A point that brings its own `details` lines (see ownDetails) shows those
 * instead, as given, up to MAX_OWN_DETAILS lines.
 * @param {object} point A fishing candidate point.
 * @returns {string[]}
 */
export function candidateDetails(point) {
  const own = ownDetails(point);
  if (own.length) return own;
  const boats = namedBoats(point);
  const names =
    boats.map((boat) => clean(boat.name)).join(', ') || UNKNOWN_BOAT;
  const days = boats.reduce((best, boat) => {
    const seen = Number(boat.days_seen);
    return Number.isFinite(seen) && seen > best ? seen : best;
  }, 0);
  // The day count is a required fact, so the name list gives way to it: the
  // names are cut to whatever room the line has left, the count never is.
  const suffix = days > 0 ? ` (${days}d)` : '';
  const prefix = 'Boats: ';
  const budget = DETAIL_MAX - prefix.length - suffix.length;
  const shown =
    names.length > budget
      ? `${names.slice(0, Math.max(0, budget - 3))}...`
      : names;
  const first = `${prefix}${shown}${suffix}`;

  const rawDistance = point?.distance_to_nearest_feature_ft;
  const distance =
    rawDistance === null || rawDistance === undefined || rawDistance === ''
      ? Number.NaN
      : Number(rawDistance);
  const feature = clamp(
    clean(point?.nearest_feature),
    FEATURE_MAX,
    FEATURE_MAX - 3,
  );
  const sent = clean(point?.confidence_note);
  // Both required words ('AIS', 'candidate') start the note, so they survive
  // even when the server's own wording is longer or differently put.
  const note = !sent
    ? DEFAULT_CONFIDENCE_NOTE
    : /^ais\b/i.test(sent)
      ? sent
      : `AIS: ${sent}`;
  const place = [
    Number.isFinite(distance)
      ? `${Math.round(distance).toLocaleString('en-US')} ft`
      : '',
    feature ? `to ${feature}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const second = clamp(
    place ? `${place} · ${note}` : note,
    DETAIL_MAX,
    DETAIL_KEEP,
  );
  return [first, second];
}

/**
 * The draw items and card payloads for some points (pure). A point whose
 * id or lat/lon is missing or not finite is dropped: the server filters
 * those, and this costs nothing to repeat.
 * @param {object[]} points Fishing candidate points.
 * @returns {{icons: object[], cards: object[]}}
 */
export function candidateDrawItems(points) {
  const icons = [];
  const cards = [];
  for (const point of points ?? []) {
    const lat = Number(point?.lat);
    const lon = Number(point?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (point?.id === undefined || point?.id === null || point.id === '')
      continue;
    const id = `fc:${point.id}`;
    const label = candidateLabel(point);
    icons.push({
      id,
      // Kept as degrees: converting them is the caller's (mount.js) work, so
      // this function needs no engine.
      lon,
      lat,
      image: pinImage,
      size: [MARKER_SIZE_PX, MARKER_SIZE_PX],
      scale: 1,
      anchor: 'bottom',
      label,
    });
    cards.push({
      id,
      lat,
      lon,
      title: label,
      details: candidateDetails(point),
    });
  }
  return { icons, cards };
}
