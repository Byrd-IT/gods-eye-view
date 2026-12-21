// Byrd-IT: server-side proxy for the owner-approved GEV photo coverage page.
//
// Browser routes, all behind the same trusted-proxy identity the plan library
// uses (`libraryIdentity`: X-GEV-User only from a GEV_TRUSTED_PROXIES peer):
//
//   GET  /api/byrdit/coverage                 static model list + builds
//   GET  /api/byrdit/coverage/models          static model list + builds
//   GET  /api/byrdit/coverage/:model/model.json
//   GET  /api/byrdit/coverage/:model/photos.json
//   GET  /api/byrdit/coverage/:model/cells.json
//   GET  /api/byrdit/coverage/:model/points.bin
//   GET  /api/byrdit/coverage/:model/thumbs/<name>.jpg
//   GET  /api/byrdit/coverage/:model/keepsets.json
//   GET  /api/byrdit/coverage/:model/keepsets/:id.json|:id.train_exclude.txt
//   POST /api/byrdit/coverage/:model/keepsets
//
// Upstream is the origin named by GEV_COVERAGE_ORIGIN in the private settings
// file, one credential path segment, then `/cov/<model>/...`:
//
//   <origin>/<credential>/cov/<model>/...
//
// The origin is required: unset or malformed, the proxy answers 503
// `coverage-unavailable`, logs one fixed line and makes no request at all
// (fail closed — an alias can never quietly become a real destination). The
// example address in this file (203.0.113.103) is from the documentation range
// and reaches nothing.
//
// The credential is read per request from /etc/gods-eye-view/coverage-token
// and is never sent to the browser, written to a log, carried in an error,
// placed in a redirect, or accepted from a request.
// The origin and the upstream paths are built here; a browser can never choose
// an origin, and every 3xx from upstream is refused. Only the fixed upstream
// headers below are sent; no browser header is forwarded.
//
// The upstream denies cov/index.json, so the list is local and explicit:
// s4_today, s6_shop800, nov16plus. `state: 'configured'` says only that this
// proxy knows the model; it is not a claim about upstream health.
//
// Discovered COLMAP map builds (ids cm_sN_<10 hex>) come from a manifest file,
// ~/gev-data/coverage-builds.json by default, or the path in the
// GEV_COVERAGE_BUILDS_FILE env var. Only ids listed in a valid manifest are
// proxied; a missing, oversize or malformed manifest means no builds. The
// manifest path and content are never echoed into a response or log.
//
// Splat cameras come from a second manifest, ~/gev-data/splat-cameras.json by
// default or the path in GEV_SPLAT_CAMERAS_FILE. It maps a splat overlay layer
// (id shape `odm-...`) to the coverage model that holds that splat's cameras.
// It is listed as `splats` beside `models`/`builds`, and a model it lists is
// proxied exactly like a build. Same rules: a missing, oversize or malformed
// manifest means no splats, and its path/content never reach a response or a
// log. `splats` is omitted from the list body when there are none, so the
// pre-splat body shape is unchanged for callers that have no manifest.
//
// The same splat cameras manifest may carry an optional `ranch_maps` block:
// the published ranch map versions with `current` naming one of them. It is
// listed as `ranchMaps: {current, versions}` only when a valid block exists,
// and its `build` links never widen the proxy allowlist. The publisher records
// why a ranch version has no coverage in the BUILDS manifest's optional
// `unavailable_versions` map (version -> reason), not in the splat manifest.
// Those reasons are joined into the `ranchMaps` block for listed versions
// only, sanitized, and omitted when empty, so the panel's tooltip can say why
// a version has no coverage. The `splats` listing is never touched by the
// join.
//
// NAS source (default). The overlays are published to the NAS by a separate
// publisher, so the assets are read off the mount instead of proxied:
//
//   GEV_COVERAGE_NAS_ROOT  /mnt/example_share/map_builds by default
//   GEV_COVERAGE_SOURCE    `nas` (default, and any unknown value),
//                          `nas-then-proxy` (NAS first, old proxy when the
//                          overlay is not on the NAS or the NAS is down),
//                          `proxy` (the old behaviour only)
//
// An overlay folder is
// `<root>/ranch_site/<version>/cov/<model>` or `<root>/_coverage/<model>`.
// The first shape comes from the validated `nas` value a builds manifest row
// may carry (never from a request); `_coverage/<model>` is the fixed fallback
// for every other model. A folder is served only when it holds the
// publisher's `cov-publish.json` stamp, so a half-copied overlay is missing,
// not broken. In NAS mode the credential file is never read and no request
// leaves the host. The browser body is unchanged: `nas` is never listed.

import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readResponseBytesCapped } from '../../providers/common/http.js';
import { admitsStateChange } from '../planLibrary/api.js';
import { libraryIdentity } from '../planLibrary/identity.js';
import {
  COVERAGE_NAS_ROOT_ENV,
  DEFAULT_COVERAGE_NAS_ROOT,
  coverageSource,
  createNasReader,
  isCoverageNasRel,
} from './nasStore.js';

export const COVERAGE_API_PREFIX = '/api/byrdit/coverage';
/**
 * An EXAMPLE origin, from the documentation range (TEST-NET-3): it reaches nothing. The real origin is read
 * ONCE per handler from the private settings file (`.env`, never committed) under GEV_COVERAGE_ORIGIN, and
 * there is no fallback to this value: with no usable setting the proxy fails closed. The value is never taken
 * from a request, so a browser can still never choose an origin.
 */
export const COVERAGE_ORIGIN = 'http://203.0.113.103:8791';
export const COVERAGE_ORIGIN_ENV = 'GEV_COVERAGE_ORIGIN';

/**
 * The configured origin: a plain `http(s)://host[:port]` with no path, credentials, query or fragment.
 * Unset, empty or malformed is `null` — the caller must refuse the request rather than pick a destination.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|null}
 */
export function coverageOrigin(env) {
  const raw = env?.[COVERAGE_ORIGIN_ENV];
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    const plain =
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.pathname === '/' || url.pathname === '');
    return plain ? url.origin : null;
  } catch {
    return null;
  }
}
/** The S4 runtime's credential file. */
export const COVERAGE_TOKEN_PATH = '/etc/gods-eye-view/coverage-token';

