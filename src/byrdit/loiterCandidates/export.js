// Byrd-IT: AIS loiter-point candidates -> plain GeoJSON Feature objects for
// the map (card t_7224d971). Pure, browser-safe, no DOM, no network. Shape
// matches what `createLocalGeoJsonLayer` (src/data/localGeojsonCore.js)
// reads: `properties.name` becomes the on-globe label, and every OTHER
// property becomes a click-card fact or paragraph once the layer registers
// it (see gev-ui-feature-build pitfall "do not add marker-size or other
// simplestyle keys to the properties: they show up as card facts" — that
// renderer has no concept of simplestyle, so this module emits only plain
// scalar facts; it does NOT use the session file-import path
// (`geoFileImport`), which silently discards every property but `name` and
// never shows anything on click).
//
// Two length limits in src/data/entityContext.js shape what is kept here
// (verified live against both real research files on 2026-11-29; 7 of the
// 13 real points exceeded 1000 chars with everything in one field):
//   - MAX_FACTS = 8: generic scalar properties become fact rows, capped at
//     8; `description` and the geometry-ish fields (id/lat/lon/name) are in
//     HIDDEN_FACTS and do not count against that cap.
//   - MAX_DESCRIPTION = 1000 (characters): the one field named
//     `description` is shown as the card's paragraph, truncated past this.
// So the 5 standing caveats — identical on every point, and the thing most
// important never to lose — go in their OWN short `caveats` fact, never
// folded into `description`; the boat list (the part that can grow
// unboundedly on a busy point) is capped and the rest counted, so
// `description` itself stays comfortably under the 1000-char cap too.

/** Longest boat list spelled out in the description before "+N more". */
const MAX_BOATS_IN_DESCRIPTION = 6;

function fixed(value, decimals) {
  return typeof value === 'number' && Number.isFinite(value)
    ? value.toFixed(decimals)
    : 'unknown';
}

/** One boat's line for the description text. */
function boatLine(boat) {
  const bits = [boat.name ?? `MMSI ${boat.mmsi ?? 'unknown'}`];
  if (boat.type) bits.push(boat.type);
  if (typeof boat.lengthFt === 'number') bits.push(`${boat.lengthFt} ft`);
  if (typeof boat.daysSeenHere === 'number') {
    bits.push(
      `${boat.daysSeenHere} day${boat.daysSeenHere === 1 ? '' : 's'} seen here`,
    );
  }
  if (boat.unresolvedDefaultName)
    bits.push('factory-default AIS name — unresolved identity');
  return bits.join(', ');
}

/** The multi-line description block for one point: everything EXCEPT the
 * standing caveats, which get their own `caveats` fact (see module header).
 */
function descriptionFor(point) {
  const lines = [];
  lines.push(`Lat/lon: ${fixed(point.lat, 4)}, ${fixed(point.lon, 4)}`);
  if (point.boats?.length) {
    lines.push('Boats:');
    const shown = point.boats.slice(0, MAX_BOATS_IN_DESCRIPTION);
    for (const boat of shown) lines.push(`- ${boatLine(boat)}`);
    const extra = point.boats.length - shown.length;
    if (extra > 0)
      lines.push(`- (+${extra} more boat${extra === 1 ? '' : 's'})`);
  } else if (typeof point.distinctBoats === 'number') {
    lines.push(
      `Boats: ${point.distinctBoats} distinct (no individual identity in this source)${point.vesselTypeMix ? ` — ${point.vesselTypeMix}` : ''}`,
    );
  }
  if (point.nearestFeature || typeof point.nearestFeatureFt === 'number') {
    lines.push(
      `Nearest charted feature: ${point.nearestFeature ?? 'unknown'}${
        typeof point.nearestFeatureFt === 'number'
          ? ` (${point.nearestFeatureFt} ft)`
          : ''
      }`,
    );
  }
  if (typeof point.daysActive === 'number')
    lines.push(`Days active: ${point.daysActive}`);
  const confidence = point.confidence ?? point.tier ?? point.rankLabel;
  if (confidence) lines.push(`Confidence note: ${confidence}`);
  return lines.join('\n');
}

/**
 * `{ points, caveats }` (the API's own shape) -> an array of plain GeoJSON
 * Feature objects (NOT a FeatureCollection — `createLocalGeoJsonLayer`'s
 * `loadFeatures()` wants the bare array, same as every other caller-owned
 * loader in this codebase). One Feature per point; a point with no finite
 * lat/lon is dropped rather than drawn at (0,0).
 * @param {{ points: object[], caveats: string[] }} data
 * @returns {object[]}
 */
export function candidatesToFeatures({ points = [], caveats = [] } = {}) {
  const caveatsFact = caveats.join(' | ');
  return points
    .filter(
      (point) => typeof point.lat === 'number' && typeof point.lon === 'number',
    )
    .map((point) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [point.lon, point.lat] },
      properties: {
        name: point.label ?? 'Loiter point',
        tier: point.tier ?? null,
        rank: point.rank ?? point.rankLabel ?? null,
        distinctBoats: point.distinctBoats ?? null,
        daysActive: point.daysActive ?? null,
        nearestFeature: point.nearestFeature ?? null,
        nearestFeatureFt: point.nearestFeatureFt ?? null,
        caveats: caveatsFact || null,
        description: descriptionFor(point),
      },
    }));
}
