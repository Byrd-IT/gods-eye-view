/**
 * Site design on the globe: buildings as see-through walls on their drawn
 * footprint, each camera's ground coverage (optionally split into the
 * identification / recognition / detection bands; plus its IR night range),
 * the camera's 3D view volume, mast, marker and handles, and the outline of
 * the footprint being drawn. One CustomDataSource for all of it.
 *
 * No height is ever read from the Google Photorealistic 3D Tiles: the ground
 * fills are drawn without heights and with `classificationType: BOTH`, so
 * Cesium drapes them on whatever surface is there (terrain and 3D tiles) and
 * this module never asks what that surface is at. A guard test greps this
 * directory for the banned calls.
 *
 * Speed: the drawings are keyed per building and per camera, and each key
 * carries a JSON signature of everything it is drawn from (including a hash of
 * its coverage). render() rebuilds only the keys whose signature changed, so
 * dragging one camera redraws one camera and the 40-camera site stays smooth.
 */
import * as Cesium from 'cesium';
import { makeFrame } from '../dronePlan/geo.js';
import { aimPoint, coveragePolygons } from './geometry.js';

/** The one data source every site-design drawing lives in. */
export const SITE_DESIGN_SOURCE = 'byrdit-site-design';

/** Entity names, so a test (and a person in the sandbox) can find them. */
export const SITE_NAMES = Object.freeze({
  building: 'Site building',
  buildingLabel: 'Site building name',
  camera: 'Site camera',
  cameraLabel: 'Site camera name',
  coverage: 'Site coverage',
  ir: 'Site IR range',
  volume: 'Site view volume',
  aim: 'Site aim',
  corner: 'Site corner',
  draft: 'Site draft',
});

/** Handle kinds, in the order the pointer tool prefers them. */
export const HANDLE_PRIORITY = Object.freeze(['aim', 'corner', 'camera']);

/**
 * Frame a design's anchor from `flyTo.heightFt` up, for the card's Open. Lives here, with
 * the rest of the Cesium-facing code, so the panel never loads the runtime.
 * A viewer without a camera keeps the view it already has.
 * @param {object} viewer
 * @param {{lon:number, lat:number}|null|undefined} anchor
 * @param {{cesium?: object}} [options]
 */
export function flyToAnchor(
  viewer,
  anchor,
  { cesium = Cesium, settings = null } = {},
) {
  if (!anchor || !viewer?.camera) return false;
  // Both come from the settings (`flyTo.heightFt`, `flyTo.pitchDeg`); the
  // fallbacks are the 1300 ft / 60° the card shipped with.
  const askedFt = Number(settings?.flyTo?.heightFt);
  const askedPitch = Number(settings?.flyTo?.pitchDeg);
  const heightFt = Number.isFinite(askedFt) && askedFt > 0 ? askedFt : 1300;
  const pitchDeg = Number.isFinite(askedPitch) ? askedPitch : -60;
  try {
    const destination = cesium.Cartesian3.fromDegrees(
      anchor.lon,
      anchor.lat,
      heightFt * 0.3048,
    );
    viewer.camera.flyTo({
      destination,
      orientation: { heading: 0, pitch: (pitchDeg * Math.PI) / 180, roll: 0 },
    });
    return true;
  } catch {
    return false;
  }
}

const FT_M = 0.3048;

/** Label colours: the settings' `labels.color` and `labels.background`. */
const labelText = (settings) => settings?.labels?.color ?? '#ffffff';
const labelBack = (settings) => settings?.labels?.background ?? '#0b1220';

/** Label text size in pixels: the settings' `labels.fontPx`, else 13. */
function labelFontPx(settings) {
  const px = Number(settings?.labels?.fontPx);
  return Number.isFinite(px) && px > 0 ? px : 13;
}

const finite = (value) => Number.isFinite(Number(value)) && value !== null;