/** Only these model directories exist; cov/index.json is denied upstream. */
export const COVERAGE_MODEL_IDS = Object.freeze([
  's4_today',
  's6_shop800',
  'nov16plus',
]);
export const COVERAGE_MODELS = Object.freeze(
  COVERAGE_MODEL_IDS.map((id) => Object.freeze({ id, state: 'configured' })),
);

export const COVERAGE_BUILDS_ENV = 'GEV_COVERAGE_BUILDS_FILE';
export const COVERAGE_BUILD_ID = /^cm_s[0-9]{1,2}_[0-9a-f]{10}$/;
export const COVERAGE_BUILDS_MAX_BYTES = 1024 * 1024;
export const COVERAGE_BUILDS_MAX = 500;
const BUILD_HOST = /^S[0-9]{1,2}$/;
const BUILD_TIME = /^\d{4}-\d{2}-\d{2}T[0-9:.+Z-]{0,30}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/;

function validBuild(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
  if (typeof b.id !== 'string' || !COVERAGE_BUILD_ID.test(b.id)) return null;
  if (
    typeof b.label !== 'string' ||
    b.label.length < 1 ||
    b.label.length > 160 ||
    CONTROL.test(b.label)
  )
    return null;
  if (typeof b.host !== 'string' || !BUILD_HOST.test(b.host)) return null;
  if (!int(b.photos, 0, 10_000_000) || !int(b.placed, 0, 10_000_000))
    return null;
  if (b.placed > b.photos) return null;
  for (const k of ['finished', 'built_at'])
    if (typeof b[k] !== 'string' || !BUILD_TIME.test(b[k])) return null;
  if (!int(b.parts, 1, 64)) return null;
  // The NAS overlay path is optional: a row without one (or with a value that
  // is not exactly this id's published shape) is still listed and simply falls
  // to `_coverage/<id>`. It never reaches the browser.
  const nas = isCoverageNasRel(b.nas, b.id) ? b.nas : null;
  return {
    id: b.id,
    label: b.label,
    host: b.host,
    photos: b.photos,
    placed: b.placed,
    finished: b.finished,
    built_at: b.built_at,
    parts: b.parts,
    // Omitted when there is none, so the shape of a pre-NAS row — and every
    // caller that compares rows — is unchanged.
    ...(nas ? { nas } : {}),
  };
}

/**
 * Read and validate the builds manifest. Never throws; any problem with the
 * file means no builds.
 * @param {string} file
 * @returns {object[]}
 */
export function readCoverageBuilds(file) {
  const doc = readBuildsDoc(file);
  if (!doc) return [];
  const out = [];
  const seen = new Set();
  for (const raw of doc.builds.slice(0, COVERAGE_BUILDS_MAX)) {
    const b = validBuild(raw);
    if (!b || seen.has(b.id)) continue;
    seen.add(b.id);
    out.push(b);
  }
  return out;
}

/**
 * Parse the builds manifest once, with the same file-size and schema rules the
 * builds reader uses. Returns the raw document only when it is trustworthy.
 * @param {string} file
 * @returns {{builds: unknown[], unavailable_versions?: unknown} | null}
 */
function readBuildsDoc(file) {
  try {
    if (typeof file !== 'string' || !file) return null;
    const st = statSync(file);
    if (!st.isFile() || st.size > COVERAGE_BUILDS_MAX_BYTES) return null;
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (
      !doc ||
      doc.schema !== 'gev-coverage-builds/1' ||
      !Array.isArray(doc.builds)
    )
      return null;
    return doc;
  } catch {
    return null;
  }
}

/**
 * The publisher's optional `unavailable_versions` map from the BUILDS
 * manifest: ranch version -> sanitized reason it cannot be opened. This is the
 * only place those reasons are read; the models route joins them into the
 * ranch maps block for versions that block lists, so a reason can never name
 * an unlisted version. Never throws: a missing or malformed file/map is an
 * empty map, and the response keeps the pre-tooltip shape.
 * @param {string} file
 * @returns {Record<string, string>}
 */
export function readCoverageUnavailable(file) {
  const doc = readBuildsDoc(file);
  if (!doc) return {};
  const raw = doc.unavailable_versions;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let kept = 0;
  for (const [version, value] of Object.entries(raw)) {
    if (kept >= COVERAGE_RANCH_MAPS_MAX) break;
    if (!RANCH_VERSION_ID.test(version)) continue;
    const reason = sanitizeRanchReason(value);
    if (!reason) continue;
    out[version] = reason;
    kept += 1;
  }
  return out;
}

function buildsFileFor(env) {
  const v = env?.[COVERAGE_BUILDS_ENV];
  return typeof v === 'string' && v
    ? v
    : path.join(os.homedir(), 'gev-data', 'coverage-builds.json');
}

/** A reader that re-parses only when the file's mtime or size changes. */
function cachedBuildsReader(env) {
  let key = null;
  let value = [];
  return () => {
    const file = buildsFileFor(env);
    let k;
    try {
      const st = statSync(file);
      k = `${file}|${st.mtimeMs}|${st.size}`;
    } catch {
      key = null;
      value = [];
      return value;
    }
    if (k !== key) {
      value = readCoverageBuilds(file);
      key = k;
    }
    return value;
  };
}

/** Same cache discipline for the sanitized reasons in the BUILDS manifest. */
function cachedUnavailableReader(env) {
  let key = null;
  let value = {};
  return () => {
    const file = buildsFileFor(env);
    let k;
    try {
      const st = statSync(file);
      k = `${file}|${st.mtimeMs}|${st.size}`;
    } catch {
      key = null;
      value = {};
      return value;
    }
    if (k !== key) {
      value = readCoverageUnavailable(file);
      key = k;
    }
    return value;
  };
}

// ---- splat cameras (splat overlay layer -> coverage model) ----

