// Byrd-IT site design: 'pull buildings here' from OUR buildings tiles.
//
// The browser never talks to the buildings edge: it asks this module for the
// footprints inside a small lon/lat box and gets plain rings back. Three
// pieces, in order:
//
//   1. the edge's /config.json names a buildings version and its tileset;
//      the root tileset names the implementation (<impl>) the tiles live
//      under, and the tiles are Web Mercator XYZ glb at zoom 12, 13 and 14;
//   2. each tile is a 3D Tiles glb: EXT_meshopt_compression buffers, an
//      EXT_structural_metadata property table (height, ground_elev,
//      height_method, gers_id, name) and a node matrix that takes the mesh's
//      local metres to ECEF;
//   3. walls are vertical quads and there is no bottom face, so a building's
//      footprint is the network of triangle edges whose BOTH ends sit at the
//      feature's lowest ellipsoid height. Chain those edges into closed rings,
//      keep the ones with real area, drop rings inside another ring (holes).
//
// ADD refinement: a building sits in exactly one level, and features are
// chosen per tile by centroid, so the same building can only arrive twice
// from a level/tile overlap; gers_id settles that.
//
// No upstream URL, base name or file path ever reaches a caller: every failure
// is `buildings-unavailable` and the log line carries a class, not a target.

// meshoptimizer is a big wasm decoder and it is only needed by a tile that
// actually uses EXT_meshopt_compression, so it is imported lazily inside the
// decode path: with the feature flag off nothing here is ever called, and the
// module is never loaded. A static import would load it on every boot.
let meshoptModule = null;

/** The shared MeshoptDecoder, loaded on first use. */
async function loadMeshopt() {
  if (!meshoptModule) {
    const loaded = await import('meshoptimizer');
    meshoptModule = loaded.MeshoptDecoder;
  }
  await meshoptModule.ready;
  return meshoptModule;
}

/** Comma list of buildings edge bases (P5/P6), tried in order. */
export const BUILDINGS_URLS_ENV = 'GEV_BASEMAP_BUILDINGS_URLS';
/** Our buildings tiles are built at these zooms (ADD refinement). */
export const TILE_LEVELS = Object.freeze([12, 13, 14]);
/** Metres in a degree of latitude: the pull area is measured on this. */
import { maxBoxSpanDeg } from '../../../src/byrdit/siteDesign/units.js';

const M_PER_DEG_LAT = 110540;
/** Feet in a metre. */
const FT_TO_M = 0.3048;
/** Float slack on the pull box: a degrees conversion never refuses the edge. */
const SPAN_TOLERANCE_DEG = 1e-6;
/** The pull area when the settings say nothing (server DEFAULT_SERVER_LIMITS). */
export const DEFAULT_MAX_SPAN_FT = 2000;
/**
 * One box side, degrees, from the settings' `pull.maxSpanFt`. A site is a few
 * streets, not a county: the limit is the owner's, converted here so the
 * setting is feet on one latitude and degrees on the wire.
 * @param {number} [maxSpanFt]
 */
export function maxBoxDegrees(maxSpanFt = DEFAULT_MAX_SPAN_FT) {
  const feet =
    Number.isFinite(maxSpanFt) && maxSpanFt > 0
      ? maxSpanFt
      : DEFAULT_MAX_SPAN_FT;
  return (feet * FT_TO_M) / M_PER_DEG_LAT;
}
/** The default pull area in degrees (kept for the map's own callers). */
export const MAX_BOX_DEGREES = maxBoxDegrees(DEFAULT_MAX_SPAN_FT);
/** Tiles per level; 0.02 degrees needs at most 2x2, so this is a guard. */
export const MAX_TILES_PER_LEVEL = 16;
/** A whole pull (metadata + every tile) must finish inside this. */
export const PULL_BUDGET_MS = 15_000;
/** One tile response; an oversize body is refused rather than truncated. */
export const MAX_TILE_BYTES = 16 * 1024 * 1024;
/** Upstream metadata (config.json, root tileset.json), reused briefly. */
export const METADATA_TTL_MS = 60_000;
/** Buildings returned by one pull unless the settings say otherwise. */
export const MAX_PULL_BUILDINGS = 200;
/**
 * A meshopt buffer view may not claim more than this many times the tile cap:
 * `count * byteStride` is the allocation the decoder would make, and a hostile
 * tile can put any number in it.
 */
const MESHOPT_ALLOC_FACTOR = 4;
/**
 * The `server` settings block's defaults. Every one of them is a setting
 * (config/byrdit/site-design/settings.json) read per pull, so these are only
 * what applies when nothing overrides them.
 */
export const DEFAULT_SERVER_LIMITS = Object.freeze({
  maxTileBytes: MAX_TILE_BYTES,
  pullBudgetMs: PULL_BUDGET_MS,
  tileLevels: TILE_LEVELS,
  maxPullBuildings: MAX_PULL_BUILDINGS,
  maxTilesPerLevel: MAX_TILES_PER_LEVEL,
});

/** Vertices this close to a feature's lowest height are part of its base. */
const BASE_TOLERANCE_M = 0.3;
/** A ring corner this close to the line between its neighbours is noise. */
const COLLINEAR_TOLERANCE_M = 0.05;
/** Smaller rings are a tree, a shed wall or noise, not a building. */
const MIN_RING_AREA_M2 = 4;
/** The site design's own building ring limit (docs/byrdit-site-design.md). */
const MAX_RING_CORNERS = 200;
/** In-flight tile requests. */
const TILE_CONCURRENCY = 4;

