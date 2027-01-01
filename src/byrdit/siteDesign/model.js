/**
 * Site design document model (schema 1): create, normalise, name.
 *
 * Pure: no Cesium, no DOM. Lengths in metres, angles in degrees, and every
 * number that reaches the document has already been clamped to a legal value
 * so the geometry never has to defend itself.
 */
import { wrapLon } from '../dronePlan/geo.js';
import { normalizeUnits, toM } from './units.js';

/** Bumped only when the document shape changes incompatibly. */
export const SCHEMA_VERSION = 1;
export const DESIGN_KIND = 'gev-site-design';

export const MAX_BUILDINGS = 500;
export const MAX_CORNERS = 200;
export const MAX_CAMERAS = 200;
export const MAX_STRING = 120;

export const WALL_HEIGHT_MIN_M = 0.1;
export const WALL_HEIGHT_MAX_M = 1000;
export const GROUND_MIN_M = -1000;
export const GROUND_MAX_M = 10000;

/** A design problem the panel can report. `code` is stable, `message` is not. */
export class DesignError extends Error {
  /**
   * @param {'bad-design'|'newer-schema'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'DesignError';
    this.code = code;
  }
}

const isObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const clamp = (value, min, max) =>
  value < min ? min : value > max ? max : value;

/** A finite number, clamped; `fallback` when the value is not a number at all. */
const num = (value, fallback, min, max) => {
  const n =
    typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
};

/** A finite number or null (an unknown terrain height is not zero). */
const numOrNull = (value, min, max) => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return clamp(n, min, max);
};

/** A trimmed, capped string, or `fallback`. */
const text = (value, fallback = '', max = MAX_STRING) => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, max);
};

const bool = (value, fallback) =>
  typeof value === 'boolean' ? value : fallback;

/**
 * A longitude in [-180, 180], unchanged when it is already in range. The
 * modular form alone re-rounds an in-range value (‑97.7 -> ‑97.6999...), and a
 * design must read back the coordinates it was saved with.
 */
const wrapLonDeg = (lon) => (lon >= -180 && lon <= 180 ? lon : wrapLon(lon));

/** Compass heading normalised into [0, 360). */
export function wrapHeadingDeg(deg) {
  const wrapped = ((deg % 360) + 360) % 360;
  return wrapped === 360 ? 0 : wrapped;
}

/** A brand new, empty, valid design. */
export function emptyDesign(settings) {
  const units = normalizeUnits(settings?.units);
  const version = Number.isSafeInteger(settings?.version)
    ? settings.version
    : 1;
  return {
    schema: SCHEMA_VERSION,
    kind: DESIGN_KIND,
    name: '',
    units,
    anchor: null,
    buildings: [],
    cameras: [],
    view: { coverage: true, bands: true, volumes: true, names: true },
    settingsVersion: version,
  };
}