export const COVERAGE_SPLATS_ENV = 'GEV_SPLAT_CAMERAS_FILE';
/** Same shape as the upstream S3 server's COV_ID_RE. */
export const SPLAT_CAMERA_MODEL_ID = /^[a-z0-9][a-z0-9_-]{0,40}$/;
/** A splat overlay layer id, e.g. `odm-sp-t2-w9o00-10k`. */
export const SPLAT_LAYER_ID = /^odm-[a-z0-9][a-z0-9-]{0,100}$/;
export const COVERAGE_SPLATS_MAX_BYTES = 1024 * 1024;
export const COVERAGE_SPLATS_MAX = 2000;
const SPLAT_SCHEMA = 'gev-splat-cameras/1';

function validSplat(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
  if (typeof s.layer !== 'string' || !SPLAT_LAYER_ID.test(s.layer)) return null;
  if (typeof s.model !== 'string' || !SPLAT_CAMERA_MODEL_ID.test(s.model))
    return null;
  if (
    typeof s.label !== 'string' ||
    s.label.length < 1 ||
    s.label.length > 160 ||
    CONTROL.test(s.label)
  )
    return null;
  if (!int(s.photos, 0, 10_000_000)) return null;
  return { layer: s.layer, model: s.model, label: s.label, photos: s.photos };
}

/**
 * Read and validate the splat cameras manifest. Never throws; any problem with
 * the file means no splats. An invalid row is dropped on its own, and a
 * duplicated `layer` keeps the first row.
 * @param {string} file
 * @returns {{layer: string, model: string, label: string, photos: number}[]}
 */
export function readSplatCameras(file) {
  try {
    if (typeof file !== 'string' || !file) return [];
    const st = statSync(file);
    if (!st.isFile() || st.size > COVERAGE_SPLATS_MAX_BYTES) return [];
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (
      !doc ||
      doc.schema !== SPLAT_SCHEMA ||
      !Array.isArray(doc.layers)
    )
      return [];
    const out = [];
    const seen = new Set();
    for (const raw of doc.layers.slice(0, COVERAGE_SPLATS_MAX)) {
      const s = validSplat(raw);
      if (!s || seen.has(s.layer)) continue;
      seen.add(s.layer);
      out.push(s);
    }
    return out;
  } catch {
    return [];
  }
}

function splatCamerasFileFor(env) {
  const v = env?.[COVERAGE_SPLATS_ENV];
  return typeof v === 'string' && v
    ? v
    : path.join(os.homedir(), 'gev-data', 'splat-cameras.json');
}

/** A reader that re-parses only when the file's mtime or size changes. */
function cachedSplatsReader(env) {
  let key = null;
  let value = [];
  return () => {
    const file = splatCamerasFileFor(env);
    let k;
    try {
      const st = statSync(file);
      k = `${file}|${st.mtimeMs}|${st.size}`;
    } catch {
      key = null;
      value = [];
      return value;
    }
    if (k !== key) {
      value = readSplatCameras(file);
      key = k;
    }
    return value;
  };
}

// ---- ranch maps (published map builds, CURRENT first) ----

/**
 * A published ranch map version name, e.g. `ranch-grow-1126-044413-b9a88a`.
 * `parent` uses the same shape.
 */
export const RANCH_VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
export const COVERAGE_RANCH_MAPS_MAX = 200;
const RANCH_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RANCH_DAYS_MAX = 1_000_000;
/** Longest unavailable reason copied from the manifest into the panel tooltip. */
export const COVERAGE_RANCH_REASON_MAX = 200;

/**
 * A publisher's human-readable "unavailable" reason, made safe for a tooltip:
 * control characters collapse to spaces, whitespace runs to one space, the
 * ends are trimmed, and the result is capped. A non-string, an empty result or
 * a blank one is null, so the caller keeps the generic text.
 * @param {unknown} value
 * @returns {string|null}
 */
export function sanitizeRanchReason(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const clean = value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (clean.length <= COVERAGE_RANCH_REASON_MAX) return clean;
  return `${clean.slice(0, COVERAGE_RANCH_REASON_MAX - 1).trimEnd()}…`;
}

function validDateString(value) {
  return typeof value === 'string' && RANCH_DATE.test(value);
}

function validPublished(value) {
  return (
    typeof value === 'string' &&
    value.length <= 40 &&
    !Number.isNaN(Date.parse(value))
  );
}

/**
 * One ranch map version row. An invalid `parent` degrades to null (the row is
 * still useful); an invalid `version` drops the row.
 * @param {unknown} raw
 */
function validRanchVersion(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
  if (typeof raw.version !== 'string' || !RANCH_VERSION_ID.test(raw.version))
    return null;
  if (typeof raw.current !== 'boolean') return null;
  if (!int(raw.photos, 0, 10_000_000)) return null;
  const parent =
    typeof raw.parent === 'string' && RANCH_VERSION_ID.test(raw.parent)
      ? raw.parent
      : null;
  let published = null;
  if (raw.published !== null && raw.published !== undefined) {
    if (!validPublished(raw.published)) return null;
    published = raw.published;
  }
  const capture = (value) => {
    if (value === null || value === undefined) return null;
    return validDateString(value) ? value : undefined;
  };
  const first = capture(raw.capture_first);
  const last = capture(raw.capture_last);
  if (first === undefined || last === undefined) return null;
  if (!int(raw.capture_days, 0, RANCH_DAYS_MAX)) return null;
  const build =
    typeof raw.build === 'string' && COVERAGE_BUILD_ID.test(raw.build)
      ? raw.build
      : null;
  return {
    version: raw.version,
    current: raw.current,
    photos: raw.photos,
    parent,
    published,
    capture_first: first,
    capture_last: last,
    capture_days: raw.capture_days,
    build,
  };
}

/**
 * Read the published ranch map versions from the splat cameras manifest's
 * optional `ranch_maps` key. Never throws; a missing file, a foreign schema or
 * no valid row means null, so a `/models` body without ranch maps is exactly
 * the pre-ranch one. Only the FIRST row flagged `current` can be current, and
 * only when the document's `current` names it; otherwise `current` is null.
 * A `build` listed here does NOT widen the proxy allowlist.
 * @param {string} file
 * @returns {{current: string|null, versions: object[]} | null}
 */