/** The version/impl names the buildings edge uses (basemap/proxy.js NAME). */
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** The implementation segment of a buildings route. */
const IMPL = /^[A-Za-z0-9._-]{1,32}$/;

export class BuildingsError extends Error {
  /**
   * @param {string} code `bad-box`, `area-too-large` or `buildings-unavailable`
   * @param {string} message caller-safe text (no upstream, no path)
   * @param {number} [status]
   */
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'BuildingsError';
    this.code = code;
    this.status = status;
  }
}

/**
 * The configured edge bases: comma list, absolute http(s) URLs only.
 * A base with userinfo (`https://user:secret@host`) is refused outright and
 * the refusal is logged generically: the URL is never printed, by this module
 * or by a caller, because the credential would be in the log line.
 * @param {Record<string, string|undefined>} [env]
 * @param {{ log?: (...args: unknown[]) => void }} [options]
 */
export function buildingsBaseUrls(env = process.env, { log = () => {} } = {}) {
  return String(env?.[BUILDINGS_URLS_ENV] ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      try {
        const url = new URL(part);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        if (url.username || url.password) {
          // No target, no credential: which edge it was is the only secret.
          log(
            '[site-design] a buildings edge URL with credentials was refused',
          );
          return null;
        }
        // The path is ours to build: a base with a query or a fragment would
        // end up spliced into the middle of an upstream URL.
        return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * The pull box from a query: all four sides, in range, west<east, south<north,
 * no side over the settings' `pull.maxSpanFt` (converted to degrees of
 * latitude). Wrapping boxes are refused rather than guessed at.
 * @param {URLSearchParams} search
 * @param {{ maxSpanFt?: number }} [options]
 * @returns {{ west: number, south: number, east: number, north: number }}
 */
export function parsePullBox(search, { maxSpanFt = DEFAULT_MAX_SPAN_FT } = {}) {
  const read = (key, lo, hi) => {
    const raw = search?.get?.(key);
    if (raw === null || raw === undefined || raw === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= lo && value <= hi ? value : null;
  };
  const west = read('west', -180, 180);
  const east = read('east', -180, 180);
  const south = read('south', -85.051129, 85.051129);
  const north = read('north', -85.051129, 85.051129);
  if (west === null || east === null || south === null || north === null) {
    throw new BuildingsError(
      'bad-box',
      'Give west, south, east and north in degrees',
    );
  }
  if (!(west < east) || !(south < north)) {
    throw new BuildingsError('bad-box', 'The box is empty or wrapped');
  }
  const feet =
    Number.isFinite(maxSpanFt) && maxSpanFt > 0
      ? maxSpanFt
      : DEFAULT_MAX_SPAN_FT;
  const limit = maxBoxSpanDeg(feet, (south + north) / 2);
  if (
    east - west > limit.lon + SPAN_TOLERANCE_DEG ||
    north - south > limit.lat + SPAN_TOLERANCE_DEG
  ) {
    throw new BuildingsError(
      'area-too-large',
      `Pull a smaller area: ${Math.round(
        Number.isFinite(maxSpanFt) ? maxSpanFt : DEFAULT_MAX_SPAN_FT,
      )} ft a side at most`,
    );
  }
  return { west, south, east, north };
}

/* ------------------------------------------------------------------ tiles */

/** Web Mercator XYZ tile column that holds a longitude at a zoom. */
function tileX(lon, zoom) {
  const n = 2 ** zoom;
  return Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
}

/** Web Mercator XYZ tile row that holds a latitude at a zoom (y grows south). */
function tileY(lat, zoom) {
  const n = 2 ** zoom;
  const rad =
    (Math.min(85.05112878, Math.max(-85.05112878, lat)) * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n,
  );
  return Math.min(n - 1, Math.max(0, y));
}

/**
 * The tiles of one zoom that cover a box, or null when that would take more
 * than `maxTiles` (the caller then skips the level rather than hammering the
 * edge). The cap is the settings' `server.maxTilesPerLevel`.
 * @param {{west: number, south: number, east: number, north: number}} box
 * @param {number} zoom
 * @param {number} [maxTiles]
 * @returns {Array<{ zoom: number, x: number, y: number }>|null}
 */
export function coverTiles(box, zoom, maxTiles = MAX_TILES_PER_LEVEL) {
  const cap =
    Number.isFinite(maxTiles) && maxTiles > 0
      ? Math.floor(maxTiles)
      : MAX_TILES_PER_LEVEL;
  const x0 = tileX(box.west, zoom);
  const x1 = tileX(box.east, zoom);
  const y0 = tileY(box.north, zoom);
  const y1 = tileY(box.south, zoom);
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > cap) return null;
  const out = [];
  for (let x = x0; x <= x1; x += 1) {
    for (let y = y0; y <= y1; y += 1) out.push({ zoom, x, y });
  }
  return out;
}

/* -------------------------------------------------------------------- glb */

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const ARRAY_TYPES = Object.freeze({
  INT8: Int8Array,
  UNSIGNED_BYTE: Uint8Array,
  SHORT: Int16Array,
  UNSIGNED_SHORT: Uint16Array,
  INT: Int32Array,
  UNSIGNED_INT: Uint32Array,
  FLOAT32: Float32Array,
  FLOAT64: Float64Array,
});
const GLTF_ARRAY_TYPES = Object.freeze({
  5120: Int8Array,
  5121: Uint8Array,
  5122: Int16Array,
  5123: Uint16Array,
  5125: Uint32Array,
  5126: Float32Array,
});
const GETTERS = Object.freeze({
  Int8Array: (view, at) => view.getInt8(at),
  Uint8Array: (view, at) => view.getUint8(at),
  Int16Array: (view, at) => view.getInt16(at, true),
  Uint16Array: (view, at) => view.getUint16(at, true),
  Int32Array: (view, at) => view.getInt32(at, true),
  Uint32Array: (view, at) => view.getUint32(at, true),
  Float32Array: (view, at) => view.getFloat32(at, true),
  Float64Array: (view, at) => view.getFloat64(at, true),
});

/**
 * A glb's JSON and BIN chunks. Anything but a glb v2 container throws (the
 * caller turns that into `buildings-unavailable`).
 * @param {Uint8Array|ArrayBuffer|Buffer} input
 */
export function parseGlb(input) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : new Uint8Array(input ?? new ArrayBuffer(0));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error('not a glb');
  }
  const total = Math.min(view.getUint32(8, true), bytes.byteLength);
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= total) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > total) throw new Error('truncated glb chunk');
    if (type === CHUNK_JSON) {
      json = JSON.parse(
        new TextDecoder().decode(bytes.subarray(start, start + length)),
      );
    } else if (type === CHUNK_BIN) {
      bin = bytes.subarray(start, start + length);
    }
    offset = start + length;
  }
  if (!json) throw new Error('glb without a JSON chunk');
  return { gltf: json, bin };
}

