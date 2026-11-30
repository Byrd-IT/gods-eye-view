// Byrd-IT: AIS loiter-point candidates -> GeoJSON for the map (card
// t_7224d971). Pure, browser-safe, no DOM, no network — mirrors the shape
// `createLocalGeoJsonLayer` already understands (one Point per candidate,
// `name` becomes the marker label, `description` the click-card blurb; see
// src/byrdit/boatHistory/export.js spotsToGeoJson for the sibling pattern).

/** The file name the layer appears under in the Import list. */
export const GEO_FILE_NAME = 'AIS loiter candidates (private).geojson';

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
 * `{ points, caveats }` (the API's own shape) -> a GeoJSON FeatureCollection.
 * The best-confidence points (tier 'candidate unlisted spot', or numeric rank
 * 1-3) are drawn larger/red; everything else medium/orange — same simplestyle
 * fields boatHistory's spotsToGeoJson uses, so the existing map renderer
 * needs no new code.
 * @param {{ points: object[], caveats: string[] }} data
 */
export function candidatesToGeoJson({ points = [], caveats = [] } = {}) {
  const features = points
    .filter(
      (point) => typeof point.lat === 'number' && typeof point.lon === 'number',
    )
    .map((point) => {
      const best =
        point.tier === 'candidate unlisted spot' ||
        (typeof point.rank === 'number' && point.rank <= 3);
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [point.lon, point.lat] },
        properties: {
          name: point.label ?? 'Loiter point',
          id: point.id,
          region: point.region,
          sourceFile: point.sourceFile,
          tier: point.tier,
          rank: point.rank ?? point.rankLabel ?? null,
          distinctBoats: point.distinctBoats,
          daysActive: point.daysActive,
          nearestFeature: point.nearestFeature,
          nearestFeatureFt: point.nearestFeatureFt,
          'marker-color': best ? '#e53935' : '#fb8c00',
          'marker-size': best ? 'large' : 'medium',
          description: descriptionFor(point, caveats),
        },
      };
    });
  return { type: 'FeatureCollection', features };
}