/** A design length in metres, from a settings value in the design's units. */
function metres(value, units, fallbackM = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallbackM;
  return units === 'm' ? n : n * FT_M;
}

/** The band colours and alphas, aligned with the coverage's own band order. */
function bandStyles(settings) {
  const bands = Array.isArray(settings?.bands) ? settings.bands : [];
  return bands.map((band, index) => ({
    id: band?.id ?? `band-${index + 1}`,
    css: band?.color ?? '#2ecc71',
    alpha: Number.isFinite(band?.alpha) ? band.alpha : 0.3,
  }));
}

/**
 * A cheap, exact-enough signature of a coverage: any change to the rays, the
 * bands or the ranges changes it. Cheaper than serialising every point twice.
 */
function coverageSignature(coverage) {
  if (!coverage) return 'none';
  let hash = 2166136261;
  const mix = (value) => {
    const n = Number(value);
    hash ^= Number.isFinite(n) ? Math.round(n * 4) | 0 : 0;
    hash = Math.imul(hash, 16777619);
  };
  mix(coverage.heightM);
  mix(coverage.targetHeightM);
  mix(coverage.maxRangeM);
  mix(coverage.headingDeg);
  mix(coverage.origin?.lon);
  mix(coverage.origin?.lat);
  mix(coverage.irRangeM ?? 0);
  mix(coverage.fullCircle ? 1 : 0);
  for (const band of coverage.bands ?? []) mix(band?.rangeM);
  const rays = coverage.rays ?? [];
  mix(rays.length);
  for (const ray of rays) {
    mix(ray?.phiDeg);
    const intervals = ray?.intervals ?? [];
    mix(intervals.length);
    for (const [from, to] of intervals) {
      mix(from);
      mix(to);
    }
  }
  return `${rays.length}:${hash >>> 0}`;
}

const VALID = (p) =>
  finite(p?.lon) &&
  finite(p?.lat) &&
  Math.abs(p.lon) <= 180 &&
  Math.abs(p.lat) <= 90;

const closedRing = (ring) => [...ring, ring[0]];

/**
 * @param {{ viewer: object, cesium?: object }} deps
 * @returns {{ render: (state: object) => void,
 *   handles: () => {kind: 'camera'|'aim'|'corner', id: string, index?: number,
 *     lon: number, lat: number, heightM: number}[],
 *   clear: () => void, destroy: () => Promise<void>,
 *   dataSource: object }}
 */