export function readRanchMaps(file) {
  try {
    if (typeof file !== 'string' || !file) return null;
    const st = statSync(file);
    if (!st.isFile() || st.size > COVERAGE_SPLATS_MAX_BYTES) return null;
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (!doc || doc.schema !== SPLAT_SCHEMA) return null;
    const block = doc.ranch_maps;
    if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
    if (!Array.isArray(block.versions)) return null;
    const rows = [];
    const seen = new Set();
    for (const raw of block.versions.slice(0, COVERAGE_RANCH_MAPS_MAX)) {
      const row = validRanchVersion(raw);
      if (!row || seen.has(row.version)) continue;
      seen.add(row.version);
      rows.push(row);
    }
    if (!rows.length) return null;
    let current =
      typeof block.current === 'string' && RANCH_VERSION_ID.test(block.current)
        ? block.current
        : null;
    let claimed = false;
    for (const row of rows) {
      if (!row.current) continue;
      if (!claimed && current !== null && row.version === current) {
        claimed = true;
        continue;
      }
      row.current = false;
    }
    if (!claimed) current = null;
    // `unavailable_versions` is not read here: the publisher writes it in the
    // BUILDS manifest, and the models route joins it into this block for the
    // listed versions only. Reading it from this manifest as well would let a
    // second, stale copy win, so the pre-tooltip `{current, versions}` shape
    // is exactly what this reader returns.
    return { current, versions: rows };
  } catch {
    return null;
  }
}

/** A reader that re-parses only when the file's mtime or size changes. */
function cachedRanchMapsReader(env) {
  let key = null;
  let value = null;
  return () => {
    const file = splatCamerasFileFor(env);
    let k;
    try {
      const st = statSync(file);
      k = `${file}|${st.mtimeMs}|${st.size}`;
    } catch {
      key = null;
      value = null;
      return value;
    }
    if (k !== key) {
      value = readRanchMaps(file);
      key = k;
    }
    return value;
  };
}

/** Upstream fetch deadline. */
export const COVERAGE_UPSTREAM_TIMEOUT_MS = 15_000;
/** Largest keepsets POST body this proxy accepts. */
export const COVERAGE_POST_BODY_BYTES = 1024 * 1024;
/** Longest request target this proxy considers. */
export const COVERAGE_MAX_TARGET_BYTES = 1024;


/**
 * Per-asset response caps. These are deliberate, conservative limits, not
 * values learned from the origin: a coverage model that needs a larger
 * points.bin or photos.json should raise the constant (or the handler's
 * `limits` option) rather than removing the cap.
 *
 * `cells.json` and `photos.json` are measured on what is actually sent: when the
 * NAS copy carries a compact sidecar (the publisher's lossless
 * gev-cov-compact/1 envelope, see cov_nas_publish.py), nasStore hands that out
 * and this cap is the sidecar's cap. The raw document stays on the NAS for other
 * consumers and may be larger; it is only read when no sidecar exists, and then
 * it must fit these same caps.
 */
export const COVERAGE_ASSET_LIMITS = Object.freeze({
  'model.json': 2 * 1024 * 1024,
  'photos.json': 64 * 1024 * 1024,
  'cells.json': 64 * 1024 * 1024,
  'points.bin': 64 * 1024 * 1024,
  thumbs: 8 * 1024 * 1024,
  keepsets: 4 * 1024 * 1024,
});

const JSON_ASSETS = new Set([
  'model.json',
  'photos.json',
  'cells.json',

]);

const IMAGE_BY_EXT = Object.freeze({
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
});
const IMAGE_TYPES = new Set(Object.values(IMAGE_BY_EXT));

/** Error messages are fixed strings: no path, URL or credential can enter one. */
const MESSAGES = Object.freeze({
  'bad-target': 'The request target is malformed',
  'no-identity': 'No library identity',
  csrf: 'Missing or foreign request origin',
  'not-found': 'No such coverage route',
  method: 'Method not allowed',
  'too-large': 'The request is too large',
  'unsupported-media': 'The request body must be JSON',
  'client-aborted': 'The request was aborted',
  'coverage-unavailable': 'The coverage service is unavailable',
  'upstream-timeout': 'The coverage origin timed out',
  'upstream-redirect': 'The coverage origin redirected',
  'upstream-refused': 'The coverage origin refused the request',
  'upstream-too-large': 'The coverage origin response is too large',
  'upstream-leak': 'The coverage origin response was refused',
  'upstream-error': 'The coverage origin failed',
  'nas-missing': 'Map data is not on the NAS yet',
  'nas-unreachable': 'Map storage is not reachable',
  'nas-too-large': 'The map data file is too large',
  'nas-unwritable': 'The keep set folder is not writable',
  'bad-keepset': 'The keep set is invalid',
  'owner-only': 'Only the owner can save keep sets',
  internal: 'Internal error',
});

/** The error codes worth a sanitized log line. */
const LOGGABLE = new Set([
  'internal',
  'upstream-error',
  'upstream-redirect',
  'upstream-leak',
  'upstream-timeout',
  'upstream-too-large',
  'upstream-refused',
  'nas-unreachable',
  'nas-too-large',
  'nas-unwritable',
]);

/** NAS codes are logged as `coverage nas: …`, proxy codes as before. */
const NAS_CODES = new Set([
  'nas-missing',
  'nas-unreachable',
  'nas-too-large',
  'nas-unwritable',
]);

export class CoverageError extends Error {
  /**
   * @param {string} code
   * @param {number} status
   * @param {Record<string, string>} [headers]
   */
  constructor(code, status, headers = undefined) {
    super(MESSAGES[code] ?? MESSAGES.internal);
    this.name = 'CoverageError';
    this.code = code;
    this.status = status;
    this.headers = headers;
  }
}

/** A credential is one URL-safe path segment; `.`/`..` are not credentials. */
const SAFE_TOKEN = /^[A-Za-z0-9._~+=-]{1,512}$/;
export function isSafeCoverageToken(value) {
  return (
    typeof value === 'string' &&
    SAFE_TOKEN.test(value) &&
    !value.startsWith('.')
  );
}