/** Copy one element array out of a byte range, honouring a stride. */
function readElements(bytes, { offset = 0, count, components, array, stride }) {
  const get = GETTERS[array.name];
  if (!get) throw new Error('unsupported component type');
  const size = array.BYTES_PER_ELEMENT;
  const step =
    stride && stride >= components * size ? stride : components * size;
  const end = offset + (count - 1) * step + components * size;
  if (count > 0 && end > bytes.byteLength)
    throw new Error('buffer view too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new array(count * components);
  for (let i = 0; i < count; i += 1) {
    for (let c = 0; c < components; c += 1) {
      out[i * components + c] = get(view, offset + i * step + c * size);
    }
  }
  return out;
}

/**
 * A reader over one glb's buffer views and accessors: plain buffer views and
 * EXT_meshopt_compression alike, with or without a byteStride.
 * `maxBytes` (the settings' `server.maxTileBytes`) bounds the one allocation a
 * tile can ask for: a compressed view that claims more is refused before the
 * array is created, because `count * byteStride` comes straight from the file,
 * and the total of every compressed view in the tile is held to the same cap.
 * @param {object} gltf
 * @param {Uint8Array|Buffer|null} bin
 * @param {{ maxBytes?: number }} [options]
 */
export function createGlbReader(gltf, bin, { maxBytes = MAX_TILE_BYTES } = {}) {
  const cache = new Map();
  const allocationCap =
    (Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_TILE_BYTES) *
    MESHOPT_ALLOC_FACTOR;
  // Running total for this tile: the cap is per tile, not per view, so a tile
  // of many small views cannot allocate the cap over and over.
  let allocated = 0;

  async function meshopt() {
    return loadMeshopt();
  }

  async function view(index) {
    if (cache.has(index)) return cache.get(index);
    const entry = gltf.bufferViews?.[index];
    if (!entry) throw new Error('missing buffer view');
    let bytes;
    let stride = entry.byteStride ?? 0;
    const compressed = entry.extensions?.EXT_meshopt_compression;
    if (compressed) {
      const count = compressed.count;
      const byteStride = compressed.byteStride;
      if (!Number.isSafeInteger(count) || count < 0)
        throw new Error('bad meshopt count');
      if (!Number.isSafeInteger(byteStride) || byteStride < 0)
        throw new Error('bad meshopt byteStride');
      // Both range fields are integers from the file: an undefined byteLength
      // would make `end` NaN, pass the range check and take the rest of the
      // buffer.
      const start = compressed.byteOffset;
      const length = compressed.byteLength;
      if (!Number.isSafeInteger(start) || start < 0)
        throw new Error('bad meshopt byteOffset');
      if (!Number.isSafeInteger(length) || length < 0)
        throw new Error('bad meshopt byteLength');
      // Checked BEFORE the allocation: an absurd count*byteStride in a small
      // tile must not become a multi-gigabyte Uint8Array on our heap, and the
      // running total bounds the whole tile, not just this view.
      const size = count * byteStride;
      if (allocated + size > allocationCap)
        throw new Error('meshopt view too large');
      const decoder = await meshopt();
      const end = start + length;
      if (!bin || end > bin.byteLength)
        throw new Error('buffer view out of range');
      allocated += size;
      const out = new Uint8Array(size);
      decoder.decodeGltfBuffer(
        out,
        count,
        byteStride,
        new Uint8Array(bin.buffer, bin.byteOffset + start, length),
        compressed.mode,
        compressed.filter,
      );
      bytes = out;
      stride = byteStride;
    } else {
      const start = entry.byteOffset ?? 0;
      if (!Number.isSafeInteger(start) || start < 0)
        throw new Error('bad buffer view byteOffset');
      if (!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0)
        throw new Error('bad buffer view byteLength');
      const end = start + entry.byteLength;
      if (!bin || end > bin.byteLength)
        throw new Error('buffer view out of range');
      bytes = bin.subarray(start, end);
    }
    const result = { bytes, stride };
    cache.set(index, result);
    return result;
  }

  return {
    /** One accessor as a flat typed array. */
    async accessor(index) {
      const accessor = gltf.accessors?.[index];
      if (!accessor) throw new Error('missing accessor');
      const array = GLTF_ARRAY_TYPES[accessor.componentType];
      if (!array) throw new Error('unsupported accessor component type');
      const components = COMPONENTS[accessor.type] ?? 1;
      const { bytes, stride } = await view(accessor.bufferView);
      return readElements(bytes, {
        offset: accessor.byteOffset ?? 0,
        count: accessor.count ?? 0,
        components,
        array,
        stride,
      });
    },
    /** One buffer view from its first byte, as a flat typed array. */
    async values(index, Type, count, components = 1) {
      const { bytes, stride } = await view(index);
      return readElements(bytes, {
        offset: 0,
        count,
        components,
        array: Type,
        stride: stride || 0,
      });
    },
    /** A buffer view's raw bytes (string character pools). */
    async bytes(index) {
      return (await view(index)).bytes;
    },
  };
}

/* --------------------------------------------------------------- geometry */

const A = 6378137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const M_PER_DEG_LON = 111320;

/**
 * ECEF -> WGS84 geodetic (the iterative form Cesium, and our fixture script,
 * use; accurate to well under a millimetre at building heights).
 * @param {number} ex
 * @param {number} ey
 * @param {number} ez
 */
export function ecefToGeodetic(ex, ey, ez) {
  const p = Math.hypot(ex, ey);
  let lat = Math.atan2(ez, p * (1 - E2));
  let h = 0;
  for (let i = 0; i < 10; i += 1) {
    const s = Math.sin(lat);
    const n = A / Math.sqrt(1 - E2 * s * s);
    h = p / Math.cos(lat) - n;
    lat = Math.atan2(ez, p * (1 - (E2 * n) / (n + h)));
  }
  return {
    lon: (Math.atan2(ey, ex) * 180) / Math.PI,
    lat: (lat * 180) / Math.PI,
    h,
  };
}

/** Column-major 4x4 multiply (glTF matrices). */
function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

/** A node's own matrix: its `matrix`, else translation*rotation*scale. */
export function nodeMatrix(node) {
  if (Array.isArray(node?.matrix) && node.matrix.length === 16) {
    return node.matrix.slice();
  }
  const [tx, ty, tz] = node?.translation ?? [0, 0, 0];
  const [qx, qy, qz, qw] = node?.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node?.scale ?? [1, 1, 1];
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
  return [
    (1 - (yy + zz)) * sx,
    (xy + wz) * sx,
    (xz - wy) * sx,
    0,
    (xy - wz) * sy,
    (1 - (xx + zz)) * sy,
    (yz + wx) * sy,
    0,
    (xz + wy) * sz,
    (yz - wx) * sz,
    (1 - (xx + yy)) * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ];
}

/** World matrix per mesh, walking the scene graph. */
function meshMatrices(gltf) {
  const nodes = gltf.nodes ?? [];
  const out = new Map();
  const seen = new Set();
  const visit = (index, parent) => {
    const node = nodes[index];
    if (!node || seen.has(index)) return;
    seen.add(index);
    const world = multiply(parent ?? nodeMatrix(null), nodeMatrix(node));
    if (Number.isInteger(node.mesh)) {
      const list = out.get(node.mesh) ?? [];
      list.push(world);
      out.set(node.mesh, list);
    }
    for (const child of node.children ?? []) visit(child, world);
  };
  if (gltf.scenes?.length) {
    for (const scene of gltf.scenes)
      for (const n of scene.nodes ?? []) visit(n, null);
  } else {
    const children = new Set(
      nodes.flatMap((node) => (node.children ?? []).map(Number)),
    );
    nodes.forEach((node, index) => {
      if (!children.has(index)) visit(index, null);
    });
  }
  if (!out.size) {
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (let i = 0; i < (gltf.meshes?.length ?? 0); i += 1)
      out.set(i, [identity]);
  }
  return out;
}

/** Mesh-local -> geodetic, through the node matrix and the glTF axis swap. */
function localToGeodetic(m, x, y, z) {
  // glTF is Y-up; ECEF is Z-up. (X, -Z, Y) is the swap the tiles are built with.
  const X = m[0] * x + m[4] * y + m[8] * z + m[12];
  const Y = m[1] * x + m[5] * y + m[9] * z + m[13];
  const Z = m[2] * x + m[6] * y + m[10] * z + m[14];
  return ecefToGeodetic(X, -Z, Y);
}

/** The attribute holding each vertex's property-table row. */
function featureIdAttribute(gltf, primitive) {
  const declared = primitive?.extensions?.EXT_mesh_features?.featureIds?.[0];
  if (
    declared?.attribute &&
    primitive.attributes?.[declared.attribute] !== undefined
  ) {
    return primitive.attributes[declared.attribute];
  }
  for (const [name, index] of Object.entries(primitive?.attributes ?? {})) {
    if (/^_FEATURE_ID_\d+$/.test(name)) return index;
  }
  return null;
}

/** Ring area in square metres, in a local frame at the ring. */
function ringArea(ring) {
  if (ring.length < 3) return 0;
  const lat0 = ring[0].lat;
  const kx = M_PER_DEG_LON * Math.cos((lat0 * Math.PI) / 180);
  let sum = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += (a.lon - ring[0].lon) * kx * ((b.lat - lat0) * M_PER_DEG_LAT);
    sum -= (b.lon - ring[0].lon) * kx * ((a.lat - lat0) * M_PER_DEG_LAT);
  }
  return Math.abs(sum) / 2;
}