export function createSiteDesignLayer({
  viewer,
  cesium = Cesium,
  groundHintM = () => 0,
} = {}) {
  const dataSource = new cesium.CustomDataSource(SITE_DESIGN_SOURCE);
  let attaching = Promise.resolve(viewer?.dataSources?.add(dataSource)).catch(
    () => null,
  );
  let destroyed = false;
  /** key -> { signature, entities[] }. Only a changed signature redraws. */
  const buckets = new Map();
  let handleList = [];

  const requestRender = () => viewer?.scene?.requestRender?.();
  const color = (css, alpha = 1) =>
    cesium.Color.fromCssColorString(css ?? '#ffffff').withAlpha(alpha);
  const groundOptions = () => ({
    clampToGround: true,
    classificationType: cesium.ClassificationType.BOTH,
  });
  const at = (lon, lat, h) => cesium.Cartesian3.fromDegrees(lon, lat, h);
  /**
   * The ground the drawing already knows about: the neighbours' height, from
   * the panel. Never a hard 0 — on ground 800 m up that buries the drawing.
   * null only when the design knows no ground at all yet.
   */
  function groundHint() {
    try {
      const hint = Number(groundHintM?.());
      return Number.isFinite(hint) ? hint : null;
    } catch {
      return null;
    }
  }
  /** A building's or camera's ground, falling back to that hint. */
  function groundOf(value) {
    if (value === null || value === undefined) return groundHint();
    const n = Number(value);
    return Number.isFinite(n) ? n : groundHint();
  }
  const onGround = (lon, lat) => cesium.Cartesian3.fromDegrees(lon, lat);

  function dropBucket(key) {
    const bucket = buckets.get(key);
    if (!bucket) return;
    for (const entity of bucket.entities) {
      try {
        dataSource.entities.remove(entity);
      } catch {
        /* the viewer may already be gone */
      }
    }
    buckets.delete(key);
  }

  /**
   * Draw one key, or keep what is drawn when its signature is unchanged.
   * `build` is only called when the drawing is out of date.
   */
  function drawKey(key, signature, build, seen) {
    seen.add(key);
    const bucket = buckets.get(key);
    if (bucket && bucket.signature === signature) return;
    dropBucket(key);
    let entities = [];
    try {
      entities = build() ?? [];
    } catch {
      entities = [];
    }
    const added = entities
      .filter(Boolean)
      .map((e) => dataSource.entities.add(e));
    buckets.set(key, { signature, entities: added });
  }

  /** Keep a point marker's screen size when the camera is far away. */
  const handlePoint = (lon, lat, h, { size = 11, fill, outline }) => ({
    position: at(lon, lat, h),
    point: {
      pixelSize: size,
      color: fill,
      outlineColor: outline,
      outlineWidth: 2,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });

  // ----------------------------------------------------------- buildings --
  function buildingSignature(building, state) {
    const { design, settings, selected, labels } = state;
    return JSON.stringify([
      'b',
      building.id,
      building.ring?.map((p) => [p.lon, p.lat]),
      building.wallHeightM,
      building.groundM,
      groundHint(),
      design?.view?.names,
      settings?.building,
      selected?.kind === 'building' ? selected.id : null,
      labels?.buildingName?.(building) ?? building.name ?? null,
    ]);
  }

  function buildBuilding(building, state) {
    const { settings, selected, labels, design } = state;
    const ring = (Array.isArray(building.ring) ? building.ring : []).filter(
      VALID,
    );
    const out = [];
    if (ring.length < 3) return out;
    // Terrain has not answered for this footprint: stand it on the ground the
    // rest of the design already knows, not on the ellipsoid.
    const groundM = groundOf(building.groundM) ?? 0;
    const wallHeightM = finite(building.wallHeightM)
      ? Math.max(0, Number(building.wallHeightM))
      : 0;
    const isSelected =
      selected?.kind === 'building' && selected.id === building.id;
    const style = settings?.building ?? {};
    const css = style.color ?? '#d0d6dd';
    const outlineCss = style.outlineColor ?? '#ffffff';
    const alpha = Number.isFinite(style.wallAlpha) ? style.wallAlpha : 0.35;
    const wallRing = closedRing(ring);
    out.push({
      name: `${SITE_NAMES.building} ${building.id}`,
      wall: {
        // A vertical quad per footprint edge, from the ground up.
        positions: cesium.Cartesian3.fromDegreesArrayHeights(
          wallRing.flatMap((p) => [p.lon, p.lat, groundM]),
        ),
        minimumHeights: wallRing.map(() => groundM),
        maximumHeights: wallRing.map(() => groundM + wallHeightM),
        material: color(css, isSelected ? Math.min(1, alpha + 0.15) : alpha),
        outline: true,
        outlineColor: color(outlineCss, isSelected ? 1 : 0.7),
      },
    });
    out.push({
      name: `${SITE_NAMES.building} ${building.id} outline`,
      polyline: {
        // The footprint itself, draped on terrain and on 3D tiles.
        positions: cesium.Cartesian3.fromDegreesArray(
          closedRing(ring).flatMap((p) => [p.lon, p.lat]),
        ),
        width: isSelected ? 3 : 2,
        ...groundOptions(),
        material: color(outlineCss, isSelected ? 1 : 0.8),
      },
    });
    if ((design?.view?.names ?? true) !== false) {
      const anchor = ring[0];
      out.push({
        name: `${SITE_NAMES.buildingLabel} ${building.id}`,
        position: at(anchor.lon, anchor.lat, groundM + wallHeightM + 0.5),
        label: {
          text:
            labels?.buildingName?.(building) ?? building.name ?? building.id,
          font: `${labelFontPx(settings)}px sans-serif`,
          fillColor: color(labelText(settings)),
          showBackground: true,
          backgroundColor: color(labelBack(settings), 0.7),
          verticalOrigin: cesium.VerticalOrigin?.BOTTOM ?? 1,
          pixelOffset: new cesium.Cartesian2(0, -6),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    }
    return out;
  }

  // ------------------------------------------------------------- cameras --
  function cameraAim(camera, coverage, state) {
    const { settings } = state;
    const units = settings?.units ?? 'ft';
    // targetHeightFt is feet whatever the design is stored in: it is a
    // settings value for the world, not a design length.
    const askedFt = Number(settings?.targetHeightFt);
    const targetHeightM = Number.isFinite(coverage?.targetHeightM)
      ? coverage.targetHeightM
      : (Number.isFinite(askedFt) ? askedFt : 0) * FT_M;
    const maxRangeM = Number.isFinite(coverage?.maxRangeM)
      ? coverage.maxRangeM
      : metres(settings?.maxRangeFt, units, 0);
    try {
      return aimPoint(camera, targetHeightM, maxRangeM);
    } catch {
      return null;
    }
  }

  function cameraSignature(camera, coverage, state) {
    const { design, settings, selected, labels } = state;
    return JSON.stringify([
      'c',
      camera.id,
      camera.lon,
      camera.lat,
      camera.mountHeightM,
      camera.headingDeg,
      camera.tiltDeg,
      camera.zoom,
      camera.model,
      camera.groundM,
      groundHint(),
      coverageSignature(coverage),
      design?.view?.coverage,
      design?.view?.bands,
      design?.view?.volumes,
      design?.view?.names,
      settings?.bands,
      settings?.coverage,
      settings?.ir,
      settings?.volume,
      settings?.cameraColor,
      settings?.selectedColor,
      settings?.targetHeightFt,
      settings?.maxRangeFt,
      settings?.units,
      selected?.kind === 'camera' && selected.id === camera.id,
      labels?.cameraName?.(camera) ?? camera.name ?? null,
    ]);
  }

  /** The far edge of what the camera sees, one point per ray, decimated. */
  function farBoundary(coverage, segments) {
    const rays = coverage?.rays ?? [];
    const origin = coverage?.origin;
    if (!origin || !rays.length) return [];
    const frame = makeFrame(origin.lon, origin.lat);
    const points = [];
    for (const ray of rays) {
      const intervals = ray?.intervals ?? [];
      if (!intervals.length) continue;
      const last = intervals[intervals.length - 1];
      const range = Number(last?.[1]);
      if (!Number.isFinite(range) || range <= 0) continue;
      const bearing =
        ((Number(coverage.headingDeg) || 0) + (Number(ray.phiDeg) || 0)) *
        (Math.PI / 180);
      const p = frame.toLonLat(
        range * Math.sin(bearing),
        range * Math.cos(bearing),
      );
      if (VALID(p)) points.push(p);
    }
    const step = Math.max(1, Math.ceil(points.length / Math.max(2, segments)));
    const thinned = points.filter(
      (_, i) => i % step === 0 || i === points.length - 1,
    );
    return thinned;
  }

  function coverageEntities(camera, coverage, state, out, groundM) {
    const { settings, design } = state;
    const style = settings?.coverage ?? {};
    const coverageCss = style.color ?? '#00d4ff';
    const coverageAlpha = Number.isFinite(style.alpha) ? style.alpha : 0.22;
    const polygons = (options) => {
      try {
        return coveragePolygons(coverage, options) ?? [];
      } catch {
        return [];
      }
    };
    const fill = (ring, css, alpha, name) => {
      if (!Array.isArray(ring) || ring.length < 3) return;
      out.push({
        name,
        polygon: {
          // No heights: Cesium drapes this on terrain and on the 3D tiles.
          hierarchy: cesium.Cartesian3.fromDegreesArray(
            ring.flatMap((p) => [p.lon, p.lat]),
          ),
          material: color(css, alpha),
          classificationType: cesium.ClassificationType.BOTH,
          outline: false,
        },
      });
    };
    if ((design?.view?.coverage ?? true) !== false) {
      const bands = (coverage?.bands ?? []).filter((b) => finite(b?.rangeM));
      if ((design?.view?.bands ?? true) !== false && bands.length) {
        const styles = bandStyles(settings);
        let from = 0;
        bands.forEach((band, index) => {
          const style = styles.find((s) => s.id === band.id) ??
            styles[index] ?? {
              id: band.id ?? `band-${index + 1}`,
              css: coverageCss,
              alpha: coverageAlpha,
            };
          const to = Number(band.rangeM);
          for (const ring of polygons({ minM: from, maxM: to })) {
            fill(
              ring,
              style.css,
              style.alpha,
              `${SITE_NAMES.coverage} ${camera.id} ${style.id}`,
            );
          }
          from = to;
        });
        // Everything beyond the widest band: the plain coverage colour.
        for (const ring of polygons({ minM: from, maxM: Infinity })) {
          fill(
            ring,
            coverageCss,
            coverageAlpha,
            `${SITE_NAMES.coverage} ${camera.id} outer`,
          );
        }
      } else {
        for (const ring of polygons({})) {
          fill(
            ring,
            coverageCss,
            coverageAlpha,
            `${SITE_NAMES.coverage} ${camera.id}`,
          );
        }
      }
    }
    // IR night range: a dashed draped outline of what the illuminator reaches.
    // It belongs to the coverage view, so it goes when coverage does.
    if (
      (design?.view?.coverage ?? true) !== false &&
      finite(coverage?.irRangeM) &&
      Number(coverage.irRangeM) > 0
    ) {
      const ir = settings?.ir ?? {};
      const css = ir.color ?? '#ff4fd8';
      const width = Number.isFinite(ir.widthPx) ? ir.widthPx : 2;
      for (const ring of polygons({ maxM: Number(coverage.irRangeM) })) {
        if (ring.length < 3) continue;
        out.push({
          name: `${SITE_NAMES.ir} ${camera.id}`,
          polyline: {
            positions: cesium.Cartesian3.fromDegreesArray(
              closedRing(ring).flatMap((p) => [p.lon, p.lat]),
            ),
            width,
            ...groundOptions(),
            material: new cesium.PolylineDashMaterialProperty({
              color: color(css, 0.95),
              dashLength: 12,
            }),
          },
        });
      }
    }
    // The 3D view volume: apex at the lens, sides down to the far boundary.
    if ((design?.view?.volumes ?? true) !== false && coverage?.rays?.length) {
      const volume = settings?.volume ?? {};
      const alpha = Number.isFinite(volume.alpha) ? volume.alpha : 0.1;
      const segments = Number.isFinite(volume.segments) ? volume.segments : 24;
      const plane =
        groundM +
        (finite(coverage.targetHeightM) ? Number(coverage.targetHeightM) : 0);
      const boundary = farBoundary(coverage, segments);
      const apexPosition = at(
        camera.lon,
        camera.lat,
        groundM +
          (finite(camera.mountHeightM) ? Number(camera.mountHeightM) : 0),
      );
      const base = boundary.map((p) => at(p.lon, p.lat, plane));
      for (let i = 0; i + 1 < base.length; i += 1) {
        out.push({
          name: `${SITE_NAMES.volume} ${camera.id}`,
          polygon: {
            hierarchy: [apexPosition, base[i], base[i + 1]],
            perPositionHeight: true,
            material: color(coverageCss, alpha),
            outline: false,
          },
        });
      }
      if (base.length) {
        out.push({
          name: `${SITE_NAMES.volume} ${camera.id} edges`,
          polyline: {
            positions: [
              base[0],
              apexPosition,
              base[base.length - 1],
              ...base.slice(1, -1),
            ],
            width: 2,
            material: color(coverageCss, Math.min(1, alpha * 3)),
          },
        });
      }
    }
  }

  function buildCamera(camera, coverage, state) {
    const { settings, design, labels, selected } = state;
    const out = [];
    const groundM = groundOf(camera.groundM) ?? 0;
    const mountM = finite(camera.mountHeightM)
      ? Number(camera.mountHeightM)
      : 0;
    const apexH = groundM + mountM;
    const isSelected = selected?.kind === 'camera' && selected.id === camera.id;
    const accentCss = isSelected
      ? (settings?.selectedColor ?? '#ffffff')
      : (settings?.cameraColor ?? '#00d4ff');
    coverageEntities(camera, coverage, state, out, groundM);
    // The mast: from the ground to the lens, so a wall-mounted camera reads.
    out.push({
      name: `${SITE_NAMES.camera} ${camera.id} mast`,
      polyline: {
        positions: [
          at(camera.lon, camera.lat, groundM),
          at(camera.lon, camera.lat, apexH),
        ],
        width: 2,
        material: color(accentCss, 0.9),
      },
    });
    out.push({
      name: `${SITE_NAMES.camera} ${camera.id}`,
      ...handlePoint(camera.lon, camera.lat, apexH, {
        size: isSelected ? 13 : 11,
        fill: color(accentCss, 1),
        outline: color(labelBack(settings), 0.85),
      }),
    });
    if ((design?.view?.names ?? true) !== false) {
      out.push({
        name: `${SITE_NAMES.cameraLabel} ${camera.id}`,
        position: at(camera.lon, camera.lat, apexH),
        label: {
          text: labels?.cameraName?.(camera) ?? camera.name ?? camera.id,
          font: `${labelFontPx(settings)}px sans-serif`,
          fillColor: color(labelText(settings)),
          showBackground: true,
          backgroundColor: color(labelBack(settings), 0.7),
          verticalOrigin: cesium.VerticalOrigin?.TOP ?? 0,
          pixelOffset: new cesium.Cartesian2(0, 10),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    }
    if (isSelected) {
      // The aim handle: where the centre of the image meets the target plane.
      const aim = cameraAim(camera, coverage, state);
      if (VALID(aim)) {
        out.push({
          name: `${SITE_NAMES.aim} ${camera.id}`,
          ...handlePoint(aim.lon, aim.lat, groundM, {
            size: 13,
            fill: color(labelText(state.settings), 1),
            outline: color(accentCss, 1),
          }),
        });
      }
    }
    return out;
  }

  // --------------------------------------------------------------- draft --
  function buildDraft(draft, state) {
    const corners = (Array.isArray(draft) ? draft : []).filter(VALID);
    const out = [];
    if (!corners.length) return out;
    const css = state.settings?.selectedColor ?? '#ffffff';
    if (corners.length >= 2) {
      out.push({
        name: SITE_NAMES.draft,
        polyline: {
          positions: cesium.Cartesian3.fromDegreesArray(
            corners.flatMap((p) => [p.lon, p.lat]),
          ),
          width: 2,
          ...groundOptions(),
          material: new cesium.PolylineDashMaterialProperty({
            color: color(css, 0.95),
            dashLength: 10,
          }),
        },
      });
    }
    for (const p of corners) {
      out.push({
        name: SITE_NAMES.draft,
        position: onGround(p.lon, p.lat),
        point: {
          pixelSize: 9,
          color: color(labelText(state.settings), 1),
          outlineColor: color(css, 1),
          outlineWidth: 2,
          heightReference: cesium.HeightReference?.CLAMP_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- API ---
  return {
    dataSource,
    /**
     * Draw the design. `coverages` is Map cameraId -> computeCoverage result;
     * `labels` may supply cameraName(camera) and buildingName(building).
     */
    render(state = {}) {
      if (destroyed) return;
      const design = state.design ?? {};
      const settings = state.settings ?? {};
      const coverages = state.coverages ?? new Map();
      const selected = state.selected ?? null;
      const next = { design, settings, selected, labels: state.labels ?? {} };
      const seen = new Set();
      const handles = [];
      for (const building of design.buildings ?? []) {
        if (!building?.id) continue;
        const key = `b:${building.id}`;
        drawKey(
          key,
          buildingSignature(building, next),
          () => buildBuilding(building, next),
          seen,
        );
        const ring = (building.ring ?? []).filter(VALID);
        if (
          selected?.kind === 'building' &&
          selected.id === building.id &&
          ring.length
        ) {
          const groundM = groundOf(building.groundM) ?? 0;
          const key2 = `bc:${building.id}`;
          drawKey(
            key2,
            JSON.stringify([
              ring.map((p) => [p.lon, p.lat]),
              groundM,
              settings.selectedColor,
            ]),
            () =>
              ring.map((p) => ({
                name: `${SITE_NAMES.corner} ${building.id}`,
                ...handlePoint(p.lon, p.lat, groundM, {
                  size: 12,
                  fill: color(labelText(state.settings), 1),
                  outline: color(settings.selectedColor ?? '#ffffff', 1),
                }),
              })),
            seen,
          );
          ring.forEach((p, index) => {
            handles.push({
              kind: 'corner',
              id: building.id,
              index,
              lon: p.lon,
              lat: p.lat,
              heightM: groundM,
            });
          });
        }
      }
      for (const camera of design.cameras ?? []) {
        if (!camera?.id) continue;
        const coverage = coverages.get?.(camera.id) ?? null;
        drawKey(
          `c:${camera.id}`,
          cameraSignature(camera, coverage, next),
          () => buildCamera(camera, coverage, next),
          seen,
        );
        const groundM = groundOf(camera.groundM) ?? 0;
        handles.push({
          kind: 'camera',
          id: camera.id,
          lon: Number(camera.lon),
          lat: Number(camera.lat),
          heightM:
            groundM +
            (finite(camera.mountHeightM) ? Number(camera.mountHeightM) : 0),
        });
        if (selected?.kind === 'camera' && selected.id === camera.id) {
          const aim = cameraAim(camera, coverage, next);
          if (VALID(aim)) {
            handles.push({
              kind: 'aim',
              id: camera.id,
              lon: aim.lon,
              lat: aim.lat,
              heightM: groundM,
            });
          }
        }
      }
      const draft = (state.draft ?? []).filter(VALID);
      drawKey(
        'draft',
        JSON.stringify([
          draft.map((p) => [p.lon, p.lat]),
          settings.selectedColor,
        ]),
        () => buildDraft(draft, next),
        seen,
      );
      // Keys nobody asked for this time are taken away.
      for (const key of [...buckets.keys()])
        if (!seen.has(key)) dropBucket(key);
      handleList = handles;
      requestRender();
    },
    /** Every handle on screen, with the height each one is drawn at. */
    handles: () => handleList.slice(),
    clear() {
      for (const key of [...buckets.keys()]) dropBucket(key);
      handleList = [];
      requestRender();
    },
    destroy() {
      if (destroyed) return attaching;
      destroyed = true;
      handleList = [];
      for (const key of [...buckets.keys()]) dropBucket(key);
      try {
        dataSource.entities.removeAll();
      } catch {
        /* already gone */
      }
      attaching = attaching.then(() => {
        try {
          viewer?.dataSources?.remove(dataSource, true);
        } catch {
          /* viewer already disposed */
        }
      });
      return attaching;
    },
  };
}