/** A model/asset/keepset path segment: printable, bounded, no dot-files. */
const SAFE_SEGMENT = /^[A-Za-z0-9._~+=-]{1,128}$/;
export function isSafeCoverageSegment(value) {
  return (
    typeof value === 'string' &&
    SAFE_SEGMENT.test(value) &&
    !value.startsWith('.')
  );
}

/**
 * The credential as read from disk, trimmed. Production always uses the fixed
 * path; the optional argument exists only so a test can point at a synthetic
 * file. The credential value never comes from the environment or a request.
 * @param {string} [file]
 * @returns {string}
 */
export function defaultReadToken(file = COVERAGE_TOKEN_PATH) {
  return readFileSync(file, 'utf8').trim();
}

const PREFIX_SEGMENTS = Object.freeze(
  COVERAGE_API_PREFIX.split('/').filter(Boolean),
);
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const COVERAGE_TARGET = new RegExp(
  `^(?:[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*)?${escapeRegExp(
    COVERAGE_API_PREFIX,
  )}(?=[/?#]|$)`,
);
const TARGET_PARTS =
  /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)?([^?#]*)(?:\?([^#]*))?$/;

/** Whether a raw request target names this API (origin-form or absolute-form). */
export function isCoverageTarget(raw) {
  return typeof raw === 'string' && COVERAGE_TARGET.test(raw);
}

/**
 * Parse a raw request target into route segments.
 *
 * Percent escapes, backslashes, fragments, any query and control characters
 * are refused outright. Dot segments (literal or encoded) can therefore never
 * reach the upstream URL: the only accepted characters are the URL-unreserved
 * set plus `+` and `=`, and a segment may not begin with a dot.
 *
 * @param {unknown} raw
 * @returns {{ rest: string[] } | { bad: true } | null} null = not this API
 */
export function parseCoverageTarget(raw) {
  if (!isCoverageTarget(raw)) return null;
  // Reject traversal/encoding tricks before any URL parser can normalize them
  // away (`/a/../b` becomes `/b` in WHATWG URL).
  if (
    raw.length > COVERAGE_MAX_TARGET_BYTES ||
    raw.includes('%') ||
    raw.includes('\\') ||
    raw.includes('#') ||
    /[\u0000-\u001f\u007f]/.test(raw)
  )
    return { bad: true };
  const match = TARGET_PARTS.exec(raw);
  if (!match) return { bad: true };
  if (match[2]) return { bad: true }; // a query string is not part of this API
  const parts = match[1].split('/');
  if (parts[0] !== '') return { bad: true };
  parts.shift();
  if (parts.at(-1) === '') parts.pop();
  if (parts.length < PREFIX_SEGMENTS.length) return { bad: true };
  for (let index = 0; index < PREFIX_SEGMENTS.length; index += 1) {
    if (parts[index] !== PREFIX_SEGMENTS[index]) return { bad: true };
  }
  const rest = parts.slice(PREFIX_SEGMENTS.length);
  if (rest.some((part) => !isSafeCoverageSegment(part))) return { bad: true };
  return { rest };
}

function limitFor(name, overrides) {
  const candidate = Number(overrides?.[name]);
  return Number.isSafeInteger(candidate) && candidate > 0
    ? candidate
    : COVERAGE_ASSET_LIMITS[name];
}

/**
 * Match the route segments after /api/byrdit/coverage. Unknown paths return
 * null (404); this is a closed allowlist, never a passthrough.
 *
 * A model id is accepted when it is one of the static ids, a build id listed
 * in the builds manifest, or a model listed in the splat cameras manifest.
 * @param {string[]} rest
 * @param {Record<string, unknown>} limits
 * @param {Set<string>} [buildIds]
 * @param {Set<string>} [splatIds]
 */
export function matchCoverageRoute(
  rest,
  limits = {},
  buildIds = new Set(),
  splatIds = new Set(),
) {
  if (!rest.length || (rest.length === 1 && rest[0] === 'models')) {
    return { kind: 'models', allow: ['GET'] };
  }
  const [model, ...tail] = rest;
  const known =
    typeof model === 'string' &&
    (COVERAGE_MODEL_IDS.includes(model) ||
      (COVERAGE_BUILD_ID.test(model) && buildIds.has(model)) ||
      (SPLAT_CAMERA_MODEL_ID.test(model) && splatIds.has(model)));
  if (!known || !tail.length) return null;
  const name = tail.join('/');
  if (tail.length === 1 && JSON_ASSETS.has(name)) {
    return {
      kind: 'json',
      model,
      upstream: ['cov', model, name],
      maxBytes: limitFor(name, limits),
      allow: ['GET'],
    };
  }
  if (tail.length === 1 && name === 'points.bin') {
    return {
      kind: 'binary',
      model,
      upstream: ['cov', model, name],
      maxBytes: limitFor(name, limits),
      allow: ['GET'],
    };
  }
  if (tail[0] === 'thumbs') {
    if (tail.length !== 2 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.jpg$/.test(tail[1]))
      return null;
    return {
      kind: 'thumb',
      model,
      upstream: ['cov', model, ...tail],
      maxBytes: limitFor('thumbs', limits),
      allow: ['GET'],
    };
  }
  if (tail.length === 1 && tail[0] === 'keepsets.json') {
    return { kind: 'keepsets', model, upstream: ['cov', model, 'keepsets.json'], maxBytes: limitFor('keepsets', limits), allow: ['GET'] };
  }
  if (tail.length === 1 && tail[0] === 'keepsets') {
    return { kind: 'keepsets', model, upstream: ['cov', model, 'keepsets'], maxBytes: limitFor('keepsets', limits), allow: ['POST'] };
  }
  if (tail.length === 2 && tail[0] === 'keepsets' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(?:json|train_exclude\.txt)$/.test(tail[1])) {
    return { kind: tail[1].endsWith('.txt') ? 'text' : 'keepset', model, upstream: ['cov', model, 'keepsets', tail[1]], maxBytes: limitFor('keepsets', limits), allow: ['GET'] };
  }
  return null;
}

function sendJson(res, status, body, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  for (const [name, value] of Object.entries(headers))
    res.setHeader(name, value);
  res.end(JSON.stringify(body));
}

function sendEmpty(res, status) {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end();
}

function sendBytes(res, status, bytes, contentType) {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('content-type', contentType);
  res.setHeader('content-length', String(bytes.length));
  res.setHeader('cache-control', 'private, no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(bytes);
}

/**
 * A thumbs extension decides the type first; only raster upstream types are
 * trusted, so an upstream `image/svg+xml` (or `text/html`) never reaches the
 * browser as itself.
 */
function thumbContentType(route, upstreamType) {
  const last = route.upstream.at(-1);
  const dot = last.lastIndexOf('.');
  const extension = dot === -1 ? '' : last.slice(dot + 1).toLowerCase();
  if (IMAGE_BY_EXT[extension]) return IMAGE_BY_EXT[extension];
  const type = String(upstreamType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return IMAGE_TYPES.has(type) ? type : 'application/octet-stream';
}

/** Read a keepsets POST body without ever buffering more than `limit` bytes. */
function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) {
        // Drain up to one more limit so the 413 can reach the client, then cut
        // an endless body off.
        size += chunk.length;
        if (size > limit * 2) req.destroy();
        return;
      }
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(new CoverageError('too-large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks, size));
    });
    req.on('error', () => reject(new CoverageError('client-aborted', 499)));
    // A client that leaves mid-body must settle the promise; the rejected
    // answer is discarded because its response socket is already gone.
    req.on('close', () => reject(new CoverageError('client-aborted', 499)));
  });
}