/** Distance in metres from p to the line through a and b. */
function offLine(p, a, b) {
  const lat0 = p.lat;
  const kx = M_PER_DEG_LON * Math.cos((lat0 * Math.PI) / 180);
  const ax = (a.lon - p.lon) * kx;
  const ay = (a.lat - p.lat) * M_PER_DEG_LAT;
  const bx = (b.lon - p.lon) * kx;
  const by = (b.lat - p.lat) * M_PER_DEG_LAT;
  const length = Math.hypot(bx - ax, by - ay);
  if (!length) return Math.hypot(ax, ay);
  return Math.abs(ax * (by - ay) - ay * (bx - ax)) / length;
}

/** Ray casting in the ring's own lon/lat plane. */
function pointInRing(point, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (
      a.lat > point.lat !== b.lat > point.lat &&
      point.lon <
        ((b.lon - a.lon) * (point.lat - a.lat)) / (b.lat - a.lat) + a.lon
    ) {
      inside = !inside;
    }
  }
  return inside;
}

/** Drop corners that sit on the line between their neighbours. */
export function dropCollinear(ring) {
  let out = ring;
  let changed = true;
  while (changed && out.length > 3) {
    changed = false;
    const next = [];
    for (let i = 0; i < out.length; i += 1) {
      const prev = out[(i + out.length - 1) % out.length];
      const here = out[i];
      const after = out[(i + 1) % out.length];
      if (offLine(here, prev, after) < COLLINEAR_TOLERANCE_M) {
        changed = true;
        continue;
      }
      next.push(here);
    }
    if (next.length >= 3) out = next;
    else break;
  }
  return out;
}

