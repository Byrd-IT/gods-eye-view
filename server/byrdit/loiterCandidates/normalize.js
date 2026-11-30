// Byrd-IT: turn a raw AIS loiter-point candidate research file (one of the
// two shapes produced so far, card t_7224d971 / origin t_5d2311af) into the
// fixed point shape the server and the map layer use. Pure, no fs/network.
//
// Shapes seen in the wild:
//   AL file (t_3b21e127): candidates[] with rank (number or a "flagged - ..."
//     string), distinct_boats, days_active, nearest_known_feature,
//     nearest_feature_ft, vessel_type_mix (free text, no individual boat
//     identity), confidence (free text).
//   FL panhandle file (t_5d2311af): candidates[] with the same fields plus
//     tier (fixed short label), boats[] (mmsi/name/type/length_ft/flag/
//     days_seen_here/for_hire_like/unresolved_default_name),
//     distance_from_shore_km, for_hire_like_boats, commercial_share.
// Both carry top-level scope/method/caveats describing the whole file.
//
// Only the top-level `candidates` array becomes map points. Earlier-pass,
// not-reverified arrays (e.g. AL's `other_points_from_first_pass_not_
// reverified_this_round`) and the `unresolved_fleet_finding` block are
// deliberately left out: they carry no individual boat identity and the file
// itself says they were not reverified, so they would be unlabelled, unsure
// points with nothing to show per the card's PER POINT SHOW list.

const FINITE = (value) => typeof value === 'number' && Number.isFinite(value);

/** Fixed caveats shown on every point (the card's TOOLTIP CAVEATS list). */
export const STANDARD_CAVEATS = Object.freeze([
  'AIS is a floor count: most small boats do not transmit, so this undercounts real traffic.',
  'A loiter point is a place boats sat, not proof of a structure.',
  'Absence of an AIS match here proves nothing either way.',
  'No true shoreline/marina mask was applied, so some points may be harbor or pass traffic rather than an offshore spot.',
  "Factory-default-name MMSI blocks (for example UK MID 234 'X-005-93%') are unresolved identity, not a confirmed boat.",
]);

/**
 * A trimmed, non-empty string, or null.
 * @param {unknown} raw
 */
function text(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return value ? value : null;
}

/**
 * One candidate's boats[], normalized. Missing fields stay null rather than
 * being guessed; a boat with neither name nor mmsi is dropped (nothing to
 * show or label with).
 * @param {unknown} raw
 */
function normalizeBoats(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const mmsi =
      typeof entry.mmsi === 'string' || typeof entry.mmsi === 'number'
        ? String(entry.mmsi)
        : null;
    const name = text(entry.name);
    if (!mmsi && !name) continue;
    out.push({
      mmsi,
      name,
      type: text(entry.type),
      lengthFt: FINITE(entry.length_ft) ? entry.length_ft : null,
      flag: text(entry.flag),
      daysSeenHere: FINITE(entry.days_seen_here) ? entry.days_seen_here : null,
      forHireLike: entry.for_hire_like === true,
      unresolvedDefaultName: entry.unresolved_default_name === true,
    });
  }
  return out;
}

/**
 * The best one-line label for the marker: a named boat first (several named
 * boats join with '/'), then an honest "boats present but unnamed" count,
 * then a bare boat count, then a generic fallback. Never invents a name.
 * @param {{ boats: Array<{name: string|null}>, distinctBoats: number|null }} point
 */
function labelFor({ boats, distinctBoats }) {
  const named = boats.map((boat) => boat.name).filter((name) => name);
  if (named.length) return named.slice(0, 3).join(' / ');
  if (boats.length) {
    return `${boats.length} boat${boats.length === 1 ? '' : 's'} (unnamed)`;
  }
  if (FINITE(distinctBoats) && distinctBoats > 0) {
    return `${distinctBoats} boat${distinctBoats === 1 ? '' : 's'}`;
  }
  return 'Loiter point';
}

/**
 * One normalized candidate, or null when it has no usable position.
 * @param {unknown} raw
 * @param {{ sourceFile: string, region: string|null, index: number }} ctx
 */
function normalizeCandidate(raw, { sourceFile, region, index }) {
  if (!raw || typeof raw !== 'object') return null;
  const lat = raw.lat;
  const lon = raw.lon;
  if (
    !FINITE(lat) ||
    !FINITE(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180
  ) {
    return null;
  }
  const boats = normalizeBoats(raw.boats);
  const distinctBoats = FINITE(raw.distinct_boats) ? raw.distinct_boats : null;
  const point = {
    id: `${sourceFile}#${index}`,
    sourceFile,
    region,
    lat,
    lon,
    rank: typeof raw.rank === 'number' ? raw.rank : null,
    rankLabel: typeof raw.rank === 'string' ? raw.rank : null,
    tier: text(raw.tier),
    confidence: text(raw.confidence) ?? text(raw.note),
    distinctBoats,
    distinctBoatsExclUnresolved: FINITE(
      raw.distinct_boats_excl_unresolved_fleet,
    )
      ? raw.distinct_boats_excl_unresolved_fleet
      : null,
    daysActive: FINITE(raw.days_active) ? raw.days_active : null,
    nearestFeature: text(raw.nearest_known_feature),
    nearestFeatureFt: FINITE(raw.nearest_feature_ft)
      ? raw.nearest_feature_ft
      : null,
    distanceFromShoreKm: FINITE(raw.distance_from_shore_km)
      ? raw.distance_from_shore_km
      : null,
    vesselTypeMix: text(raw.vessel_type_mix),
    boats,
  };
  point.label = labelFor(point);
  return point;
}

/**
 * Normalize one raw candidate-research file into `{ points, scope, method,
 * generatedFrom }`. Never throws on malformed input: an unusable candidate is
 * dropped, not fatal to the rest of the file.
 * @param {unknown} raw Parsed JSON of the whole file.
 * @param {{ sourceFile: string, region?: string|null }} ctx
 */
export function normalizeCandidateFile(raw, { sourceFile, region = null }) {
  const list = Array.isArray(raw?.candidates) ? raw.candidates : [];
  const points = [];
  list.forEach((entry, index) => {
    const point = normalizeCandidate(entry, { sourceFile, region, index });
    if (point) points.push(point);
  });
  return {
    points,
    scope: text(raw?.scope),
    method: text(raw?.method),
    generatedFrom: sourceFile,
  };
}