/** Drop a response body we will not read; never let that cleanup throw. */
async function discardBody(response) {
  try {
    await response.body?.cancel?.();
  } catch {
    // A body that cannot be cancelled is already unusable to the caller.
  }
}

/**
 * Fetch one path from the configured origin. The origin is required and has no
 * default: a caller with no configured origin gets `coverage-unavailable`
 * before any request is made. Never follows redirects, never copies
 * an upstream header, and refuses any success body that contains the
 * credential. Every credential `isSafeCoverageToken` accepts is scanned,
 * including short values: a reflection is refused closed rather than risk
 * forwarding one to the browser.
 */
async function callUpstream({
  origin: upstreamOrigin,
  res,
  method,
  token,
  segments,
  body,
  maxBytes,
  json,
  fetchImpl,
  timeoutMs,
}) {
  if (typeof upstreamOrigin !== 'string' || !upstreamOrigin)
    throw new CoverageError('coverage-unavailable', 503);
  const url = `${upstreamOrigin}/${token}/${segments.join('/')}`;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on?.('close', onClose);
  const headers = {
    Accept: json ? 'application/json' : '*/*',
    'User-Agent': 'gods-eye-view-coverage-proxy/1.0',
  };
  if (method === 'POST') headers['Content-Type'] = 'application/json';
  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        redirect: 'manual',
        signal: controller.signal,
        ...(method === 'POST' ? { body } : {}),
      });
    } catch (error) {
      if (timedOut) throw new CoverageError('upstream-timeout', 504);
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError')
        throw new CoverageError('upstream-timeout', 504);
      throw new CoverageError('upstream-error', 502);
    }

    if (response.status >= 300 && response.status < 400) {
      await discardBody(response);
      throw new CoverageError('upstream-redirect', 502);
    }
    if (response.redirected) {
      await discardBody(response);
      throw new CoverageError('upstream-redirect', 502);
    }
    if (response.url) {
      let origin = null;
      try {
        origin = new URL(response.url).origin;
      } catch {
        origin = null;
      }
      if (origin !== upstreamOrigin) {
        await discardBody(response);
        throw new CoverageError('upstream-redirect', 502);
      }
    }
    if (response.status === 404) {
      await discardBody(response);
      throw new CoverageError('not-found', 404);
    }
    // 206 would hand the browser a partial object as if it were whole; other
    // non-2xx statuses are refusals whose body must never reach the browser.
    if (response.status === 206 || !response.ok) {
      await discardBody(response);
      throw new CoverageError('upstream-refused', 502);
    }
    if (method === 'GET' && response.status !== 200) {
      await discardBody(response);
      throw new CoverageError('upstream-refused', 502);
    }

    const bytes = await readResponseBytesCapped(
      response,
      maxBytes,
      controller.signal,
    );
    const bodyBytes = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    );
    // Scan for every accepted credential, however short. A token is a
    // credential regardless of length, and a false positive is a refused
    // response (fail closed), never a leaked one.
    if (bodyBytes.includes(Buffer.from(token, 'utf8'))) {
      throw new CoverageError('upstream-leak', 502);
    }
    return {
      status: response.status,
      bytes,
      contentType: response.headers.get('content-type'),
    };
  } catch (error) {
    if (error instanceof CoverageError) throw error;
    if (error?.code === 'RESPONSE_TOO_LARGE')
      throw new CoverageError('upstream-too-large', 502);
    if (timedOut) throw new CoverageError('upstream-timeout', 504);
    throw new CoverageError('upstream-error', 502);
  } finally {
    clearTimeout(timer);
    res.off?.('close', onClose);
  }
}

function readList(read, fallback = []) {
  try {
    const got = read();
    return Array.isArray(got) ? got : fallback;
  } catch {
    return fallback;
  }
}

/** A ranch maps block, or null. An injected reader must not break the route. */
function readRanchMapsBlock(read) {
  try {
    const got = read();
    return got && typeof got === 'object' && Array.isArray(got.versions)
      ? got
      : null;
  } catch {
    return null;
  }
}

/** The sanitized unavailable map, or {}. An injected reader cannot break it. */
function readUnavailableMap(read) {
  try {
    const got = read();
    return got && typeof got === 'object' && !Array.isArray(got) ? got : {};
  } catch {
    return {};
  }
}

