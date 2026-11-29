/**
 * Pure parsers and normalizers for the Byrd-IT ocean layers.
 *
 * Nothing here touches the network or the filesystem: each export takes the
 * bytes a source published and returns cached records (or plain values), so
 * the fixtures committed beside this file are enough to test every source.
 *
 * A record is `{ key, geometry, properties, rank }`: `key` is the stable
 * per-source id, `geometry` plain GeoJSON, `properties` what the GEV click
 * card shows (including the hidden `__gev*` values), and `rank` orders the
 * layer before its cap is applied.
 */

import { inflateRawSync } from 'node:zlib';

/** The BOEM text files inflate to about 1 MB; anything near this is not one. */
export const ZIP_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const FT_PER_M = 3.28084;
const M_PER_FT = 0.3048;
/** Two charted copies of one object this close are the same object. */
const ENC_SAME_OBJECT_M = 40;
/** Grid cell of the de-duplication hash; wider than the radius so a 3x3
 * neighbourhood always sees every candidate within it. */
const ENC_CELL_DEG = 0.0004;
const EARTH_RADIUS_M = 6371008.8;
const MAX_OBS_AGE_MS = 3 * 60 * 60 * 1000;
/** An observation stamped in the future is clock skew, not a reason to drop it. */
const OBS_FUTURE_SLACK_MS = 60 * 60 * 1000;

const MONTHS = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

const S57_WATER_LEVELS = {
  1: 'partly submerged at high water',
  2: 'always dry',
  3: 'always under water',
  4: 'covers and uncovers',
  5: 'awash',
  6: 'subject to inundation',
  7: 'floating',
};

const PIPELINE_STATUS = {
  ACT: 'active',
  ABN: 'abandoned',
  PABN: 'proposed abandonment',
  REM: 'removed',
  PREM: 'proposed removal',
  OUT: 'out of service',
  PROP: 'proposed',
  COMB: 'combined',
  'A/C': 'active/connected',
};

const STRUCTURE_TYPES = {
  FIXED: 'fixed platform',
  CAIS: 'caisson',
  WP: 'well protector',
  SPAR: 'spar',
  TLP: 'tension-leg platform',
  SUBS: 'subsea',
  MOPU: 'mobile production unit',
};

/** Reefs rank by having a depth at all, then in this state order. */
const REEF_STATE_RANK = { AL: 5, FL: 4, MS: 3, LA: 2, TX: 1 };

const text = (value) =>
  value === null || value === undefined ? '' : String(value);

/** Collapse whitespace and trim: fixed-width and XML both pad with runs. */
function trimmed(value) {
  return text(value).replace(/\s+/g, ' ').trim();
}

function round(value, places = 6) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** ISO date (YYYY-MM-DD) from an epoch in milliseconds, in UTC. */
export function isoDateFromMs(ms) {
  const number = finiteNumber(ms);
  if (number === null) return null;
  return new Date(number).toISOString().slice(0, 10);
}

/** The later of two ISO dates, ignoring nulls. */
export function latestIsoDate(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a >= b ? a : b;
}

/** "82 ft (25 m)" from a least depth in metres. */
export function depthFromMetres(value) {
  const metres = finiteNumber(value);
  if (metres === null || metres < 0) return null;
  return `${Math.round(metres * FT_PER_M)} ft (${Math.round(metres)} m)`;
}

/** "85 ft" from a published depth in feet. */
export function depthFromFeet(value) {
  const feet = finiteNumber(value);
  if (feet === null || feet <= 0) return null;
  return `${Math.round(feet)} ft`;
}

/** Metres from a published depth in feet, one decimal. */
export function metresFromFeet(value) {
  const feet = finiteNumber(value);
  if (feet === null || feet <= 0) return null;
  return round(feet * M_PER_FT, 1);
}

export function pointRecord(key, lon, lat, properties, rank = 0) {
  return {
    key: String(key),
    geometry: {
      type: 'Point',
      coordinates: [round(Number(lon), 6), round(Number(lat), 6)],
    },
    properties,
    rank,
  };
}

// ---------------------------------------------------------------- zip reading

const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_EOCD = 0x06054b50;

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes);
  if (bytes instanceof ArrayBuffer) return Buffer.from(new Uint8Array(bytes));
  throw new TypeError('unzipFirstEntry expects bytes');
}

/** MS-DOS packed date/time, as stored in the zip headers. */
function dosTimestamp(time, date) {
  if (!date) return null;
  const year = 1980 + ((date >> 9) & 0x7f);
  const month = (date >> 5) & 0x0f;
  const day = date & 0x1f;
  const hours = (time >> 11) & 0x1f;
  const minutes = (time >> 5) & 0x3f;
  const seconds = (time & 0x1f) * 2;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return Date.UTC(year, month - 1, day, hours, minutes, seconds);
}

function findEndOfCentralDirectory(bytes) {
  const earliest = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= earliest; offset -= 1) {
    if (bytes.readUInt32LE(offset) === ZIP_EOCD) return offset;
  }
  return -1;
}

