// Byrd-IT: AIS loiter-point candidates -> plain GeoJSON Feature objects for
// the map (card t_7224d971). Pure, browser-safe, no DOM, no network. Shape
// matches what `createLocalGeoJsonLayer` (src/data/localGeojsonCore.js)
// reads: `properties.name` becomes the on-globe label, and EVERY property
// becomes a click-card fact on the global-context-panel once the layer
// registers it (see gev-ui-feature-build pitfall "do not add marker-size or
// other simplestyle keys to the properties: they show up as card facts" —
// that renderer has no concept of simplestyle, so this module emits only
// plain scalar facts plus one readable `description` blurb; it does NOT use
// the session file-import path (`geoFileImport`), which silently discards
// every property but `name` and never shows anything on click).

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

/** The multi-line description block for one point, per the card's PER POINT SHOW list. */
function descriptionFor(point, caveats) {
  const lines = [];
  lines.push(`Lat/lon: ${fixed(point.lat, 4)}, ${fixed(point.lon, 4)}`);
  if (point.boats?.length) {
    lines.push('Boats:');
    for (const boat of point.boats) lines.push(`- ${boatLine(boat)}`);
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
  lines.push('');
  lines.push('Caveats:');
  for (const caveat of caveats) lines.push(`- ${caveat}`);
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
  return points
    .filter(
      (point) => typeof point.lat === 'number' && typeof point.lon === 'number',
    )
    .map((point) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [point.lon, point.lat] },
      properties: {
        name: point.label ?? 'Loiter point',
        region: point.region ?? null,
        sourceFile: point.sourceFile ?? null,
        tier: point.tier ?? null,
        rank: point.rank ?? point.rankLabel ?? null,
        distinctBoats: point.distinctBoats ?? null,
        daysActive: point.daysActive ?? null,
        nearestFeature: point.nearestFeature ?? null,
        nearestFeatureFt: point.nearestFeatureFt ?? null,
        description: descriptionFor(point, caveats),
      },
    }));
}
