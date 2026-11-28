/**
 * Splat build areas on the map: each shown area is a see-through fill and a
 * draped outline, so the imagery and any splat under it stay visible. The
 * area being drawn or not yet saved (the draft) is drawn in a second colour.
 * Everything goes through the renderer's draw and camera ports; the layer
 * owns the two draw sets it makes and `destroy()` gives them back.
 */
import { hideDrawSets } from '../viewCapture/cleanView.js';
import { fromDegrees } from '../../geo/ellipsoid.js';
import { cameraOf, drawOf } from '../../render/rendererOf.js';
import { ringBounds } from './geometry.js';

export const AREAS_FILL_SET = 'splat-build-areas:fills';
export const AREAS_LINE_SET = 'splat-build-areas:outlines';
/** Saved areas: amber. The draft: cyan. Linear rgb 0..1. */
export const SAVED_RGB = Object.freeze([1, 0.75, 0.1]);
export const DRAFT_RGB = Object.freeze([0.55, 0.91, 1]);
/** Low enough that the imagery and the splat read clearly through it. */
export const FILL_ALPHA = 0.14;
export const LINE_ALPHA = 0.95;
/** A fly-to frames the area with this much margin on each side. */
export const FLY_MARGIN = 0.35;

const rgba = (rgb, a) => [rgb[0], rgb[1], rgb[2], a];

/** The draw items for some areas (pure; exported for the tests). */
export function areaDrawItems(areas, { draft = null } = {}) {
  const fills = [];
  const lines = [];
  const add = (id, ring, rgb, dashed) => {
    if (!Array.isArray(ring) || ring.length < 2) return;
    const points = ring.map((p) => ({ lon: p.lon, lat: p.lat }));
    if (points.length >= 3) {
      fills.push({
        id,
        geometry: { kind: 'polygon', rings: [points] },
        fill: rgba(rgb, FILL_ALPHA),
        height: 'clampGround',
        clampTo: 'both',
      });
    }
    lines.push({
      id,
      positions: [...points, points[0]].map((p) => fromDegrees(p.lon, p.lat)),
      widthPx: 3,
      mode: 'draped',
      clampTo: 'both',
      style: dashed
        ? { kind: 'dash', color: rgba(rgb, LINE_ALPHA), length: 14 }
        : { kind: 'solid', color: rgba(rgb, LINE_ALPHA) },
    });
  };
  for (const area of areas ?? []) {
    if (!area?.id) continue;
    add(`area:${area.id}`, area.shape?.ring, SAVED_RGB, false);
  }
  if (draft) add('draft', draft, DRAFT_RGB, true);
  return { fills, lines };
}

/** The camera destination that frames a ring, or null. */
export function flyDestination(ring) {
  const box = ringBounds(ring);
  if (!box) return null;
  // A ring across the antimeridian has west > east; its width wraps.
  const width =
    box.east >= box.west ? box.east - box.west : box.east + 360 - box.west;
  const height = box.north - box.south;
  const padLon = Math.max(width * FLY_MARGIN, 0.0005);
  const padLat = Math.max(height * FLY_MARGIN, 0.0005);
  const wrap = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;
  return {
    rect: {
      west:
        box.east >= box.west
          ? Math.max(-180, box.west - padLon)
          : wrap(box.west - padLon),
      south: Math.max(-90, box.south - padLat),
      east:
        box.east >= box.west
          ? Math.min(180, box.east + padLon)
          : wrap(box.east + padLon),
      north: Math.min(90, box.north + padLat),
    },
  };
}

/**
 * @param {{ viewer: object, draw?: object, camera?: object }} deps
 */
export function createSplatAreasLayer({ viewer, draw = null, camera = null }) {
  let fills = null;
  let lines = null;
  let destroyed = false;
  function ensure() {
    if (destroyed) return false;
    if (fills) return true;
    draw ??= drawOf(viewer);
    if (typeof draw?.shapes !== 'function' || typeof draw?.lines !== 'function')
      throw new Error('Build areas map unavailable');
    fills = draw.shapes({
      id: AREAS_FILL_SET,
      pickable: false,
      blend: 'translucent',
    });
    lines = draw.lines({ id: AREAS_LINE_SET, pickable: false });
    return true;
  }
  return {
    /** Draw exactly these areas (and the draft ring, when there is one). */
    show(areas, { draft = null } = {}) {
      if (!ensure()) return;
      const items = areaDrawItems(areas, { draft });
      fills.set(items.fills);
      lines.set(items.lines);
    },
    /** Frame an area's ring. False when it cannot. */
    flyTo(ring) {
      if (destroyed) return false;
      const destination = flyDestination(ring);
      if (!destination) return false;
      camera ??= cameraOf(viewer);
      if (typeof camera?.flyTo !== 'function') return false;
      try {
        // A flight cut short (the person grabbed the map) is not an error.
        camera.flyTo(destination, { durationS: 1.5 })?.catch?.(() => {});
      } catch {
        return false;
      }
      return true;
    },
    /** Hide both sets for a capture's clean copy; answers the undo. */
    hideForCapture() {
      return destroyed ? null : hideDrawSets([fills, lines]);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      fills?.dispose();
      lines?.dispose();
      fills = null;
      lines = null;
    },
  };
}