/**
 * Join the builds manifest's reasons into the ranch maps block. Only a version
 * the block itself lists can get a reason, the reason is sanitized again (an
 * injected reader is untrusted), and the key is omitted whole when there is
 * nothing to say — so a pre-tooltip manifest keeps the exact shape. The splat
 * listing is not part of this object and is never modified.
 * @param {{current: string|null, versions: object[]}} ranchMaps
 * @param {Record<string, unknown>} unavailable
 */
function withUnavailableReasons(ranchMaps, unavailable) {
  const listed = new Set(ranchMaps.versions.map((row) => row?.version));
  const reasons = {};
  for (const [version, value] of Object.entries(unavailable)) {
    if (!listed.has(version) || !RANCH_VERSION_ID.test(version)) continue;
    const reason = sanitizeRanchReason(value);
    if (reason) reasons[version] = reason;
  }
  return Object.keys(reasons).length
    ? { ...ranchMaps, unavailable_versions: reasons }
    : ranchMaps;
}

/**
 * Serve one matched route from the NAS overlay folder.
 *
 * The only files it can name are the ones matchCoverageRoute() already
 * allowed, joined from its fixed `upstream` segments, so a browser still
 * cannot choose a path. The response caps are the same as the proxy's.
 */
async function serveFromNas({ req, res, matched, write, identity, builds, options }) {
  // Saving is the owner's alone. Refused before any filesystem work, so a
  // non-owner learns nothing about the NAS.
  if (write && identity?.admin !== true)
    throw new CoverageError('owner-only', 403);

  const row = builds.find((build) => build?.id === matched.model);
  const dir = await options.nasReader.resolveModelDir(
    matched.model,
    row?.nas ?? null,
  );

  if (write) {
    const body = await readRequestBody(req, options.postBodyLimit);
    const saved = await options.nasReader.saveKeepset(
      dir,
      matched.model,
      body,
      limitFor('photos.json', options.limits),
    );
    return sendBytes(
      res,
      201,
      Buffer.from(JSON.stringify(saved), 'utf8'),
      'application/json; charset=utf-8',
    );
  }

  if (matched.kind === 'keepsets') {
    const list = await options.nasReader.listKeepsets(dir, matched.maxBytes);
    return sendBytes(
      res,
      200,
      Buffer.from(JSON.stringify(list), 'utf8'),
      'application/json; charset=utf-8',
    );
  }

  const relFile = matched.upstream.slice(2).join('/');
  // Compact sidecars are opt-in so an existing client keeps receiving the raw
  // document it has always parsed. The current browser store asks for them.
  const compact = req.headers?.['x-gev-cov-compact'] === '1';
  const bytes = await options.nasReader.readAsset(
    dir,
    relFile,
    matched.maxBytes,
    { compact },
  );
  if (matched.kind === 'json' || matched.kind === 'keepset')
    return sendBytes(res, 200, bytes, 'application/json; charset=utf-8');
  if (matched.kind === 'text')
    return sendBytes(res, 200, bytes, 'text/plain; charset=utf-8');
  if (matched.kind === 'binary')
    return sendBytes(res, 200, bytes, 'application/octet-stream');
  return sendBytes(res, 200, bytes, thumbContentType(matched, null));
}

async function route(req, res, rest, options, identity) {
  const builds = readList(options.readBuilds);
  const splats = readList(options.readSplats);
  const ranchMaps = readRanchMapsBlock(options.readRanchMaps);
  const matched = matchCoverageRoute(
    rest,
    options.limits,
    new Set(builds.map((b) => b?.id)),
    new Set(splats.map((s) => s?.model)),
  );
  if (!matched) throw new CoverageError('not-found', 404);
  const method = req.method;
  if (!matched.allow.includes(method)) {
    throw new CoverageError('method', 405, {
      Allow: matched.allow.join(', '),
    });
  }
  const write = method === 'POST';
  if (write && !admitsStateChange(req))
    throw new CoverageError('csrf', 403);

  if (matched.kind === 'models') {
    const body = {
      source: 'static',
      models: COVERAGE_MODELS,
      builds: builds.map((b) => ({
        id: b.id,
        state: 'discovered',
        kind: 'colmap-build',
        label: b.label,
        host: b.host,
        photos: b.photos,
        placed: b.placed,
        finished: b.finished,
        parts: b.parts,
      })),
    };
    // Only present when a manifest lists rows: the body shape for a host with
    // no splat cameras manifest is exactly the pre-splat one.
    if (splats.length)
      body.splats = splats.map((s) => ({
        layer: s.layer,
        model: s.model,
        label: s.label,
        photos: s.photos,
      }));
    // Present only when the manifest carries a valid `ranch_maps` block, so the
    // body for every other host is unchanged. Its builds never widen the
    // proxy allowlist: only the builds manifest decides that. The reasons a
    // version cannot be opened live in the BUILDS manifest; they are joined
    // here, for listed versions only, and never touch `splats`.
    if (ranchMaps)
      body.ranchMaps = withUnavailableReasons(
        ranchMaps,
        readUnavailableMap(options.readUnavailableVersions),
      );
    return sendJson(res, 200, body);
  }

  // Validate what can be validated without touching the credential file.
  if (write) {
    const type = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (type !== 'application/json')
      throw new CoverageError('unsupported-media', 415);
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > options.postBodyLimit)
      throw new CoverageError('too-large', 413);
  }

  // NAS mode: the overlays are on the mount, so no credential is read and no
  // request leaves the host. `nas-then-proxy` falls back to the unchanged
  // proxy path below only when the overlay is not on the NAS yet or the NAS
  // itself is unreachable; every other failure is returned as it is.
  if (options.source !== 'proxy') {
    try {
      return await serveFromNas({
        req,
        res,
        matched,
        write,
        identity,
        builds,
        options,
      });
    } catch (error) {
      const code = error instanceof CoverageError ? error.code : '';
      // A keep set save never falls back: its body may already be consumed,
      // and the S3 origin refuses saves from this host anyway.
      if (
        write ||
        options.source !== 'nas-then-proxy' ||
        (code !== 'nas-missing' && code !== 'nas-unreachable')
      )
        throw error;
      try {
        // One line per request: the code and the decision, nothing else.
        options.logger.error(`coverage nas: ${code}, proxy fallback`);
      } catch {
        // Logging must never change the answer.
      }
    }
  }

  // Fail closed: with no usable GEV_COVERAGE_ORIGIN there is no destination, so
  // answer 503 without reading the credential and without any request. Exactly
  // one fixed line is logged and the setting's value never enters it.
  if (!options.origin) {
    if (!options.originLogged) {
      options.originLogged = true; // one line per handler, not one per request
      try {
        options.logger.error('coverage origin: not configured');
      } catch {
        // Logging must never change the answer.
      }
    }
    throw new CoverageError('coverage-unavailable', 503);
  }

  let token;
  try {
    token = String(await options.readToken()).trim();
  } catch {
    // The reader's error can name the file or contain anything else; it is
    // deliberately discarded.
    throw new CoverageError('coverage-unavailable', 503);
  }
  if (!isSafeCoverageToken(token))
    throw new CoverageError('coverage-unavailable', 503);

  const body = write
    ? await readRequestBody(req, options.postBodyLimit)
    : undefined;
  const upstream = await callUpstream({
    origin: options.origin,
    res,
    method,
    token,
    segments: matched.upstream,
    body,
    maxBytes: matched.maxBytes,
    json:
      matched.kind === 'json' ||
      matched.kind === 'keepsets' ||
      matched.kind === 'keepset',
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });

  if (write && upstream.status === 204) return sendEmpty(res, 204);
  if (
    matched.kind === 'json' ||
    matched.kind === 'keepsets' ||
    matched.kind === 'keepset'
  )
    return sendBytes(
      res,
      upstream.status,
      upstream.bytes,
      'application/json; charset=utf-8',
    );
  if (matched.kind === 'text')
    return sendBytes(res, upstream.status, upstream.bytes, 'text/plain; charset=utf-8');
  if (matched.kind === 'binary')
    return sendBytes(
      res,
      upstream.status,
      upstream.bytes,
      'application/octet-stream',
    );
  return sendBytes(
    res,
    upstream.status,
    upstream.bytes,
    thumbContentType(matched, upstream.contentType),
  );
}