/** At most MAX_RING_CORNERS corners, evenly spaced, order kept. */
function capRing(ring) {
  if (ring.length <= MAX_RING_CORNERS) return ring;
  const step = Math.ceil(ring.length / MAX_RING_CORNERS);
  const out = [];
  for (let i = 0; i < ring.length; i += step) out.push(ring[i]);
  return out;
}

/**
 * Chain welded base edges into closed rings. A dangling chain is dropped: a
 * footprint that does not close is a wall we cannot read, not a building.
 * @param {Map<string, {lon: number, lat: number}>} points
 * @param {Array<[string, string]>} edges
 */
function chainRings(points, edges) {
  const adjacency = new Map();
  for (const [a, b] of edges) {
    if (!adjacency.has(a)) adjacency.set(a, []);
    if (!adjacency.has(b)) adjacency.set(b, []);
    adjacency.get(a).push(b);
    adjacency.get(b).push(a);
  }
  const used = new Set();
  const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const rings = [];
  for (const [a, b] of edges) {
    if (used.has(key(a, b))) continue;
    const ring = [a];
    used.add(key(a, b));
    let current = b;
    let guard = edges.length + 2;
    while (guard-- > 0) {
      if (current === a) break;
      ring.push(current);
      const neighbours = adjacency.get(current) ?? [];
      let next = null;
      for (const candidate of neighbours) {
        if (used.has(key(current, candidate))) continue;
        next = candidate;
        break;
      }
      if (next === null) {
        ring.length = 0;
        break;
      }
      used.add(key(current, next));
      current = next;
    }
    if (current !== a || ring.length < 3) continue;
    const corners = ring.map((id) => points.get(id)).filter(Boolean);
    if (corners.length >= 3) rings.push(corners);
  }
  return rings;
}

/**
 * The outlines of one feature's base: closed base-edge rings with real area,
 * holes dropped, collinear corners removed, at most 200 corners each.
 * @param {Map<string, {lon: number, lat: number}>} points
 * @param {Array<[string, string]>} edges
 * @returns {Array<Array<{lon: number, lat: number}>>}
 */
export function footprintsFromEdges(points, edges) {
  const cleaned = [];
  for (const raw of chainRings(points, edges)) {
    const ring = dropCollinear(raw);
    if (ring.length < 3) continue;
    if (ringArea(ring) < MIN_RING_AREA_M2) continue;
    cleaned.push(capRing(ring));
  }
  // Holes: a ring lying inside another ring of the same feature is not an
  // outline (Overture keeps an inner courtyard as its own wall ring).
  const outlines = cleaned.filter(
    (ring, i) =>
      !cleaned.some(
        (other, j) =>
          j !== i &&
          ringArea(other) > ringArea(ring) &&
          pointInRing(ring[0], other),
      ),
  );
  return outlines;
}

/**
 * Every feature of one glb as a building: its metadata plus its largest
 * outline ring, ready for the pull response.
 * @param {Uint8Array|ArrayBuffer|Buffer} buffer
 * @param {{ maxBytes?: number }} [options] the settings' `server.maxTileBytes`
 * @returns {Promise<Array<{ ring: Array<{lon: number, lat: number}>, areaM2: number,
 *   heightM: number|null, heightMethod: string|null, sourceId: string|null,
 *   groundElevM: number|null, name: string|null }>>}
 */