/**
 * Inflate the first entry of a zip archive.
 *
 * The two BOEM archives each hold exactly one fixed-width `.DAT`, so this
 * deliberately stops at the first entry instead of growing a full reader. The
 * central directory is preferred for sizes and the entry timestamp (some
 * writers leave the local header's sizes zero and defer to a data descriptor);
 * a lone local header is the fallback for a streamed archive.
 *
 * @param {Buffer|Uint8Array} buffer - The archive bytes.
 * @returns {{name: string, data: Buffer, modifiedAt: number|null, method: number}}
 */
export function unzipFirstEntry(buffer) {
  const bytes = toBuffer(buffer);
  const eocd = findEndOfCentralDirectory(bytes);
  let method;
  let compressedSize;
  let modifiedAt = null;
  let localOffset = 0;
  if (eocd >= 0) {
    const centralOffset = bytes.readUInt32LE(eocd + 16);
    if (bytes.readUInt32LE(centralOffset) !== ZIP_CENTRAL)
      throw new Error('zip central directory missing');
    method = bytes.readUInt16LE(centralOffset + 10);
    modifiedAt = dosTimestamp(
      bytes.readUInt16LE(centralOffset + 12),
      bytes.readUInt16LE(centralOffset + 14),
    );
    compressedSize = bytes.readUInt32LE(centralOffset + 20);
    localOffset = bytes.readUInt32LE(centralOffset + 42);
    if (compressedSize === 0xffffffff || localOffset === 0xffffffff)
      throw new Error('zip64 archives are not supported');
  } else if (bytes.readUInt32LE(0) === ZIP_LOCAL) {
    method = bytes.readUInt16LE(8);
    modifiedAt = dosTimestamp(bytes.readUInt16LE(10), bytes.readUInt16LE(12));
    compressedSize = bytes.readUInt32LE(18);
  } else {
    throw new Error('not a zip archive');
  }
  if (bytes.readUInt32LE(localOffset) !== ZIP_LOCAL)
    throw new Error('zip local header missing');
  const localNameLength = bytes.readUInt16LE(localOffset + 26);
  const localExtraLength = bytes.readUInt16LE(localOffset + 28);
  const name = bytes
    .subarray(localOffset + 30, localOffset + 30 + localNameLength)
    .toString('utf8');
  const start = localOffset + 30 + localNameLength + localExtraLength;
  const body = bytes.subarray(start, start + compressedSize);
  if (method === 0)
    return { name, data: Buffer.from(body), modifiedAt, method };
  if (method !== 8) throw new Error(`unsupported zip method ${method}`);
  let data;
  try {
    data = inflateRawSync(body, { maxOutputLength: ZIP_MAX_OUTPUT_BYTES });
  } catch (error) {
    // An entry inflating past the cap (or a corrupt one) is a bad payload.
    throw Object.assign(new Error('zip entry unreadable'), {
      code: 'RESPONSE_TOO_LARGE',
      cause: error?.code,
    });
  }
  return { name, data, modifiedAt, method };
}

// -------------------------------------------------------------- bbox and cap

/** Bounding box of a GeoJSON geometry, or null when it has no coordinates. */
export function geometryBounds(geometry) {
  const coordinates = geometry?.coordinates;
  if (!Array.isArray(coordinates)) return null;
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  const visit = (node) => {
    if (!Array.isArray(node)) return;
    if (
      node.length >= 2 &&
      typeof node[0] === 'number' &&
      typeof node[1] === 'number'
    ) {
      if (node[0] < minLon) minLon = node[0];
      if (node[0] > maxLon) maxLon = node[0];
      if (node[1] < minLat) minLat = node[1];
      if (node[1] > maxLat) maxLat = node[1];
      return;
    }
    for (const child of node) visit(child);
  };
  visit(coordinates);
  if (!Number.isFinite(minLon) || !Number.isFinite(minLat)) return null;
  return [minLon, minLat, maxLon, maxLat];
}

/** Records whose geometry bounds meet the box: points inside, lines crossing. */
export function bboxFilter(records, bbox) {
  const [west, south, east, north] = bbox;
  return records.filter((record) => {
    const bounds = geometryBounds(record?.geometry);
    if (!bounds) return false;
    const [minLon, minLat, maxLon, maxLat] = bounds;
    return (
      minLon <= east && maxLon >= west && minLat <= north && maxLat >= south
    );
  });
}