/**
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   fetchImpl?: typeof fetch,
 *   readToken?: () => string|Promise<string>,
 *   logger?: { error: (...args: unknown[]) => void },
 *   timeoutMs?: number,
 *   postBodyLimit?: number,
 *   limits?: Record<string, number>,
 *   readBuilds?: () => object[],
 *   readSplats?: () => object[],
 *   readRanchMaps?: () => ({current: string|null, versions: object[]} | null),
 *   readUnavailableVersions?: () => Record<string, string>,
 *   source?: 'nas'|'nas-then-proxy'|'proxy',
 *   nasReader?: ReturnType<typeof createNasReader>,
 * }} [options]
 * @returns {(req, res, next?) => void}
 */
export function createCoverageHandler({
  env = process.env,
  fetchImpl = (...args) => globalThis.fetch(...args),
  readToken = () => defaultReadToken(),
  logger = console,
  timeoutMs = COVERAGE_UPSTREAM_TIMEOUT_MS,
  postBodyLimit = COVERAGE_POST_BODY_BYTES,
  limits = {},
  readBuilds = cachedBuildsReader(env),
  readSplats = cachedSplatsReader(env),
  readRanchMaps = cachedRanchMapsReader(env),
  readUnavailableVersions = cachedUnavailableReader(env),
  source = coverageSource(env),
  nasReader = createNasReader({
    root: env?.[COVERAGE_NAS_ROOT_ENV] || DEFAULT_COVERAGE_NAS_ROOT,
    logger,
  }),
} = {}) {
  const options = {
    origin: coverageOrigin(env),
    readBuilds,
    readSplats,
    readRanchMaps,
    readUnavailableVersions,
    env,
    fetchImpl,
    readToken,
    logger,
    // An unknown mode is `nas`, the production path.
    source:
      source === 'nas-then-proxy' || source === 'proxy' ? source : 'nas',
    nasReader,
    // An invalid override must not turn a limit off.
    timeoutMs:
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : COVERAGE_UPSTREAM_TIMEOUT_MS,
    postBodyLimit:
      Number.isSafeInteger(postBodyLimit) && postBodyLimit > 0
        ? postBodyLimit
        : COVERAGE_POST_BODY_BYTES,
    limits,
  };
  return function coverageHandler(req, res, next) {
    const target = parseCoverageTarget(req?.url);
    if (target === null)
      return typeof next === 'function'
        ? next()
        : sendJson(res, 404, { error: 'not-found' });
    if (target.bad)
      return sendJson(res, 400, {
        error: 'bad-target',
        message: MESSAGES['bad-target'],
      });
    const identity = libraryIdentity(req, env);
    if (!identity) return sendJson(res, 401, { error: 'no-identity' });

    route(req, res, target.rest, options, identity).catch((error) => {
      const safe =
        error instanceof CoverageError
          ? error
          : new CoverageError('internal', 500);
      if (LOGGABLE.has(safe.code)) {
        try {
          // A fixed code only: never an upstream message, URL, path or
          // credential. NAS codes name their own source.
          const via = NAS_CODES.has(safe.code) ? 'nas' : 'proxy';
          logger.error(`coverage ${via}: ${safe.code}`);
        } catch {
          // Logging must never change the answer.
        }
      }
      return sendJson(
        res,
        safe.status,
        { error: safe.code, message: safe.message },
        safe.headers,
      );
    });
  };
}

export function coveragePlugins(options = {}) {
  const handler = createCoverageHandler(options);
  // A block body on purpose: Vite calls whatever configureServer returns as a
  // post hook, and connect's `use` returns the app itself, so an arrow that
  // returned it would have Vite call the app with no request at startup.
  const install = (server) => {
    server.middlewares.use(handler);
  };
  return [
    {
      name: 'byrdit-coverage',
      configureServer: install,
      configurePreviewServer: install,
    },
  ];
}