export async function decodeBuildingsTile(buffer, { maxBytes } = {}) {
  const { gltf, bin } = parseGlb(buffer);
  const reader = createGlbReader(gltf, bin, { maxBytes });

  // EXT_structural_metadata: one property table, one row per feature.
  const metadata = gltf.extensions?.EXT_structural_metadata;
  const table = metadata?.propertyTables?.[0];
  const schema = metadata?.schema?.classes?.[table?.class]?.properties ?? {};
  const properties = table?.properties ?? {};
  // No table means no metadata (a tile of bare geometry): the footprints still
  // decode, every outline ring is its own building, and each reports null
  // height, method, id and name.
  const featureCount = Number.isInteger(table?.count) ? table.count : 0;

  const numeric = async (name) => {
    const definition = properties[name];
    if (!definition) return null;
    const array =
      ARRAY_TYPES[schema[name]?.componentType ?? 'FLOAT32'] ?? Float32Array;
    const values = await reader.values(
      definition.values,
      array,
      featureCount,
      1,
    );
    const scale = Number.isFinite(definition.scale) ? definition.scale : 1;
    const offset = Number.isFinite(definition.offset) ? definition.offset : 0;
    const out = new Float64Array(values.length);
    for (let i = 0; i < values.length; i += 1)
      out[i] = values[i] * scale + offset;
    return out;
  };

  const strings = async (name) => {
    const definition = properties[name];
    if (!definition) return [];
    const offsets =
      definition.stringOffsets === undefined
        ? null
        : (ARRAY_TYPES[
            schema[name]?.stringOffsetType ??
              definition.stringOffsetType ??
              'UNSIGNED_INT'
          ] ?? Uint32Array);
    if (offsets === null) return [];
    const chars = await reader.bytes(definition.values);
    const index = await reader.values(
      definition.stringOffsets,
      offsets,
      featureCount + 1,
      1,
    );
    const decoder = new TextDecoder();
    const out = [];
    for (let i = 0; i < featureCount; i += 1) {
      const from = index[i];
      const to = index[i + 1];
      out.push(
        from === undefined || to === undefined || to < from || to > chars.length
          ? null
          : decoder.decode(chars.subarray(from, to)),
      );
    }
    return out;
  };

  const heights = await numeric('height');
  const methods = await strings('height_method');
  const names = await strings('name');
  const gersIds = await strings('gers_id');

  const matrices = meshMatrices(gltf);
  const lowest = new Map();
  /** @type {Map<number, { points: Map<string, {lon: number, lat: number}>, edges: Array<[string,string]> }>} */
  const bases = new Map();

  const base = (feature) => {
    let entry = bases.get(feature);
    if (!entry) {
      entry = { points: new Map(), edges: [] };
      bases.set(feature, entry);
    }
    return entry;
  };

  // Pass 1: every vertex to lon/lat/height, and each feature's lowest height.
  // The base is only known once ALL of a feature's vertices are read (its
  // floor is the lowest one), so the edges cannot be picked in the same pass.
  /** @type {Array<{ geo: object, ids: any, indices: any, count: number }>} */
  const primitives = [];
  for (
    let meshIndex = 0;
    meshIndex < (gltf.meshes?.length ?? 0);
    meshIndex += 1
  ) {
    const mesh = gltf.meshes[meshIndex];
    const worlds = matrices.get(meshIndex) ?? [nodeMatrix(null)];
    for (const primitive of mesh.primitives ?? []) {
      if (primitive.attributes?.POSITION === undefined) continue;
      const positions = await reader.accessor(primitive.attributes.POSITION);
      const attribute = featureIdAttribute(gltf, primitive);
      const ids = attribute === null ? null : await reader.accessor(attribute);
      const indices =
        primitive.indices === undefined
          ? null
          : await reader.accessor(primitive.indices);
      const count = positions.length / 3;
      const world = worlds[0];
      const geo = {
        lon: new Float64Array(count),
        lat: new Float64Array(count),
        h: new Float64Array(count),
      };
      for (let v = 0; v < count; v += 1) {
        const point = localToGeodetic(
          world,
          positions[3 * v],
          positions[3 * v + 1],
          positions[3 * v + 2],
        );
        geo.lon[v] = point.lon;
        geo.lat[v] = point.lat;
        geo.h[v] = point.h;
        const feature = ids === null ? 0 : Number(ids[v] ?? 0) || 0;
        const best = lowest.get(feature);
        if (best === undefined || point.h < best) lowest.set(feature, point.h);
      }
      primitives.push({ geo, ids, indices, count });
    }
  }

  // Pass 2: base edges, welded on lon/lat to 7 decimals so two triangles that
  // share a wall corner meet at exactly one point.
  for (const { geo, ids, indices, count } of primitives) {
    const featureOf = (v) => (ids === null ? 0 : Number(ids[v] ?? 0) || 0);
    const weld = (feature, v) => {
      const entry = base(feature);
      const lon = Number(geo.lon[v].toFixed(7));
      const lat = Number(geo.lat[v].toFixed(7));
      const key = `${lon},${lat}`;
      if (!entry.points.has(key)) entry.points.set(key, { lon, lat });
      return key;
    };
    const triples = indices ? indices.length : count - (count % 3);
    const at = (i) => (indices ? Number(indices[i]) : i);
    for (let i = 0; i + 2 < triples; i += 3) {
      const corners = [at(i), at(i + 1), at(i + 2)];
      const feature = featureOf(corners[0]);
      if (
        featureOf(corners[1]) !== feature ||
        featureOf(corners[2]) !== feature
      ) {
        continue;
      }
      const floor = lowest.get(feature);
      if (floor === undefined) continue;
      const limit = floor + BASE_TOLERANCE_M;
      const keys = corners.map((v) =>
        geo.h[v] <= limit ? weld(feature, v) : null,
      );
      const edges = [
        [keys[0], keys[1]],
        [keys[1], keys[2]],
        [keys[2], keys[0]],
      ];
      for (const [a, b] of edges) {
        if (a === null || b === null || a === b) continue;
        base(feature).edges.push([a, b]);
      }
    }
  }

  const out = [];
  // With a property table one feature is one building, so the building is that
  // feature's largest ring (its other rings are courtyard walls). Without a
  // table there are no feature ids at all: every vertex maps to feature 0, so
  // the rings are the only structure the tile has, and every one of them is a
  // building. Keeping just the largest would report one building for a tile
  // that holds a whole block.
  const withMetadata = featureCount > 0;
  const largestOf = (rings) => {
    let ring = rings[0];
    let areaM2 = ringArea(ring);
    for (const candidate of rings.slice(1)) {
      const area = ringArea(candidate);
      if (area > areaM2) {
        ring = candidate;
        areaM2 = area;
      }
    }
    return ring;
  };
  for (const [feature, entry] of bases) {
    if (withMetadata && feature >= featureCount) continue;
    const rings = footprintsFromEdges(entry.points, entry.edges);
    if (!rings.length) continue;
    const chosen = withMetadata ? [largestOf(rings)] : rings;
    for (const ring of chosen) {
      out.push({
        ring,
        areaM2: ringArea(ring),
        heightM: heights?.[feature] ?? null,
        heightMethod: methods[feature] ?? null,
        sourceId: gersIds[feature] ?? null,
        groundElevM: lowest.get(feature) ?? null,
        name: names[feature] ?? null,
      });
    }
  }
  return out;
}

