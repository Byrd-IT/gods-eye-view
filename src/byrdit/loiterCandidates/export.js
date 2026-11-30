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
// (verified live against both real research files on 2026-11-29):
//   - MAX_FACTS = 8: generic scalar properties become fact rows, capped at
//     8; `description` and the geometry-ish fields (id/lat/lon/name) are in
//     HIDDEN_FACTS and do not count against that cap.
//   - MAX_DESCRIPTION = 1000 (characters): the one field named
//     `description` is shown as the card's paragraph, truncated past this.
//   - formatFact() additionally caps every OTHER (generic, non-hidden)
//     fact's VALUE at 80 characters (`slice(0, 77) + '…'`). Round-1 review
//     first moved the 5 standing caveats into their own `caveats` fact to
//     protect them from the description cap; a follow-up review round
//     caught that this 80-char fact cap is far tighter and would have cut
//     the caveats to one fragment of caveat #1, losing caveats #2-5
//     entirely — worse than the original description-truncation problem.
// So the caveats go FIRST in `description` (guaranteed not to be cut while
// the whole block, caveats + a capped boat list, stays well under the
// 1000-char description cap — verified empirically against the real data,
// see the module's test file), and the raw boats[] array and the caveats
// are both left OUT of the scalar fact properties (an 80-char cap makes a
// generic fact useless for either).

/** Longest value kept in a scalar fact (not `description`), before "…":
 * entityContext.js's formatFact() cuts any OTHER fact at 80 characters, so
 * a value capped here at 79 is never silently cut mid-word by the renderer.
 */
const MAX_FACT_CHARS = 79;
/** Longest boat list spelled out in the description before "+N more". */
const MAX_BOATS_IN_DESCRIPTION = 3;
/** Longest confidence/tier free-text note kept, before "…". */
const MAX_CONFIDENCE_CHARS = 180;

/** A string capped at `max` characters, with a trailing ellipsis if cut. */
function capped(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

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

/**
 * The full click-card paragraph for one point: the standing caveats FIRST
 * (so they are never the part truncated by the 1000-char description cap),
 * then lat/lon, boats (capped), nearest feature, days active and the
 * confidence/tier note.
 */
function descriptionFor(point, caveats) {
  const lines = [];
  if (caveats.length) {
    lines.push('Caveats:');
    for (const caveat of caveats) lines.push(`- ${caveat}`);
    lines.push('');
  }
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
  if (confidence)
    lines.push(`Confidence note: ${capped(confidence, MAX_CONFIDENCE_CHARS)}`);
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
        tier: point.tier ? capped(point.tier, MAX_FACT_CHARS) : null,
        rank:
          point.rank ??
          (point.rankLabel ? capped(point.rankLabel, MAX_FACT_CHARS) : null),
        distinctBoats: point.distinctBoats ?? null,
        daysActive: point.daysActive ?? null,
        nearestFeature: point.nearestFeature
          ? capped(point.nearestFeature, MAX_FACT_CHARS)
          : null,
        nearestFeatureFt: point.nearestFeatureFt ?? null,
        description: descriptionFor(point, caveats),
      },
    }));
}