/** Best-ranked first, then at most `cap`: `{records, total, truncated}`. */
export function rankAndCap(records, cap) {
  const sorted = records.slice().sort((a, b) => {
    const rank = (b.rank ?? 0) - (a.rank ?? 0);
    if (rank !== 0) return rank;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  const limit = Number.isFinite(cap)
    ? Math.max(0, Math.trunc(cap))
    : sorted.length;
  return {
    records: sorted.slice(0, limit),
    total: sorted.length,
    truncated: sorted.length > limit,
  };
}

// ------------------------------------------------------------- NOAA ENC bands

function encSourceDate(value) {
  const digits = trimmed(value).replace(/\D/g, '');
  if (digits.length === 8)
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  if (digits.length === 6) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}`;
  return null;
}

function haversineMetres(a, b) {
  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const dLat = toRadians(b.lat - a.lat);
  const dLon = toRadians(b.lon - a.lon);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function encCandidate(feature, band, kind, idField = 'OBJECTID') {
  const geometry = feature?.geometry;
  if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates))
    return null;
  const lon = finiteNumber(geometry.coordinates[0]);
  const lat = finiteNumber(geometry.coordinates[1]);
  if (lon === null || lat === null) return null;
  const properties = feature?.properties ?? {};
  const depthM = finiteNumber(properties.VALSOU);
  const waterLevel = S57_WATER_LEVELS[trimmed(properties.WATLEV)];
  const category =
    kind === 'wreck' ? trimmed(properties.CATWRK) : trimmed(properties.CATOBS);
  return {
    kind,
    band,
    lon,
    lat,
    objectId:
      trimmed(properties.OBJECTID) ||
      trimmed(properties[idField]) ||
      trimmed(feature?.id),
    name: trimmed(properties.OBJNAM),
    category: category && category !== ' ' ? category : null,
    depthM,
    waterLevel: waterLevel ?? null,
    sourceDate: encSourceDate(properties.SORDAT),
    chart: trimmed(properties.DSNM) || null,
    note: trimmed(properties.INFORM) || null,
  };
}

/**
 * Merge one candidate into the grid, returning whether it joined an existing
 * object. The most detailed band wins the record; a name or depth only the
 * coarser copy carries is still kept.
 */
function mergeEncCandidate(buckets, candidate) {
  const cellX = Math.floor(candidate.lon / ENC_CELL_DEG);
  const cellY = Math.floor(candidate.lat / ENC_CELL_DEG);
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const bucket = buckets.get(`${cellY + dy}:${cellX + dx}`);
      if (!bucket) continue;
      for (const existing of bucket) {
        if (existing.kind !== candidate.kind) continue;
        if (haversineMetres(existing, candidate) > ENC_SAME_OBJECT_M) continue;
        if (candidate.band > existing.band) {
          if (!candidate.name) candidate.name = existing.name;
          if (candidate.depthM === null) candidate.depthM = existing.depthM;
          Object.assign(existing, candidate);
        } else {
          if (!existing.name) existing.name = candidate.name;
          if (existing.depthM === null) existing.depthM = candidate.depthM;
        }
        return true;
      }
    }
  }
  const key = `${cellY}:${cellX}`;
  const bucket = buckets.get(key);
  if (bucket) bucket.push(candidate);
  else buckets.set(key, [candidate]);
  return false;
}

function encRank(candidate) {
  // Named first, then dangerous wrecks, then wrecks before obstructions, then
  // the deeper charted depth (a shoal is the one that matters to a boat).
  const named = candidate.name ? 8 : 0;
  const dangerous = candidate.category === 'dangerous wreck' ? 4 : 0;
  const wreck = candidate.kind === 'wreck' ? 2 : 0;
  const depth =
    candidate.depthM === null ? 0 : Math.min(candidate.depthM, 300) / 1000 + 1;
  return named + dangerous + wreck + depth;
}

function encRecord(candidate) {
  const wreck = candidate.kind === 'wreck';
  const properties = {
    name: candidate.name || (wreck ? 'Charted wreck' : 'Charted obstruction'),
    kind: wreck ? 'Wreck' : 'Obstruction',
  };
  if (candidate.category) properties.category = candidate.category;
  const depth = depthFromMetres(candidate.depthM);
  if (depth) properties.depth = depth;
  if (candidate.waterLevel) properties.waterLevel = candidate.waterLevel;
  if (candidate.sourceDate) properties.sourceDate = candidate.sourceDate;
  // The cell name is a chart sheet, not a fact a card can show.
  if (candidate.chart) properties.__gevChart = candidate.chart;
  if (candidate.note) properties.note = candidate.note.slice(0, 160);
  properties.__gevKind = wreck ? 'wreck' : 'obstruction';
  properties.__gevDepthM = candidate.depthM;
  properties.__gevSource = 'noaa-enc';
  // OBJECTID is only unique inside its own layer, so the key names the kind
  // and the band as well; the coordinate key is the last resort.
  const key = candidate.objectId
    ? `${wreck ? 'wreck' : 'obstruction'}-${candidate.band}-${candidate.objectId}`
    : `${candidate.lon.toFixed(6)},${candidate.lat.toFixed(6)}`;
  return pointRecord(
    key,
    candidate.lon,
    candidate.lat,
    properties,
    encRank(candidate),
  );
}

/**
 * Wrecks and obstructions from every ENC band, de-duplicated across bands.
 *
 * @param {Array<{band: number, kind: 'wreck'|'obstruction', payload: object,
 *   idField?: string}>} pages
 *   One entry per queried page; `band` is the band digit of its cells and
 *   `idField` the object id field the page was asked for, for the bands that
 *   publish their id under another name.
 * @returns {{records: object[]}}
 */
export function normalizeEnc(pages) {
  const buckets = new Map();
  for (const page of pages ?? []) {
    const kind = page?.kind === 'obstruction' ? 'obstruction' : 'wreck';
    for (const feature of page?.payload?.features ?? []) {
      const candidate = encCandidate(
        feature,
        Number(page.band) || 1,
        kind,
        page?.idField,
      );
      if (!candidate) continue;
      mergeEncCandidate(buckets, candidate);
    }
  }
  const records = [];
  for (const bucket of buckets.values())
    for (const candidate of bucket) records.push(encRecord(candidate));
  return { records };
}

// ---------------------------------------------------------------- BOEM platforms

const slice = (line, start, width) => line.slice(start - 1, start - 1 + width);

/** "14-JUL-1995" -> "1995-07-14"; blank stays null. */
function boemDate(value) {
  const raw = trimmed(value);
  const match = /^(\d{1,2})-([A-Z]{3})-(\d{4})$/i.exec(raw);
  if (!match) return null;
  const month = MONTHS[match[2].toUpperCase()];
  if (month === undefined) return null;
  const day = match[1].padStart(2, '0');
  return `${match[3]}-${String(month + 1).padStart(2, '0')}-${day}`;
}

const lines = (value) => text(value).split(/\r?\n/);

/**
 * Join the BOEM platform location file to the structure file on
 * (complex id, structure number).
 *
 * @param {string} locationsText - platloc.DAT, latin-1 decoded, fixed width.
 * @param {string} structuresText - platstru.DAT, latin-1 decoded, fixed width.
 * @returns {{records: object[]}} 21 fixture rows in, 19 joined; each row with a
 *   valid position becomes one platform, joined rows adding status and type.
 */
export function normalizePlatforms(locationsText, structuresText) {
  const structures = new Map();
  for (const line of lines(structuresText)) {
    if (line.trim().length < 60) continue;
    const complexId = trimmed(slice(line, 9, 8));
    const structureNumber = trimmed(slice(line, 82, 3));
    if (!complexId || !structureNumber) continue;
    structures.set(`${complexId}|${structureNumber}`, {
      area: trimmed(slice(line, 1, 2)),
      block: trimmed(slice(line, 3, 6)),
      deckCount: finiteNumber(slice(line, 17, 2)),
      installed: boemDate(slice(line, 20, 11)),
      revised: boemDate(slice(line, 31, 11)),
      major: trimmed(slice(line, 42, 1)),
      removed: boemDate(slice(line, 44, 11)),
      slots: finiteNumber(slice(line, 58, 3)),
      name: trimmed(slice(line, 67, 15)),
      type: trimmed(slice(line, 85, 5)).toUpperCase(),
    });
  }
  const records = [];
  for (const line of lines(locationsText)) {
    if (line.trim().length < 40) continue;
    const lon = finiteNumber(slice(line, 86, 14));
    const lat = finiteNumber(slice(line, 100, 13));
    if (lon === null || lat === null) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const complexId = trimmed(slice(line, 4, 8));
    const structureNumber = trimmed(slice(line, 12, 3));
    if (!complexId || !structureNumber) continue;
    const structure = structures.get(`${complexId}|${structureNumber}`);
    const area = structure?.area || trimmed(slice(line, 15, 2));
    const block = structure?.block || trimmed(slice(line, 17, 6));
    const structureName = structure?.name || trimmed(slice(line, 23, 15));
    const removed = structure?.removed ?? null;
    const standing = !removed;
    const label = [area, block, structureName].filter(Boolean).join(' ');
    const properties = {
      name: trimmed(`Platform ${label}`) || `Platform ${complexId}`,
      kind: 'Platform',
      status: standing ? 'Standing' : `Removed ${removed}`,
    };
    if (structure?.installed) properties.installed = structure.installed;
    const typeWord = structure
      ? STRUCTURE_TYPES[structure.type] || structure.type
      : '';
    if (typeWord) properties.structureType = typeWord;
    if (label) properties.block = trimmed(`${area} ${block}`);
    properties.complexId = complexId;
    properties.__gevKind = 'platform';
    properties.__gevDepthM = null;
    properties.__gevSource = 'boem-platforms';
    properties.__gevStatus = standing ? 'standing' : 'removed';
    records.push(
      pointRecord(
        `${complexId}:${structureNumber}`,
        lon,
        lat,
        properties,
        standing ? 2 : 1,
      ),
    );
  }
  return { records };
}

// ------------------------------------------------------------------- pipelines

function pipelineStatus(code) {
  const raw = trimmed(code);
  if (!raw) return null;
  return PIPELINE_STATUS[raw.toUpperCase()] ?? raw;
}

/**
 * OCS pipeline segments. Geometry is served as published (LineString or
 * MultiLineString), so the bbox filter uses each segment's bounds.
 *
 * @param {object} payload - GeoJSON from the BOEM/BSEE feature service.
 * @returns {{records: object[]}}
 */
export function normalizePipelines(payload) {
  const records = [];
  for (const feature of payload?.features ?? []) {
    const geometry = feature?.geometry;
    if (!geometry || !['LineString', 'MultiLineString'].includes(geometry.type))
      continue;
    const published = feature.properties ?? {};
    const segment = trimmed(published.SEGMENT_NUM);
    const properties = {
      name: segment ? `Pipeline segment ${segment}` : 'Pipeline segment',
      kind: 'Pipeline',
    };
    const status = pipelineStatus(published.STATUS_CODE);
    if (status) properties.status = status;
    const product = trimmed(published.PROD_CODE);
    if (product) properties.product = product;
    const size = trimmed(published.PPL_SIZE_CODE);
    if (/^\d+(?:\.\d+)?$/.test(size)) properties.size = `${size} in`;
    const operator = trimmed(published.SDE_COMPANY_DESG);
    if (operator) properties.operator = operator;
    if (segment) properties.segment = segment;
    properties.__gevKind = 'pipeline';
    properties.__gevDepthM = null;
    properties.__gevSource = 'boem-pipelines';
    const statusCode = trimmed(published.STATUS_CODE);
    if (statusCode) properties.__gevStatus = statusCode;
    const key = segment || trimmed(published.ROW_NUMBER) || trimmed(feature.id);
    records.push({
      key: String(key),
      geometry,
      properties,
      rank: 0,
    });
  }
  return { records };
}

// ----------------------------------------------------------------------- reefs

function reefRecord({
  key,
  lon,
  lat,
  name,
  state,
  stateCode,
  depthFeet,
  properties,
}) {
  const depthM = metresFromFeet(depthFeet);
  const payload = {
    name: trimmed(name) || `${state} artificial reef`,
    kind: 'Artificial reef',
    ...properties,
  };
  const depth = depthFromFeet(depthFeet);
  if (depth) payload.depth = depth;
  payload.__gevKind = 'reef';
  payload.__gevDepthM = depthM;
  payload.__gevSource = keySourceId(stateCode);
  payload.__gevStatus = stateCode;
  const rank = (depthM === null ? 0 : 10) + (REEF_STATE_RANK[stateCode] ?? 0);
  return pointRecord(key, lon, lat, payload, rank);
}

const SOURCE_BY_STATE = {
  AL: 'al-adcnr',
  FL: 'fl-fwc',
  MS: 'ms-dmr',
  LA: 'la-ldwf',
  TX: 'tx-tpwd',
};

function keySourceId(stateCode) {
  return SOURCE_BY_STATE[stateCode];
}

/**
 * Alabama artificial reefs from the two FID halves. Navigational aids share
 * the layer but are not reefs, so they are skipped.
 *
 * @param {object[]} payloads - The `FID<1000` and `FID>=1000` GeoJSON answers.
 * @returns {{records: object[]}}
 */
export function normalizeAlReefs(payloads) {
  const records = [];
  for (const payload of payloads ?? []) {
    for (const feature of payload?.features ?? []) {
      const published = feature?.properties ?? {};
      const zone = trimmed(published.Zone);
      if (zone.toLowerCase() === 'navigational aid') continue;
      const coordinates = feature?.geometry?.coordinates;
      const lon = finiteNumber(coordinates?.[0]);
      const lat = finiteNumber(coordinates?.[1]);
      if (lon === null || lat === null) continue;
      const properties = { state: 'Alabama' };
      const material = trimmed(published.Material);
      if (material) properties.material = material;
      const year = trimmed(published.Year);
      if (year && year !== 'N/A') properties.deployed = year;
      if (zone) properties.zone = zone;
      const modules = finiteNumber(published.No__of_Mod);
      if (modules !== null) properties.modules = String(modules);
      const key =
        trimmed(published.FID) || trimmed(feature.id) || `${lon},${lat}`;
      records.push(
        reefRecord({
          key: `al-${key}`,
          lon,
          lat,
          name: published.Reef_Name,
          state: 'Alabama',
          stateCode: 'AL',
          depthFeet: published.Depth,
          properties,
        }),
      );
    }
  }
  return { records };
}

/**
 * Florida FWC artificial reefs. DeployDate is published as MM/DD/YYYY, the
 * layer's own edit stamp gives the data date.
 *
 * @param {object} payload - GeoJSON from the FWC layer.
 * @returns {{records: object[], dataAsOf: string|null}}
 */
export function normalizeFlReefs(payload) {
  const records = [];
  let newest = null;
  for (const feature of payload?.features ?? []) {
    const published = feature?.properties ?? {};
    const coordinates = feature?.geometry?.coordinates;
    const lon = finiteNumber(coordinates?.[0]);
    const lat = finiteNumber(coordinates?.[1]);
    if (lon === null || lat === null) continue;
    const properties = {};
    const relief = depthFromFeet(published.Relief);
    if (relief) properties.relief = relief;
    const material = trimmed(published.MatDescrip);
    if (material) properties.material = material;
    const deployed = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(
      trimmed(published.DeployDate),
    );
    if (deployed)
      properties.deployed = `${deployed[3]}-${deployed[1]}-${deployed[2]}`;
    const county = trimmed(published.County);
    if (county) properties.county = county;
    const coast = trimmed(published.Coast);
    if (coast) properties.coast = coast;
    newest = Math.max(
      newest ?? 0,
      finiteNumber(published.last_edited_date) ?? 0,
    );
    const key =
      trimmed(published.DeployID) || trimmed(feature.id) || `${lon},${lat}`;
    records.push(
      reefRecord({
        key: `fl-${key}`,
        lon,
        lat,
        name: published.Name,
        state: 'Florida',
        stateCode: 'FL',
        depthFeet: published.Depth,
        properties,
      }),
    );
  }
  return { records, dataAsOf: newest ? isoDateFromMs(newest) : null };
}

/** A numeric entity's character; an invalid code point reads as nothing. */
function codePointText(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : '';
}

/** Decode the XML entities a GPX writer emits, including numeric ones. */
export function decodeXmlEntities(value) {
  return text(value)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      codePointText(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, digits) =>
      codePointText(Number.parseInt(digits, 10)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * GPX waypoints: `{lat, lon, name, desc}`. The reader is a small regex parser
 * because the files are waypoint-only downloads and a truncated sample must
 * simply yield the complete waypoints it does contain.
 *
 * @param {string} gpxText - GPX document, CRLF or LF.
 * @returns {Array<{lat: number, lon: number, name: string, desc: string}>}
 */
export function parseGpxWaypoints(gpxText) {
  const waypoints = [];
  const pattern = /<wpt\b([^>]*)>([\s\S]*?)<\/wpt>/gi;
  let match;
  while ((match = pattern.exec(text(gpxText))) !== null) {
    const attributes = match[1];
    const body = match[2];
    const lat = finiteNumber(/\blat="([^"]*)"/i.exec(attributes)?.[1]);
    const lon = finiteNumber(/\blon="([^"]*)"/i.exec(attributes)?.[1]);
    if (lat === null || lon === null) continue;
    const name = decodeXmlEntities(/<name>([\s\S]*?)<\/name>/i.exec(body)?.[1]);
    const desc = decodeXmlEntities(/<desc>([\s\S]*?)<\/desc>/i.exec(body)?.[1]);
    waypoints.push({ lat, lon, name: trimmed(name), desc: trimmed(desc) });
  }
  return waypoints;
}

/**
 * Mississippi reef waypoints, one GPX per zone.
 *
 * @param {Array<{zone: string, text: string}>} files - Zone and GPX body.
 * @returns {{records: object[]}}
 */
export function normalizeMsReefs(files) {
  const records = [];
  for (const file of files ?? []) {
    const zone = trimmed(file?.zone) || 'Offshore';
    for (const waypoint of parseGpxWaypoints(file?.text)) {
      const properties = { state: 'Mississippi', zone };
      const site = trimmed(waypoint.desc);
      if (site) properties.site = site;
      const key =
        `ms-${zone}-${site || waypoint.name}-` +
        `${round(waypoint.lon, 5)},${round(waypoint.lat, 5)}`;
      records.push(
        reefRecord({
          key,
          lon: waypoint.lon,
          lat: waypoint.lat,
          name: waypoint.name,
          state: 'Mississippi',
          stateCode: 'MS',
          depthFeet: null,
          properties,
        }),
      );
    }
  }
  return { records };
}

/** Average of an outer ring's vertices, dropping the repeated closing vertex. */
export function centroidOfRing(ring) {
  if (!Array.isArray(ring) || !ring.length) return null;
  const vertices =
    ring.length > 1 &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1]
      ? ring.slice(0, -1)
      : ring;
  let lon = 0;
  let lat = 0;
  let count = 0;
  for (const vertex of vertices) {
    const x = finiteNumber(vertex?.[0]);
    const y = finiteNumber(vertex?.[1]);
    if (x === null || y === null) continue;
    lon += x;
    lat += y;
    count += 1;
  }
  if (!count) return null;
  return [lon / count, lat / count];
}

/**
 * Louisiana permitted reef areas: polygons published by NOAA NCCOS for LDWF,
 * served as their centre point.
 *
 * @param {object} payload - GeoJSON polygons.
 * @returns {{records: object[]}}
 */
export function normalizeLaReefs(payload) {
  const records = [];
  for (const feature of payload?.features ?? []) {
    const published = feature?.properties ?? {};
    const geometry = feature?.geometry;
    const ring =
      geometry?.type === 'Polygon'
        ? geometry.coordinates?.[0]
        : geometry?.type === 'MultiPolygon'
          ? geometry.coordinates?.[0]?.[0]
          : null;
    const centre = centroidOfRing(ring);
    if (!centre) continue;
    const properties = {};
    const status = trimmed(published.REEF_STATU);
    if (status) properties.status = status;
    properties.area = 'permitted reef area (centre point)';
    const key = trimmed(published.FID) || trimmed(feature.id) || `${centre}`;
    records.push(
      reefRecord({
        key: `la-${key}`,
        lon: centre[0],
        lat: centre[1],
        name: published.NAME,
        state: 'Louisiana',
        stateCode: 'LA',
        depthFeet: published.DEPTH,
        properties,
      }),
    );
  }
  return { records };
}

/**
 * Texas reef sites: centre points joined to their material rows by Site_ID.
 *
 * @param {object} sites - GeoJSON points from the TPWD site layer.
 * @param {object} materials - `f=json` rows of Site_ID/Str_Type.
 * @returns {{records: object[]}}
 */
export function normalizeTxReefs(sites, materials) {
  const bySite = new Map();
  for (const feature of materials?.features ?? []) {
    const published = feature?.attributes ?? feature?.properties ?? {};
    const siteId = trimmed(published.Site_ID);
    const type = trimmed(published.Str_Type);
    if (!siteId || !type) continue;
    const seen = bySite.get(siteId) ?? new Set();
    seen.add(type);
    bySite.set(siteId, seen);
  }
  const records = [];
  for (const feature of sites?.features ?? []) {
    const published = feature?.properties ?? {};
    const coordinates = feature?.geometry?.coordinates;
    const lon = finiteNumber(coordinates?.[0]);
    const lat = finiteNumber(coordinates?.[1]);
    if (lon === null || lat === null) continue;
    const properties = {};
    const types = [...(bySite.get(trimmed(published.Site_ID)) ?? [])];
    if (types.length) properties.material = types.join(', ').slice(0, 120);
    const established = isoDateFromMs(published.Date);
    if (established) properties.established = established;
    const nearPort = trimmed(published.Near_Port);
    if (nearPort) properties.nearPort = nearPort;
    const shore = finiteNumber(published.Shore_Dist);
    if (shore !== null) properties.offshore = `${shore} nmi from shore`;
    const acres = finiteNumber(published.Site_Acres);
    if (acres !== null) properties.acres = `${acres} acres`;
    const key =
      trimmed(published.Site_ID) || trimmed(feature.id) || `${lon},${lat}`;
    records.push(
      reefRecord({
        key: `tx-${key}`,
        lon,
        lat,
        name: published.Site_Name,
        state: 'Texas',
        stateCode: 'TX',
        depthFeet: published.WaterDepth,
        properties,
      }),
    );
  }
  return { records };
}

// ------------------------------------------------------------------- NDBC buoys

/**
 * Station names and types from `activestations.xml`.
 *
 * @param {string} xml - The station document.
 * @returns {{records: object[], dataAsOf: string|null}}
 */
export function parseNdbcStations(xml) {
  const records = [];
  let created = null;
  const createdMatch = /<stations\b[^>]*\bcreated="([^"]*)"/i.exec(text(xml));
  if (createdMatch) {
    const date = /^(\d{4}-\d{2}-\d{2})/.exec(createdMatch[1]);
    created = date ? date[1] : null;
  }
  const pattern = /<station\b([^>]*)\/?>/gi;
  let match;
  while ((match = pattern.exec(text(xml))) !== null) {
    const attributes = match[1];
    const read = (name) =>
      decodeXmlEntities(
        new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(attributes)?.[1],
      );
    const id = trimmed(read('id'));
    if (!id) continue;
    const lon = finiteNumber(read('lon'));
    const lat = finiteNumber(read('lat'));
    const properties = {
      name: trimmed(read('name')) || `Station ${id}`,
      type: trimmed(read('type')),
    };
    records.push({
      key: id.toLowerCase(),
      geometry:
        lon === null || lat === null
          ? { type: 'Point', coordinates: [] }
          : { type: 'Point', coordinates: [round(lon, 4), round(lat, 4)] },
      properties,
      rank: 0,
    });
  }
  return { records, dataAsOf: created };
}

/** Station lookup keyed by upper-case id, from parsed station records. */
export function ndbcStationMap(records) {
  const stations = new Map();
  for (const record of records ?? []) {
    stations.set(String(record.key).toUpperCase(), {
      id: record.key,
      name: record.properties?.name ?? '',
      type: record.properties?.type ?? '',
    });
  }
  return stations;
}

function mm(value) {
  const raw = trimmed(value);
  if (!raw || raw === 'MM') return null;
  return raw;
}

function mmNumber(value) {
  const raw = mm(value);
  if (raw === null) return null;
  const number = Number(raw);
  return Number.isFinite(number) ? number : null;
}

/** `ORANGE BEACH - 44 NM SE of Mobile, AL` -> `Orange Beach`. */
function stationTitle(name) {
  const base = trimmed(name).split(' - ')[0].trim();
  if (!base) return '';
  if (/[A-Z]/.test(base) && !/[a-z]/.test(base)) {
    return base
      .toLowerCase()
      .replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
      .replace(/\b(Of|The|And|At|In|On)\b/g, (word) => word.toLowerCase());
  }
  return base;
}

function knots(metresPerSecond) {
  return Math.round(metresPerSecond * 1.94384);
}

function windText(direction, speed, gust) {
  const parts = [];
  if (speed !== null) parts.push(`at ${knots(speed)} kt`);
  if (gust !== null) parts.push(`gusts ${knots(gust)} kt`);
  if (!parts.length) return direction === null ? null : `${direction}°`;
  const body = parts.join(', ');
  return direction === null ? body : `${direction}° ${body}`;
}

function degrees(value) {
  const number = mmNumber(value);
  return number === null ? null : Math.round(number);
}

function waveText(wvht) {
  if (wvht === null) return null;
  return `${(wvht * FT_PER_M).toFixed(1)} ft (${wvht.toFixed(1)} m)`;
}

function temperatureText(celsius) {
  if (celsius === null) return null;
  return `${((celsius * 9) / 5 + 32).toFixed(1)} °F (${celsius.toFixed(1)} °C)`;
}

/**
 * The latest observation for every reporting station, as the buoy layer's
 * records. Stations whose observation is older than three hours at fetch time
 * are dropped: stale weather is worse than no weather.
 *
 * @param {string} observationsText - latest_obs.txt, CRLF or LF.
 * @param {Map<string, {name: string, type: string}>|object} stations - Lookup
 *   keyed by upper-case station id.
 * @param {number} at - Fetch time, ms epoch.
 * @returns {{records: object[], dataAsOf: string|null}}
 */
export function normalizeNdbcObservations(observationsText, stations, at) {
  const lookup =
    stations instanceof Map
      ? stations
      : new Map(Object.entries(stations ?? {}));
  const records = [];
  let newest = null;
  for (const line of lines(observationsText)) {
    const raw = line.trim();
    if (!raw || raw.startsWith('#')) continue;
    const fields = raw.split(/\s+/);
    if (fields.length < 8) continue;
    const id = fields[0];
    const year = Number(fields[3]);
    const month = Number(fields[4]);
    const day = Number(fields[5]);
    const hour = Number(fields[6]);
    const minute = Number(fields[7]);
    if (![year, month, day, hour, minute].every(Number.isFinite)) continue;
    const observedMs = Date.UTC(year, month - 1, day, hour, minute);
    if (!Number.isFinite(observedMs)) continue;
    const age = Number(at) - observedMs;
    if (age > MAX_OBS_AGE_MS) continue;
    if (age < -OBS_FUTURE_SLACK_MS) continue;
    const station = lookup.get(id.toUpperCase()) ?? null;
    const lat = mmNumber(fields[1]);
    const lon = mmNumber(fields[2]);
    if (lat === null || lon === null) continue;
    const type = trimmed(station?.type).toLowerCase();
    const title = stationTitle(station?.name);
    const properties = {
      name: title ? `${title} (${id})` : `Buoy ${id}`,
      kind: type === '' || type === 'buoy' ? 'Weather buoy' : 'Coastal station',
    };
    const wind = windText(
      degrees(fields[8]),
      mmNumber(fields[9]),
      mmNumber(fields[10]),
    );
    if (wind) properties.wind = wind;
    const waves = waveText(mmNumber(fields[11]));
    if (waves) properties.waves = waves;
    const dominant = mm(fields[12]);
    if (dominant) properties.dominantPeriod = `${dominant} s`;
    const average = mm(fields[13]);
    if (average) properties.averagePeriod = `${average} s`;
    const waveDirection = degrees(fields[14]);
    if (waveDirection !== null)
      properties.waveDirection = `from ${waveDirection}°`;
    const pressure = mm(fields[15]);
    if (pressure) properties.pressureHpa = `${pressure} hPa`;
    const airTemp = mmNumber(fields[17]);
    if (airTemp !== null) properties.airTemp = temperatureText(airTemp);
    const waterTemp = mmNumber(fields[18]);
    if (waterTemp !== null) properties.waterTemp = temperatureText(waterTemp);
    properties.observed = `${new Date(observedMs)
      .toISOString()
      .slice(0, 16)
      .replace('T', ' ')} UTC`;
    properties.__gevObservedMs = observedMs;
    properties.website = `https://www.ndbc.noaa.gov/station_page.php?station=${id.toLowerCase()}`;
    properties.__gevKind = 'buoy';
    properties.__gevDepthM = null;
    properties.__gevSource = 'noaa-ndbc';
    newest = Math.max(newest ?? 0, observedMs);
    records.push(pointRecord(id.toLowerCase(), lon, lat, properties, 0));
  }
  return { records, dataAsOf: newest ? isoDateFromMs(newest) : null };
}