/* ------------------------------------------------------------------- pull */

/** Ring bounding box intersects the pull box. */
function intersects(ring, box) {
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  for (const point of ring) {
    if (point.lon < west) west = point.lon;
    if (point.lon > east) east = point.lon;
    if (point.lat < south) south = point.lat;
    if (point.lat > north) north = point.lat;
  }
  return !(
    east < box.west ||
    west > box.east ||
    north < box.south ||
    south > box.north
  );
}

/**
 * Read a response body, stopping the download the moment it passes `maxBytes`:
 * an oversize tile is refused while it is still arriving, never buffered whole.
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
async function readBounded(response, maxBytes) {
  const stream = response.body;
  if (!stream || typeof stream.getReader !== 'function') {
    const whole = new Uint8Array(await response.arrayBuffer());
    if (whole.byteLength > maxBytes) throw new Error('oversize');
    return whole;
  }
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      size += value.byteLength;
      if (size > maxBytes) {
        // Abort the transfer rather than drain it: nothing past the cap is
        // read, and the edge stops sending.
        await reader.cancel().catch(() => {});
        throw new Error('oversize');
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      /* already released */
    }
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

/**
 * @param {{ baseUrls?: string[], fetchImpl?: typeof fetch, now?: () => number,
 *   log?: (...args: unknown[]) => void, budgetMs?: number,
 *   getLimits?: (() => (object|Promise<object>|null))|null }} [options]
 *   `getLimits` returns the live `server` settings block (or null): every pull
 *   re-reads it, so an owner's override applies without a restart.
 */
