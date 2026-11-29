/**
 * Browser validation of the `overlays` block of /basemap/config.json
 * (composed server-side by overlaysProxy.js). Pure, no imports, so config.js
 * (which the node-side proxy also loads) can use it.
 */

import { withCanopyLow } from './canopyOptions.js';

const URL_PATH =
  /^\/basemap\/overlay\/[a-z0-9][a-z0-9-]{0,31}\/\{z\}\/\{x\}\/\{y\}\.(?:webp|mvt)$/;
const URL_3D = /^\/basemap\/odm3d\/[a-z0-9][a-z0-9-]{0,31}\/tileset\.json$/;
const TEXT = /^[A-Za-z0-9 /&+().,'-]{1,80}$/;
const VECTOR_LAYER_ID = /^[A-Za-z0-9_]{1,40}$/;
const int = (v, lo, hi) =>
  Number.isInteger(v) && v >= lo && v <= hi ? v : null;

function bounds(value) {
  if (!Array.isArray(value) || value.length !== 4) return null;
  if (!value.every((v) => typeof v === 'number' && Number.isFinite(v)))
    return null;
  const [w, s, e, n] = value;
  if (w < -180 || e > 180 || s < -90 || n > 90 || w >= e || s >= n) return null;
  return [w, s, e, n];
}

const finite = (v, lo, hi) =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** A splat build time the proxy passed through: ISO 8601 with an offset (or Z). */
const FINISHED_AT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)$/;
const finishedAt = (v) =>
  typeof v === 'string' && FINISHED_AT.test(v) && Number.isFinite(Date.parse(v))
    ? v
    : null;

/** The `model` block of a 3D layer (composed by overlaysProxy.js). */
function normalizeModel(raw) {
  if (!finite(raw?.groundM, -500, 9000)) return null;
  const options = withCanopyLow(
    (Array.isArray(raw.canopyOptionsFt) ? raw.canopyOptionsFt : [])
      .filter((v) => finite(v, 10, 120))
      .slice(0, 4),
    raw.canopyDefaultFt,
  );
  const def = options.includes(raw.canopyDefaultFt)
    ? raw.canopyDefaultFt
    : null;
  const splat = raw.splat === true;
  const finished = splat ? finishedAt(raw.finishedAt) : null;
  return {
    groundM: raw.groundM,
    heightOffsetM: finite(raw.heightOffsetM, -300, 300) ? raw.heightOffsetM : 0,
    canopyOptionsFt: options,
    canopyDefaultFt: def,
    // A splat has no canopy cut or per-tile opacity; only a literal true
    // survives, so a tampered block cannot switch the controls off by accident.
    ...(splat ? { splat: true } : {}),
    // Splat-only: the build time the panel sorts by, and the publisher's test
    // flag. Both are drop-if-odd, so a tampered block cannot reorder or relabel
    // a layer.
    ...(finished ? { finishedAt: finished } : {}),
    ...(splat && raw.test === true ? { test: true } : {}),
  };
}

/** Missing or broken = {available: false}: no overlay panel is offered. */
export function normalizeOverlays(raw) {
  const layers = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw?.layers) ? raw.layers : []) {
    const id = typeof entry?.id === 'string' ? entry.id : '';
    const kind = entry?.kind;
    const is3d = kind === '3d';
    const format = is3d
      ? '3dtiles'
      : kind === 'raster'
        ? 'webp'
        : kind === 'vector'
          ? 'mvt'
          : '';
    const url =
      typeof entry?.url === 'string' &&
      (is3d ? URL_3D.test(entry.url) : URL_PATH.test(entry.url))
        ? entry.url
        : null;
    const minzoom = int(entry?.minzoom, 0, 22);
    const maxzoom = int(entry?.maxzoom, 0, 22);
    const b = bounds(entry?.bounds);
    if (!id || seen.has(id) || !format || entry.format !== format) continue;
    if (!url) continue;
    if (
      is3d
        ? url !== `/basemap/odm3d/${id}/tileset.json`
        : !url.startsWith(`/basemap/overlay/${id}/`)
    )
      continue;
    if (!is3d && !url.endsWith(`.${format}`)) continue;
    const model = is3d ? normalizeModel(entry.model) : null;
    if (is3d && !model) continue;
    if (minzoom === null || maxzoom === null || maxzoom < minzoom || !b)
      continue;
    seen.add(id);
    const opacity = entry.defaultOpacity;
    layers.push({
      id,
      key: `overlay-${id}`,
      name:
        typeof entry.name === 'string' && TEXT.test(entry.name)
          ? entry.name
          : id,
      kind,
      format,
      url,
      ...(is3d &&
      entry.phoneUrl === `/basemap/odm3d/${id}-phone/tileset.json` &&
      URL_3D.test(entry.phoneUrl)
        ? { phoneUrl: entry.phoneUrl }
        : {}),
      minzoom,
      maxzoom,
      bounds: b,
      defaultOpacity:
        typeof opacity === 'number' && opacity >= 0 && opacity <= 1
          ? opacity
          : 1,
      credit:
        typeof entry.credit === 'string' && TEXT.test(entry.credit)
          ? entry.credit
          : 'Byrd-IT',
      ...(is3d ? { model } : {}),
      vectorLayers:
        kind === 'vector'
          ? (Array.isArray(entry.vectorLayers) ? entry.vectorLayers : [])
              .filter(
                (v) =>
                  VECTOR_LAYER_ID.test(v?.id ?? '') &&
                  int(v?.minzoom, 0, 22) !== null &&
                  int(v?.maxzoom, 0, 22) !== null,
              )
              .map((v) => ({
                id: v.id,
                minzoom: v.minzoom,
                maxzoom: v.maxzoom,
              }))
          : [],
    });
  }
  const available = raw?.available === true && layers.length > 0;
  return { available, layers: available ? layers : [] };
}