function readRing(raw) {
  if (!Array.isArray(raw)) return [];
  // A ring over the cap is refused whole: silently truncating it would move
  // walls and report a shape nobody drew.
  if (raw.length > MAX_CORNERS) return [];
  const corners = [];
  for (const corner of raw) {
    if (!isObject(corner)) continue;
    const lon = Number(corner.lon);
    const lat = Number(corner.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const point = { lon: wrapLonDeg(lon), lat: clamp(lat, -90, 90) };
    const previous = corners[corners.length - 1];
    if (
      previous &&
      Math.abs(previous.lon - point.lon) < 1e-9 &&
      Math.abs(previous.lat - point.lat) < 1e-9
    )
      continue;
    corners.push(point);
  }
  // An open ring: the last corner must not repeat the first one.
  while (corners.length > 1) {
    const first = corners[0];
    const last = corners[corners.length - 1];
    if (
      Math.abs(first.lon - last.lon) < 1e-9 &&
      Math.abs(first.lat - last.lat) < 1e-9
    )
      corners.pop();
    else break;
  }
  return corners.length >= 3 ? corners : [];
}

function readBuilding(raw, index, settings) {
  if (!isObject(raw)) return null;
  const ring = readRing(raw.ring);
  if (!ring.length) return null;
  const defaults = settings.buildingDefaults;
  const wallTypes = Array.isArray(defaults.wallTypes) ? defaults.wallTypes : [];
  const defaultWallType = wallTypes.includes(defaults.wallType)
    ? defaults.wallType
    : (wallTypes[0] ?? 'Metal');
  const wallType = text(raw.wallType, defaultWallType, 40);
  const origin = raw.origin === 'pulled' ? 'pulled' : 'drawn';
  return {
    id: text(raw.id, `b${index + 1}`, 60) || `b${index + 1}`,
    ring,
    wallHeightM: num(
      raw.wallHeightM,
      toM(defaults.wallHeightFt, 'ft'),
      WALL_HEIGHT_MIN_M,
      WALL_HEIGHT_MAX_M,
    ),
    sourceHeightM: numOrNull(
      raw.sourceHeightM,
      WALL_HEIGHT_MIN_M,
      WALL_HEIGHT_MAX_M,
    ),
    heightMethod:
      raw.heightMethod === null || raw.heightMethod === undefined
        ? null
        : text(raw.heightMethod, null, 40),
    wallType: wallTypes.includes(wallType) ? wallType : defaultWallType,
    origin,
    sourceId:
      raw.sourceId === null || raw.sourceId === undefined
        ? null
        : text(raw.sourceId, null, MAX_STRING),
    groundM: numOrNull(raw.groundM, GROUND_MIN_M, GROUND_MAX_M),
  };
}

function readCamera(raw, index, settings) {
  if (!isObject(raw)) return null;
  const lon = Number(raw.lon);
  const lat = Number(raw.lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const limits = settings.cameraLimits;
  const defaults = settings.cameraDefaults;
  const minMountM = toM(limits.minMountHeightFt, 'ft');
  const maxMountM = toM(limits.maxMountHeightFt, 'ft');
  const model = text(raw.model, defaults.model, 64) || defaults.model;
  return {
    id: text(raw.id, `c${index + 1}`, 60) || `c${index + 1}`,
    model,
    name: text(raw.name, model, MAX_STRING) || model,
    lon: wrapLonDeg(lon),
    lat: clamp(lat, -90, 90),
    mountHeightM: num(
      raw.mountHeightM,
      toM(defaults.mountHeightFt, 'ft'),
      minMountM,
      maxMountM,
    ),
    headingDeg: wrapHeadingDeg(num(raw.headingDeg, 0, -1e6, 1e6)),
    tiltDeg: num(
      raw.tiltDeg,
      defaults.tiltDeg,
      limits.minTiltDeg,
      limits.maxTiltDeg,
    ),
    zoom: num(raw.zoom, 0, 0, 1),
    groundM: numOrNull(raw.groundM, GROUND_MIN_M, GROUND_MAX_M),
  };
}

/**
 * Makes the ids in one list unique in place: the first entry keeps the id and
 * a later duplicate becomes `<id>-2`, `<id>-3`, ... skipping any form another
 * entry in the list already owns, so the result does not depend on order.
 */
function assignUniqueIds(items) {
  const taken = new Set(items.map((item) => item.id));
  const used = new Set();
  for (const item of items) {
    let id = item.id;
    if (used.has(id)) {
      for (let n = 2; ; n += 1) {
        const suffix = `-${n}`;
        const candidate = `${id.slice(0, 60 - suffix.length)}${suffix}`;
        if (taken.has(candidate) || used.has(candidate)) continue;
        id = candidate;
        break;
      }
    }
    used.add(id);
    taken.add(id);
    item.id = id;
  }
  return items;
}

/**
 * A normalised copy of `raw`. Bad numbers are clamped, unknown keys dropped,
 * entries that cannot be placed (no ring, no coordinates) dropped. A design
 * that cannot be read at all throws; nothing here repairs a hostile document.
 * @param {unknown} raw
 * @param {object} settings a validated settings object
 */
export function readDesign(raw, settings) {
  if (!isObject(raw))
    throw new DesignError('bad-design', 'design: not an object');
  if (!isObject(settings)) throw new Error('readDesign: settings are required');

  if (raw.schema !== undefined && raw.schema !== null) {
    if (!Number.isSafeInteger(raw.schema) || raw.schema < 1)
      throw new DesignError(
        'bad-design',
        'design: schema must be a positive integer',
      );
    if (raw.schema > SCHEMA_VERSION)
      throw new DesignError(
        'newer-schema',
        `design: schema ${raw.schema} is newer than this build (${SCHEMA_VERSION})`,
      );
  }
  if (raw.kind !== undefined && raw.kind !== DESIGN_KIND)
    throw new DesignError(
      'bad-design',
      `design: kind must be "${DESIGN_KIND}"`,
    );

  const design = emptyDesign(settings);
  design.name = text(raw.name, '', MAX_STRING);
  design.units = normalizeUnits(raw.units ?? settings.units);

  if (isObject(raw.anchor)) {
    const lon = Number(raw.anchor.lon);
    const lat = Number(raw.anchor.lat);
    if (Number.isFinite(lon) && Number.isFinite(lat))
      design.anchor = { lon: wrapLonDeg(lon), lat: clamp(lat, -90, 90) };
  }

  const buildings = Array.isArray(raw.buildings)
    ? raw.buildings.slice(0, MAX_BUILDINGS)
    : [];
  for (const entry of buildings) {
    const building = readBuilding(entry, design.buildings.length, settings);
    if (building) design.buildings.push(building);
  }
  // Two ids the same make one building unreachable, so the duplicates move
  // in a deterministic order instead of silently overwriting each other.
  assignUniqueIds(design.buildings);

  const cameras = Array.isArray(raw.cameras)
    ? raw.cameras.slice(0, MAX_CAMERAS)
    : [];
  for (const entry of cameras) {
    const camera = readCamera(entry, design.cameras.length, settings);
    if (camera) design.cameras.push(camera);
  }
  assignUniqueIds(design.cameras);

  if (isObject(raw.view)) {
    design.view = {
      coverage: bool(raw.view.coverage, design.view.coverage),
      bands: bool(raw.view.bands, design.view.bands),
      volumes: bool(raw.view.volumes, design.view.volumes),
      names: bool(raw.view.names, design.view.names),
    };
  }

  const version = Number(raw.settingsVersion);
  if (Number.isSafeInteger(version) && version >= 1)
    design.settingsVersion = version;

  return design;
}

const escapeRe = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The next free `<prefix><n>` id in a list of `{ id }`. */
export function nextId(list, prefix) {
  const re = new RegExp(`^${escapeRe(prefix)}(\\d+)$`);
  let max = 0;
  for (const item of Array.isArray(list) ? list : []) {
    const id = typeof item?.id === 'string' ? item.id : '';
    const match = re.exec(id);
    if (!match) continue;
    const n = Number(match[1]);
    if (Number.isSafeInteger(n) && n > max) max = n;
  }
  return `${prefix}${max + 1}`;
}

/** `G5 Bullet`, then `G5 Bullet 2`, `G5 Bullet 3`: the first name not in use. */
export function nextCameraName(design, modelName) {
  const base = text(modelName, 'Camera', 80) || 'Camera';
  const used = new Set(
    (Array.isArray(design?.cameras) ? design.cameras : [])
      .map((camera) => text(camera?.name, '', MAX_STRING))
      .filter(Boolean),
  );
  if (!used.has(base)) return base;
  for (let n = 2; n < 10000; n += 1) {
    const name = `${base} ${n}`;
    if (!used.has(name)) return name;
  }
  return `${base} ${used.size + 1}`;
}