export function createBuildingsClient({
  baseUrls = [],
  fetchImpl = globalThis.fetch,
  now = Date.now,
  log = (...args) => console.warn(...args),
  budgetMs = PULL_BUDGET_MS,
  getLimits = null,
} = {}) {
  const urls = baseUrls.filter(Boolean);
  let cached = null;

  /** The limits this pull runs under: the defaults, the budget option, then settings. */
  async function limits() {
    let overrides = null;
    if (typeof getLimits === 'function') {
      try {
        overrides = await getLimits();
      } catch {
        overrides = null; // an unreadable override is the defaults, never a failure
      }
    }
    return {
      ...DEFAULT_SERVER_LIMITS,
      pullBudgetMs: budgetMs,
      ...(overrides && typeof overrides === 'object' ? overrides : {}),
    };
  }

  /** One bounded GET: no redirects, a deadline, and never the caller's headers. */
  async function get(url, deadline, { maxBytes = MAX_TILE_BYTES } = {}) {
    const left = deadline - now();
    if (left <= 0) throw new Error('deadline');
    const response = await fetchImpl(url, {
      redirect: 'error',
      headers: { accept: 'application/json, model/gltf-binary, */*' },
      signal: AbortSignal.timeout(Math.max(1, Math.min(left, 60_000))),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error('oversize');
    }
    return await readBounded(response, maxBytes);
  }

  /**
   * The layer's version and implementation, from the edge's own metadata.
   * The rules are the ones src/byrdit/basemap/proxy.js composeBuildings uses,
   * so a version this puller accepts is a version the browser accepts.
   */
  async function metadata(deadline) {
    if (cached && now() - cached.at < METADATA_TTL_MS) return cached;
    for (const baseUrl of urls) {
      try {
        const configBody = await get(`${baseUrl}/config.json`, deadline, {
          maxBytes: 1_000_000,
        });
        const config = JSON.parse(new TextDecoder().decode(configBody));
        const version = config?.version;
        const path = String(config?.buildings?.path ?? '');
        if (
          typeof version !== 'string' ||
          !NAME.test(version) ||
          path !== `/v/${version}/buildings/tileset.json`
        ) {
          throw new Error('bad buildings config');
        }
        const tilesetBody = await get(
          `${baseUrl}/v/${version}/buildings/tileset.json`,
          deadline,
          { maxBytes: 1_000_000 },
        );
        const tileset = JSON.parse(new TextDecoder().decode(tilesetBody));
        const uri = String(tileset?.root?.content?.uri ?? '');
        const impl = /^\.\/([^/]+)\/sub\/\d+\/\d+\/\d+\/tileset\.json$/.exec(
          uri,
        )?.[1];
        if (!impl || !IMPL.test(impl)) throw new Error('bad root tileset');
        cached = {
          at: now(),
          baseUrl,
          version,
          impl,
          minzoom: Number(config?.buildings?.minzoom),
          maxzoom: Number(config?.buildings?.maxzoom),
        };
        return cached;
      } catch {
        // Next edge; the last failure becomes the 503, with no target in it.
      }
    }
    throw new BuildingsError(
      'buildings-unavailable',
      'The buildings layer is not answering',
      503,
    );
  }

  /**
   * @param {{ west: number, south: number, east: number, north: number,
   *   maxBuildings?: number }} request
   * @returns {Promise<{ version: string, truncated: boolean,
   *   skippedLevels: number[], buildings: Array<object> }>}
   */
  async function pull({ west, south, east, north, maxBuildings = null }) {
    if (!urls.length) {
      throw new BuildingsError(
        'buildings-unavailable',
        'The buildings layer is not configured',
        503,
      );
    }
    const live = await limits();
    const box = { west, south, east, north };
    const deadline = now() + live.pullBudgetMs;
    const layer = await metadata(deadline);
    const minZoom = layer.minzoom > 0 ? layer.minzoom : 0;
    const maxZoom = layer.maxzoom > 0 ? layer.maxzoom : 0;
    const levels = (
      Array.isArray(live.tileLevels) && live.tileLevels.length
        ? live.tileLevels
        : TILE_LEVELS
    ).filter((zoom) => zoom >= minZoom && (maxZoom === 0 || zoom <= maxZoom));
    const tiles = [];
    // A level that needs more tiles than `server.maxTilesPerLevel` is dropped
    // rather than hammering the edge; the answer says so instead of claiming a
    // complete pull.
    const skippedLevels = [];
    for (const zoom of levels) {
      const covered = coverTiles(box, zoom, live.maxTilesPerLevel);
      if (covered === null) {
        skippedLevels.push(zoom);
        continue;
      }
      tiles.push(...covered);
    }

    const bySource = new Map();
    let failure = null;
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const at = cursor;
        cursor += 1;
        const tile = tiles[at];
        if (!tile) return;
        const url = `${layer.baseUrl}/v/${layer.version}/buildings/${layer.impl}/${tile.zoom}/${tile.x}/${tile.y}.glb`;
        let body;
        try {
          body = await get(url, deadline, { maxBytes: live.maxTileBytes });
        } catch (error) {
          // 404 is an empty tile: the refinement puts buildings where they are.
          if (error?.status === 404) continue;
          if (!failure) failure = error;
          return;
        }
        let features;
        try {
          features = await decodeBuildingsTile(body, {
            maxBytes: live.maxTileBytes,
          });
        } catch (error) {
          if (!failure) failure = error;
          return;
        }
        for (const feature of features) {
          if (feature.heightM !== null && feature.heightM < 0) continue;
          if (!intersects(feature.ring, box)) continue;
          const key = feature.sourceId || ringKey(feature.ring);
          const seen = bySource.get(key);
          // The same building twice: keep the larger outline.
          if (seen && seen.areaM2 >= feature.areaM2) continue;
          bySource.set(key, feature);
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(TILE_CONCURRENCY, tiles.length || 1) },
        worker,
      ),
    );
    if (failure) {
      // The name is caller-controlled text: log a known one or nothing of it.
      log('[site-design] buildings pull failed:', errorKind(failure));
      throw new BuildingsError(
        'buildings-unavailable',
        'The buildings layer did not answer',
        503,
      );
    }

    // Biggest first: the biggest footprint is the one a person means when
    // they say "the building". Ties fall back to the source id, so the order
    // of one pull never depends on the order the tiles came back in.
    const everything = [...bySource.values()].sort(
      (a, b) =>
        b.areaM2 - a.areaM2 ||
        String(a.sourceId ?? '').localeCompare(String(b.sourceId ?? '')),
    );
    const limit =
      Number.isFinite(maxBuildings) && maxBuildings > 0
        ? Math.floor(maxBuildings)
        : Number.isFinite(live.maxPullBuildings) && live.maxPullBuildings > 0
          ? Math.floor(live.maxPullBuildings)
          : MAX_PULL_BUILDINGS;
    return {
      version: layer.version,
      // Truncated covers both cuts: a level the tile cap dropped, and buildings
      // past the count limit. `skippedLevels` says which, so a caller can tell
      // an incomplete view from a full one.
      truncated: skippedLevels.length > 0 || everything.length > limit,
      skippedLevels,
      buildings: everything.slice(0, limit).map((feature) => ({
        ring: feature.ring.map((point) => ({ lon: point.lon, lat: point.lat })),
        heightM: feature.heightM,
        heightMethod: feature.heightMethod,
        sourceId: feature.sourceId,
        groundElevM: feature.groundElevM,
        name: feature.name,
      })),
    };
  }

  return { pull, baseUrls: urls };
}

const ERROR_KINDS = ['AbortError', 'TimeoutError', 'TypeError', 'RangeError'];

export function errorKind(error) {
  return ERROR_KINDS.find((name) => name === error?.name) ?? 'Error';
}

/** A building with no id is the same one at any zoom if it sits on the spot. */
function ringKey(ring) {
  const mean = (axis) => ring.reduce((s, p) => s + p[axis], 0) / ring.length;
  return `at:${mean('lon').toFixed(5)},${mean('lat').toFixed(5)}`;
}
