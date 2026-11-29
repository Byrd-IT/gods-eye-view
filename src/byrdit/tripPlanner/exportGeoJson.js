/**
 * The plan as a GeoJSON FeatureCollection (§4.1).
 *
 * The feature order in the array is the draw order: launch, the inside vias,
 * the primaries in fish order, the scouts by leg, the two tracks, then the
 * leg arrows. Property keys and their order are the example plan's, because
 * the saved-trips styling reads `kind` and `color`, and a person reads the
 * names.
 *
 * Pure: builds a plain object; nothing here touches the map.
 */
import { bearingDeg, midpoint, roundTo } from './geo.js';

const LAUNCH_COLOR = '#00ff00';
const VIA_COLOR = '#ffffff';
/** The return gate is the one via drawn in orange, as the example does. */
const GATE_COLOR = '#ff9900';
const PRIMARY_COLOR = '#ff0000';
const SCOUT_COLOR = '#ffff00';
const TRACK_OUT_COLOR = '#ff9600';
const TRACK_RETURN_COLOR = '#666666';

/**
 * One point feature.
 * @param {number[]} coord
 * @param {Record<string, unknown>} properties
 */
function point(coord, properties) {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [coord[0], coord[1]] },
    properties,
  };
}

/** A `P<fish_order>` label for a primary. */
export function primaryLabel(order) {
  return `P${order}`;
}

/**
 * Arrows along a path: one per leg, numbered from `firstSeq`, named
 * `"<OUT|RET> <seq>. <from> → <to>"`, heading to 0.1°, at the arithmetic
 * midpoint of the leg.
 * @param {{ label: string, coord: number[] }[]} path
 * @param {{ kind: 'arrow-out'|'arrow-ret', firstSeq: number, tag: string,
 *   color: string }} options
 */
export function arrowsAlong(path, { kind, firstSeq, tag, color }) {
  const features = [];
  for (let i = 0; i < path.length - 1; i += 1) {
    const from = path[i];
    const to = path[i + 1];
    const seq = firstSeq + i;
    features.push(
      point(midpoint(from.coord, to.coord), {
        name: `${tag} ${seq}. ${from.label} → ${to.label}`,
        kind,
        heading: roundTo(bearingDeg(from.coord, to.coord), 1),
        seq,
        color,
      }),
    );
  }
  return features;
}

/**
 * Assemble the FeatureCollection.
 * @param {{ vertices: object[], gateIndex: number, primaries: object[],
 *   scouts: object[], outPath: {label: string, coord: number[]}[],
 *   returnPath: {label: string, coord: number[]}[] }} plan
 * @returns {{ type: 'FeatureCollection', features: object[] }}
 */
export function buildFeatureCollection({
  vertices,
  gateIndex,
  primaries,
  scouts,
  outPath,
  returnPath,
}) {
  const features = [];
  for (const vertex of vertices) {
    const isLaunch = vertex.seq === 1;
    const isGate = vertex.seq === gateIndex + 1;
    features.push(
      point(vertex.coord, {
        name: `${vertex.seq}. ${vertex.name}`,
        kind: vertex.kind,
        color: isLaunch ? LAUNCH_COLOR : isGate ? GATE_COLOR : VIA_COLOR,
        seq: vertex.seq,
      }),
    );
  }
  primaries.forEach((mark, index) => {
    features.push(
      point(mark.coord, {
        name: `${primaryLabel(index + 1)} ${mark.name}`,
        kind: 'primary',
        fish_order: index + 1,
        color: PRIMARY_COLOR,
        'marker-color': PRIMARY_COLOR,
        depth_ft: mark.depthFt === null ? null : Number(mark.depthFt),
        struct: mark.struct || 'Unknown',
      }),
    );
  });
  for (const scout of scouts) {
    features.push(
      point(scout.mark.coord, {
        name: `Scout ${scout.mark.name}`,
        kind: 'leg-scout',
        color: SCOUT_COLOR,
        'marker-color': SCOUT_COLOR,
        leg: scout.leg,
      }),
    );
  }
  features.push({
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: outPath.map((entry) => [entry.coord[0], entry.coord[1]]),
    },
    properties: {
      name: 'Outbound',
      kind: 'track-out',
      color: TRACK_OUT_COLOR,
    },
  });
  features.push({
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: returnPath.map((entry) => [entry.coord[0], entry.coord[1]]),
    },
    properties: {
      name: 'Return via PP',
      kind: 'track-return',
      color: TRACK_RETURN_COLOR,
    },
  });
  const outArrows = arrowsAlong(outPath, {
    kind: 'arrow-out',
    firstSeq: 1,
    tag: 'OUT',
    color: TRACK_OUT_COLOR,
  });
  const returnArrows = arrowsAlong(returnPath, {
    kind: 'arrow-ret',
    firstSeq: outArrows.length + 1,
    tag: 'RET',
    color: TRACK_RETURN_COLOR,
  });
  features.push(...outArrows, ...returnArrows);
  return { type: 'FeatureCollection', features };
}

/**
 * The feature kinds in draw order — what the golden test compares against the
 * example plan.
 * @param {{ features: object[] }} geojson
 * @returns {string[]}
 */
export function featureKinds(geojson) {
  return geojson.features.map((feature) => feature.properties.kind);
}
