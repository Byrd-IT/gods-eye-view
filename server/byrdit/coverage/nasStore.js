// Byrd-IT: NAS reader for the owner-approved GEV photo coverage page.
//
// The coverage overlays used to be reachable only from the splat site on S3,
// through the HTTP proxy in ./api.js. They are published to the NAS now, so
// this module reads them straight off the mount instead:
//
//   <root>/byrd_ranch/<version>/cov/<model>/model.json …
//   <root>/_coverage/<model>/model.json …
//
// `<root>` is GEV_COVERAGE_NAS_ROOT, /mnt/byrd_it_public_share/map_builds by
// default. Nothing here is reachable from a browser: the model id is already
// allow-listed by matchCoverageRoute(), the folder comes from the validated
// manifest `nas` value or from the fixed `_coverage/<id>` shape, and every
// file name is built by ../coverage/api.js from its closed route table.
//
// A folder counts as published only when it holds the publisher's
// `cov-publish.json` stamp. A folder without the stamp is treated as missing,
// and an overlay that was copied in half therefore never serves half a model.
//
// `cells.json` and `photos.json` may also be published in a compact, lossless
// form (`cells.compact.json` / `photos.compact.json`, schema
// gev-cov-compact/1). The raw documents stay in place byte for byte for every
// other consumer; the overlay's big map is what this reader prefers, because
// that is the form GEV downloads and it is what the per-asset byte cap is
// measured on. The envelope is still confined to the same folder, still capped
// at 64 MiB, and its header and payload are checked here (schema, kind,
// row/column/element bounds, base64 blob shape, and the decoder's own bounded
// varint walk) so a malformed or oversized sidecar is never passed on: the
// reader falls back to the plain document. The client expands the envelope
// (src/byrdit/photoCoverage/store.js) under the same bounds, and falls back to
// the plain document itself if an expansion ever fails.
//
// The share is an NFSv3 `hard` mount: when the NAS is down the kernel hangs
// filesystem calls instead of failing them, and libuv's pool is only four
// threads. Every call is therefore bounded by `timeoutMs`, and while two or
// more calls are still stuck new calls fail immediately instead of eating the
// pool. Callers get a fixed CoverageError, never an errno, a path or a URL.
//
// The API module imports this file and this file imports its CoverageError;
// both only touch the binding inside functions, so the cycle resolves before
// anything is called.

import { constants as FS_CONSTANTS } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import { COVERAGE_ASSET_LIMITS, CoverageError } from './api.js';
import { expandCompact, validateCompactEnvelope } from '../../../src/byrdit/photoCoverage/compactCodec.js';

export const COVERAGE_NAS_ROOT_ENV = 'GEV_COVERAGE_NAS_ROOT';
export const DEFAULT_COVERAGE_NAS_ROOT = '/mnt/byrd_it_public_share/map_builds';
export const COVERAGE_SOURCE_ENV = 'GEV_COVERAGE_SOURCE';
/** Largest compact sidecar this reader will hand out. */
export const COVERAGE_COMPACT_MAX_BYTES = 64 * 1024 * 1024;
/** Largest asset this reader will hand back when no compact form exists. */
export const COVERAGE_DECOMPRESSED_MAX_BYTES = 64 * 1024 * 1024;
/** The compact envelope schema the publisher writes and the client expands. */
export const COVERAGE_COMPACT_SCHEMA = 'gev-cov-compact/1';
/** Decode bounds, identical to cov_nas_publish and photoCoverage/store.js. */
export const COVERAGE_COMPACT_MAX_CELLS = 300_000;
export const COVERAGE_COMPACT_MAX_INDICES = 24_000_000;
export const COVERAGE_COMPACT_MAX_PHOTO_ROWS = 160_000;
export const COVERAGE_COMPACT_MAX_COLUMNS = 64;
/** Only these assets may arrive as an optional compact sidecar. */
const COMPACT_SIDECARS = new Map([
  ['cells.json', { file: 'cells.compact.json', kind: 'cells' }],
  ['photos.json', { file: 'photos.compact.json', kind: 'photos' }],
]);
const BASE64_BLOB = /^[A-Za-z0-9+/]*={0,2}$/;

/** Longest a resolved model folder is trusted without asking the NAS again. */
const DIR_CACHE_MS = 30_000;
/** Keep set listing cap, mirroring the S3 server's cov_sets(). */
const KEEPSETS_MAX_ENTRIES = 500;
/** File names a saved keep set may take, and the GET route's exact shape. */
const KEEPSET_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.json$/;
const KEEPSET_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
/** Any coverage model id: static, splat camera or cm_ build. */
const COVERAGE_MODEL_ID = /^[a-z0-9][a-z0-9_-]{0,40}$/;
/** SPEC: `byrd_ranch/<version>/cov/<id>` or `_coverage/<id>`. */
const NAS_PUBLISHED = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}\/cov\/([a-z0-9][a-z0-9_-]{0,40})$/;
const NAS_FLAT = /^_coverage\/([a-z0-9][a-z0-9_-]{0,40})$/;

/** Errnos that mean "this path is not there", never "the NAS is broken". */
const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

const PROCESS_TAG = process.pid;
const READ_CHUNK = 64 * 1024;
const MAX_STEM_ATTEMPTS = 200;

/**
 * The coverage source mode. Anything unrecognised (including empty, a typo or
 * an unset variable) is `nas`: the NAS is the production path.
 * @param {Record<string, string|undefined>} [env]
 * @returns {'nas'|'nas-then-proxy'|'proxy'}
 */
export function coverageSource(env) {
  const raw = env?.[COVERAGE_SOURCE_ENV];
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value === 'nas-then-proxy' || value === 'proxy' ? value : 'nas';
}

/**
 * Whether a manifest `nas` value is one of the two allowed shapes AND names
 * this exact model. The last segment must be the id, so a manifest can never
 * point a model at another model's folder.
 * @param {unknown} rel
 * @param {unknown} id
 * @returns {boolean}
 */
export function isCoverageNasRel(rel, id) {
  if (typeof rel !== 'string' || typeof id !== 'string') return false;
  if (!COVERAGE_MODEL_ID.test(id)) return false;
  const match = NAS_PUBLISHED.exec(rel) ?? NAS_FLAT.exec(rel);
  return match !== null && match[1] === id;
}

/** A canonical base without a trailing separator, so `base + sep` is exact. */
function canonical(base) {
  return base.length > 1 && base.endsWith(path.sep) ? base.slice(0, -1) : base;
}

/** `candidate` is `base` itself or lives beneath it. */
function isUnder(base, candidate) {
  const root = canonical(base);
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/** `candidate` lives strictly beneath `base` (a file, never the dir itself). */
function isInside(base, candidate) {
  return candidate.startsWith(`${canonical(base)}${path.sep}`);
}

function errnoOf(error) {
  return typeof error?.code === 'string' ? error.code : '';
}

/**
 * A local-time stamp in the S3 server's `%Y-%m-%dT%H:%M:%S%z` shape, e.g.
 * 2026-11-28T10:00:00-0600. Python's %z has no colon; keep it identical.
 * @param {Date} [date]
 */
function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const minutes = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(minutes / 60))}${pad(minutes % 60)}`
  );
}

/**
 * The keep set file stem for a user-supplied name, exactly as the S3 server
 * computes it: runs of foreign characters become '-', both ends lose '-.' ,
 * the result is cut to 60, and a trailing `.train_exclude` (which the GET
 * route refuses) is dropped.
 * @param {string} name
 */
function keepsetStem(name) {
  let stem = name.replace(/[^A-Za-z0-9._-]+/g, '-');
  stem = stem.replace(/^[-.]+/, '').replace(/[-.]+$/, '');
  if (!stem) return 'set';
  stem = stem.slice(0, 60).replace(/[-.]+$/, '');
  if (!stem) return 'set';
  if (stem.endsWith('.train_exclude')) {
    stem = stem.slice(0, -'.train_exclude'.length).replace(/[-.]+$/, '');
  }
  return stem || 'set';
}

/**
 * @param {{
 *   root?: string,
 *   timeoutMs?: number,
 *   maxStuck?: number,
 *   fsImpl?: typeof nodeFs,
 *   logger?: { info?: (...a: unknown[]) => void, error?: (...a: unknown[]) => void },
 *   compactMax?: number,
 * }} [config]
 */
/**
 * True when `value` is a base64 blob whose decoded size could be at most
 * `maxBytes`. The alphabet and padding are checked first: a string that is not
 * base64 is refused before anybody allocates for it.
 * @param {unknown} value
 * @param {number} maxBytes
 */
function blobOk(value, maxBytes) {
  if (typeof value !== 'string' || !value.length) return false;
  if (value.length % 4 || !BASE64_BLOB.test(value)) return false;
  return value.length <= Math.ceil(maxBytes / 3) * 4;
}

/** The cells envelope: row count, the two blob headers, and the index total. */
function cellsEnvelopeOk(doc) {
  const n = doc.n;
  if (!Number.isSafeInteger(n) || n < 1 || n > COVERAGE_COMPACT_MAX_CELLS) return false;
  const k = doc.k;
  const p = doc.photos;
  if (!k || typeof k !== 'object' || k.encoding !== 'delta-varint-b64' || k.n !== n)
    return false;
  if (!p || typeof p !== 'object' || p.encoding !== 'zzd-varint-b64' || p.n !== n)
    return false;
  const count = p.count;
  if (!Number.isSafeInteger(count) || count < 0 || count > COVERAGE_COMPACT_MAX_INDICES)
    return false;
  // k: one bounded varint per row; photos: a count per row plus bounded indices.
  return blobOk(k.data, 5 * n) && blobOk(p.data, 5 * count + 3 * n);
}

/** The photos envelope: header document, unique columns, one value per row. */
function photosEnvelopeOk(doc) {
  const n = doc.n;
  if (!Number.isSafeInteger(n) || n < 1 || n > COVERAGE_COMPACT_MAX_PHOTO_ROWS) return false;
  const head = doc.doc;
  if (!head || typeof head !== 'object' || Array.isArray(head) || 'photos' in head) return false;
  const columns = doc.columns;
  if (!Array.isArray(columns) || !columns.length || columns.length > COVERAGE_COMPACT_MAX_COLUMNS)
    return false;
  const seen = new Set();
  for (const name of columns) {
    if (typeof name !== 'string' || !name.length || name.length > 64 || seen.has(name))
      return false;
    seen.add(name);
  }
  const values = doc.values;
  if (!Array.isArray(values) || values.length !== columns.length) return false;
  for (const column of values)
    if (!Array.isArray(column) || column.length !== n) return false;
  const absent = doc.absent;
  if (absent !== undefined) {
    if (!absent || typeof absent !== 'object' || Array.isArray(absent)) return false;
    for (const [name, bits] of Object.entries(absent)) {
      // Exactly ceil(n/8) bytes, the length the decoder insists on.
      if (!seen.has(name) || !blobOk(bits, Math.ceil(n / 8))) return false;
    }
  }
  return true;
}

/**
 * True when `bytes` is a compact envelope of the given kind that this reader is
 * willing to hand to the client: the JSON parses, the schema and kind match the
 * asset, every declared count is inside a decode bound, and the payload passes
 * the same bounded structural walk the browser decoder runs. Nothing is
 * expanded here — the walk allocates no row arrays — so a dense file cannot
 * cost this process more than the bytes it already read, and an envelope the
 * client would refuse is never handed out.
 * @param {Buffer} bytes
 * @param {string} kind 'cells' | 'photos'
 * @returns {boolean}
 */
function compactEnvelopeOk(bytes, kind) {
  let doc;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    return false;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  if (doc.schema !== COVERAGE_COMPACT_SCHEMA || doc.kind !== kind) return false;
  if (doc.model !== undefined && (typeof doc.model !== 'string' || !COVERAGE_MODEL_ID.test(doc.model)))
    return false;
  if (!(kind === 'cells' ? cellsEnvelopeOk(doc) : photosEnvelopeOk(doc))) return false;
  // The cheap header bound above only limits blob sizes; this is the decoder's
  // own walk (varints, per-cell bound, ascending k, exact bitmap length,
  // trailing bytes), so "valid here" means "expandable there".
  try {
    validateCompactEnvelope(doc, kind);
  } catch {
    return false;
  }
  return true;
}

export function createNasReader({
  root = DEFAULT_COVERAGE_NAS_ROOT,
  timeoutMs = 10_000,
  maxStuck = 2,
  fsImpl = nodeFs,
  logger = console,
  compactMax = COVERAGE_COMPACT_MAX_BYTES,
} = {}) {
  const nasRoot =
    typeof root === 'string' && root ? root : DEFAULT_COVERAGE_NAS_ROOT;
  const budget =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000;
  const stuckLimit =
    Number.isSafeInteger(maxStuck) && maxStuck > 0 ? maxStuck : 2;
  // A bad override must never remove the sidecar cap; it can only lower it.
  const sidecarMax =
    Number.isSafeInteger(compactMax) && compactMax > 0
      ? Math.min(compactMax, COVERAGE_COMPACT_MAX_BYTES)
      : COVERAGE_COMPACT_MAX_BYTES;
  /** model dirs that resolved, keyed by id + manifest value. */
  const dirCache = new Map();
  /** one promise chain per directory, so saves never interleave. */
  const locks = new Map();
  /** filesystem calls that have not settled; a hard NFS mount never settles. */
  let stuck = 0;

  function logInfo(message) {
    try {
      const write = logger?.info ?? logger?.error;
      write?.call(logger, message);
    } catch {
      // Logging must never change the answer.
    }
  }

  function unreachable() {
    return new CoverageError('nas-unreachable', 503);
  }

  /**
   * Run one filesystem call under the shared deadline. A call that outlives it
   * stays counted as stuck until it settles on its own, which is what keeps a
   * dead `hard` mount from consuming every libuv thread.
   */
  function timed(promise) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stuck += 1;
        Promise.resolve(promise).then(
          () => {
            stuck -= 1;
          },
          () => {
            stuck -= 1;
          },
        );
        reject(unreachable());
      }, budget);
      timer.unref?.();
      Promise.resolve(promise).then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /** One bounded filesystem call; fails fast while too many are stuck. */
  function fsCall(name, ...args) {
    if (stuck >= stuckLimit) throw unreachable();
    const fn = fsImpl?.[name];
    if (typeof fn !== 'function') throw unreachable();
    return timed(fn.apply(fsImpl, args));
  }

  /**
   * One bounded FileHandle call. `read`/`stat`/`close` belong to the handle,
   * not to node:fs/promises, so they get the same deadline and the same
   * fail-fast rule here.
   */
  function handleCall(handle, name, ...args) {
    if (stuck >= stuckLimit) throw unreachable();
    const fn = handle?.[name];
    if (typeof fn !== 'function') throw unreachable();
    return timed(fn.apply(handle, args));
  }

  /**
   * Resolve an overlay folder for `id`. Positive answers are cached for 30 s
   * per (id, manifest value); a cache fill logs one line with the path
   * relative to the NAS root and nothing else.
   * @param {string} id
   * @param {string|null} rel the manifest `nas` value, already validated here
   * @returns {Promise<string>} the real folder path
   */
  async function resolveModelDir(id, rel) {
    // The route table already allow-listed the id; a second check here keeps
    // a future caller from ever joining an odd id into a path.
    if (typeof id !== 'string' || !COVERAGE_MODEL_ID.test(id))
      throw new CoverageError('not-found', 404);
    const cacheKey = `${id}\u0000${typeof rel === 'string' ? rel : ''}`;
    const cached = dirCache.get(cacheKey);
    if (cached && Date.now() - cached.at < DIR_CACHE_MS) return cached.dir;

    let rootReal;
    try {
      rootReal = await fsCall('realpath', nasRoot);
    } catch {
      // The mount point itself is gone or unreadable: there is nothing to
      // serve and nothing a caller can do about it.
      throw unreachable();
    }
    const candidates = [];
    if (isCoverageNasRel(rel, id)) candidates.push(rel);
    const flat = `_coverage/${id}`;
    if (!candidates.includes(flat)) candidates.push(flat);

    for (const candidate of candidates) {
      let dir;
      try {
        dir = await fsCall('realpath', path.join(rootReal, ...candidate.split('/')));
      } catch (error) {
        if (error instanceof CoverageError) throw error;
        if (MISSING_CODES.has(errnoOf(error))) continue;
        throw unreachable();
      }
      // A symlinked folder that leaves the root is not this overlay.
      if (!isUnder(rootReal, dir)) continue;
      try {
        const model = await fsCall('stat', path.join(dir, 'model.json'));
        if (!model.isFile()) continue;
        const stamp = await fsCall('stat', path.join(dir, 'cov-publish.json'));
        if (!stamp.isFile()) continue;
      } catch (error) {
        if (error instanceof CoverageError) throw error;
        if (MISSING_CODES.has(errnoOf(error))) continue;
        throw unreachable();
      }
      dirCache.set(cacheKey, { dir, at: Date.now() });
      logInfo(
        `coverage nas: ${id} from ${path.relative(rootReal, dir).split(path.sep).join('/')}`,
      );
      return dir;
    }
    throw new CoverageError('nas-missing', 404);
  }

  /**
   * Read one file inside a resolved overlay folder.
   *
   * `cells.json` and `photos.json` may also be published as a compact,
   * lossless envelope (`<name>.compact.json`, schema gev-cov-compact/1). The
   * envelope is what the client expands, and it is preferred for those two
   * names because it is the form the per-asset cap is measured on. A sidecar
   * that is missing, older than its plain sibling, malformed, or over the
   * sidecar cap falls back to the plain document, so a legacy copy (or one
   * with no sidecar) serves exactly as before.
   *
   * @param {string} dir the folder from resolveModelDir()
   * @param {string} relFile a fixed name from the route table
   * @param {number} maxBytes the response cap for this asset
   * @param {{compact?: boolean}} [options] `compact` is the API caller's opt-in;
   *   without it even a published sidecar is ignored, so an existing client
   *   keeps receiving the raw document it has always parsed.
   * @returns {Promise<Buffer>}
   */
  async function readAsset(dir, relFile, maxBytes, { compact = false } = {}) {
    // Belt and braces: api.js builds these names itself, and none of them may
    // ever be absolute, contain a `..` segment or hide a NUL.
    if (
      typeof relFile !== 'string' ||
      !relFile ||
      relFile.startsWith('/') ||
      relFile.includes('..') ||
      relFile.includes('\\') ||
      relFile.includes('\u0000')
    )
      throw new CoverageError('not-found', 404);

    const limit =
      Number.isSafeInteger(maxBytes) && maxBytes > 0
        ? maxBytes
        : (COVERAGE_ASSET_LIMITS[relFile] ?? COVERAGE_DECOMPRESSED_MAX_BYTES);

    const side = compact ? COMPACT_SIDECARS.get(relFile) : null;
    if (!side) return readPlainAsset(dir, relFile, limit);

    // The sidecar cap is the asset cap (never more than the published ceiling),
    // so a compact document is never handed out larger than its plain cap.
    const sidecarLimit = Math.min(limit, sidecarMax);
    let sidecarFailure = null;
    try {
      const got = await readCompactSidecar(dir, relFile, side, sidecarLimit);
      if (got?.tooLarge) sidecarFailure = 'nas-too-large';
      else if (got?.bytes) return got.bytes;
    } catch (error) {
      // A dead mount is not a reason to serve stale bytes; a bad sidecar is,
      // and the plain document is tried next.
      if (error instanceof CoverageError && error.code === 'nas-unreachable')
        throw error;
    }

    try {
      return await readPlainAsset(dir, relFile, limit);
    } catch (error) {
      // The only representation present was a sidecar over the cap: say the
      // asset is too large, not that it is missing.
      if (
        sidecarFailure === 'nas-too-large' &&
        error instanceof CoverageError &&
        error.code === 'not-found'
      )
        throw new CoverageError('nas-too-large', 502);
      throw error;
    }
  }

  /**
   * The unchanged plain-file read: realpath-confined, no symlinks, bounded by
   * `maxBytes` both from stat and while reading.
   * @param {string} dir
   * @param {string} relFile
   * @param {number} maxBytes
   * @returns {Promise<Buffer>}
   */
  async function readPlainAsset(dir, relFile, maxBytes) {
    const target = path.join(dir, ...relFile.split('/'));
    let real;
    try {
      real = await fsCall('realpath', target);
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (MISSING_CODES.has(errnoOf(error)))
        throw new CoverageError('not-found', 404);
      throw unreachable();
    }
    // A symlink inside the folder that points outside it is not an asset.
    if (!isInside(dir, real)) throw new CoverageError('not-found', 404);

    let handle;
    try {
      handle = await fsCall(
        'open',
        real,
        FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK,
      );
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (MISSING_CODES.has(errnoOf(error)))
        throw new CoverageError('not-found', 404);
      throw unreachable();
    }
    try {
      const got = await readHandleBounded(handle, maxBytes);
      if (got.missing) throw new CoverageError('not-found', 404);
      if (got.tooLarge) throw new CoverageError('nas-too-large', 502);
      return got.bytes;
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (MISSING_CODES.has(errnoOf(error)))
        throw new CoverageError('not-found', 404);
      throw unreachable();
    } finally {
      try {
        await timed(handle.close());
      } catch {
        // A handle that will not close cannot change the answer.
      }
    }
  }

  /**
   * Read and stat one open handle, refusing to buffer more than `limit` bytes.
   * Returns a marker instead of throwing so the two callers can treat an
   * oversize sidecar (ignore and fall back) differently from an oversize plain
   * file (report it).
   * @param {import('node:fs/promises').FileHandle} handle
   * @param {number} limit
   */
  async function readHandleBounded(handle, limit) {
    const stat = await handleCall(handle, 'stat');
    if (!stat.isFile()) return { missing: true };
    if (stat.size > limit) return { tooLarge: true };
    const chunks = [];
    let total = 0;
    for (;;) {
      const want = Math.min(READ_CHUNK, limit + 1 - total);
      if (want <= 0) break;
      const chunk = Buffer.allocUnsafe(want);
      const { bytesRead } = await handleCall(handle, 'read', chunk, 0, want, null);
      if (!bytesRead) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
      // The file grew past the cap after the stat: the caller decides.
      if (total > limit) return { tooLarge: true };
    }
    return { bytes: Buffer.concat(chunks, total), mtimeMs: stat.mtimeMs };
  }

  /**
   * `cells.compact.json` / `photos.compact.json`, if it is a usable, non-stale
   * sidecar of the requested asset.
   *
   * Confinement is the same as readPlainAsset(): realpath under the overlay
   * folder, O_NOFOLLOW, a regular file, and the sidecar cap. A plain sibling
   * that is newer than the sidecar makes it stale and it is ignored - a
   * republished plain document must never lose to an old sidecar. The envelope
   * header is validated (schema, kind, bounds, base64 blob shape) before the
   * bytes are handed out; the client still expands it under the same bounds.
   * -> null means "use plain".
   * @param {string} dir
   * @param {string} relFile
   * @param {{file: string, kind: string}} side
   * @param {number} limit
   * @returns {Promise<{bytes: Buffer} | {tooLarge: true} | null>}
   */
  async function readCompactSidecar(dir, relFile, side, limit) {
    const target = path.join(dir, side.file);
    let real;
    try {
      real = await fsCall('realpath', target);
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (MISSING_CODES.has(errnoOf(error))) return null;
      throw unreachable();
    }
    if (!isInside(dir, real)) return null;

    let plainMtime = null;
    try {
      const st = await fsCall('stat', path.join(dir, ...relFile.split('/')));
      if (Number.isFinite(st.mtimeMs)) plainMtime = st.mtimeMs;
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      // No readable plain sibling: nothing can make the sidecar stale.
    }

    let handle;
    try {
      handle = await fsCall(
        'open',
        real,
        FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK,
      );
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (MISSING_CODES.has(errnoOf(error))) return null;
      throw unreachable();
    }
    try {
      const stat = await handleCall(handle, 'stat');
      if (!stat.isFile()) return null;
      if (stat.size > limit) return { tooLarge: true };
      // Strictly older than the plain document: stale, serve the plain document.
      if (plainMtime !== null && stat.mtimeMs < plainMtime) return null;
      const got = await readHandleBounded(handle, limit);
      if (got.missing) return null;
      if (got.tooLarge) return { tooLarge: true };
      return compactEnvelopeOk(got.bytes, side.kind) ? { bytes: got.bytes } : null;
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (MISSING_CODES.has(errnoOf(error))) return null;
      throw unreachable();
    } finally {
      try {
        await timed(handle.close());
      } catch {
        // A handle that will not close cannot change the answer.
      }
    }
  }

  /**
   * The saved keep sets of one overlay, newest first — the same rows the S3
   * server's cov_sets() returns. An unreadable folder is an empty list; a
   * single unreadable set is skipped, never fatal.
   * @param {string} dir
   * @param {number} maxBytes cap for one set file
   */
  async function listKeepsets(dir, maxBytes) {
    const folder = path.join(dir, 'keepsets');
    let real;
    try {
      real = await fsCall('realpath', folder);
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (MISSING_CODES.has(errnoOf(error))) return [];
      throw unreachable();
    }
    if (!isInside(dir, real)) return [];
    let names;
    try {
      names = await fsCall('readdir', real);
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (MISSING_CODES.has(errnoOf(error))) return [];
      throw unreachable();
    }
    const files = names
      .filter((name) => typeof name === 'string' && KEEPSET_FILE.test(name))
      .sort()
      .slice(0, KEEPSETS_MAX_ENTRIES);
    const rows = [];
    for (const name of files) {
      let bytes;
      try {
        bytes = await readAsset(dir, `keepsets/${name}`, maxBytes);
      } catch (error) {
        if (error instanceof CoverageError) {
          if (error.code === 'not-found' || error.code === 'nas-too-large')
            continue;
        }
        throw error;
      }
      let doc;
      try {
        doc = JSON.parse(bytes.toString('utf8'));
      } catch {
        continue;
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
      rows.push({
        file: name.slice(0, -'.json'.length),
        name: typeof doc.name === 'string' ? doc.name : null,
        saved_at: typeof doc.saved_at === 'string' ? doc.saved_at : null,
        discarded: Array.isArray(doc.discard) ? doc.discard.length : 0,
        kept: Number.isFinite(doc.kept) ? doc.kept : null,
        note: typeof doc.note === 'string' ? doc.note : '',
      });
    }
    const text = (value) => (typeof value === 'string' ? value : '');
    return rows.sort((a, b) => {
      const left = text(b.saved_at);
      const right = text(a.saved_at);
      if (left !== right) return left < right ? -1 : 1;
      if (b.file === a.file) return 0;
      return b.file < a.file ? -1 : 1;
    });
  }

  /** One in-process mutex per overlay folder. */
  function withDirLock(key, task) {
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => {},
      () => {},
    );
    locks.set(key, tail);
    tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return run;
  }

  /** Parse and validate a keep set POST body; anything odd is the client's. */
  function parseKeepsetBody(bodyBuffer) {
    const bad = () => new CoverageError('bad-keepset', 400);
    if (!Buffer.isBuffer(bodyBuffer)) throw bad();
    let doc;
    try {
      doc = JSON.parse(bodyBuffer.toString('utf8'));
    } catch {
      throw bad();
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw bad();
    const { name, discard } = doc;
    const note = typeof doc.note === 'string' ? doc.note : '';
    if (
      typeof name !== 'string' ||
      !KEEPSET_NAME.test(name) ||
      name.toLowerCase().endsWith('.train_exclude')
    )
      throw bad();
    if (
      !Array.isArray(discard) ||
      discard.some((photo) => typeof photo !== 'string')
    )
      throw bad();
    return { name, discard: [...new Set(discard)].sort(), note };
  }

  /**
   * The published photos document, expanded from a compact sidecar when one is
   * preferred. A sidecar that passes the byte-level header check but fails the
   * full bounded decode is ignored in favour of the untouched plain document:
   * a bad sidecar must never make a save fail when the raw file is intact.
   * @param {string} dir
   * @param {number} limit
   * @returns {Promise<any>}
   */
  async function readPhotosDocument(dir, limit) {
    const parse = (bytes) => {
      try {
        return JSON.parse(bytes.toString('utf8'));
      } catch {
        throw new CoverageError('nas-missing', 404);
      }
    };
    const read = async (compact) => {
      try {
        return await readAsset(dir, 'photos.json', limit, { compact });
      } catch (error) {
        // A stamp without photos.json is a broken publish, not a bad request.
        if (error instanceof CoverageError) {
          if (error.code === 'not-found') throw new CoverageError('nas-missing', 404);
          throw error;
        }
        throw unreachable();
      }
    };
    let doc = parse(await read(true));
    if (
      doc &&
      typeof doc === 'object' &&
      !Array.isArray(doc) &&
      doc.schema === COVERAGE_COMPACT_SCHEMA
    ) {
      try {
        doc = expandCompact(doc, 'photos');
      } catch {
        doc = parse(await read(false));
      }
    }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.photos))
      throw new CoverageError('nas-missing', 404);
    return doc;
  }

  /** The published photos of an overlay, by name, for the keep set check. */
  async function placedPhotoNames(dir, photosMax) {
    const doc = await readPhotosDocument(dir, photosMax);
    const placed = [];
    for (const photo of doc.photos)
      if (photo && typeof photo === 'object' && photo.placed && typeof photo.name === 'string')
        placed.push(photo.name);
    return placed;
  }

  async function saveInner(dir, model, bodyBuffer, photosMax) {
    const { name, discard, note } = parseKeepsetBody(bodyBuffer);
    const placed = await placedPhotoNames(dir, photosMax);
    const known = new Set(placed);
    if (discard.some((photo) => !known.has(photo)))
      throw new CoverageError('bad-keepset', 400);

    const folder = path.join(dir, 'keepsets');
    let realFolder;
    try {
      realFolder = await fsCall('realpath', folder);
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      throw new CoverageError('nas-unwritable', 500);
    }
    if (!isInside(dir, realFolder)) throw new CoverageError('nas-unwritable', 500);
    try {
      const stat = await fsCall('stat', realFolder);
      if (!stat.isDirectory()) throw new CoverageError('nas-unwritable', 500);
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      throw new CoverageError('nas-unwritable', 500);
    }

    const stem = keepsetStem(name);
    const excludeText = discard.map((photo) => `${photo}\n`).join('');
    const kept = placed.length - discard.length;

    for (let attempt = 0; attempt < MAX_STEM_ATTEMPTS; attempt += 1) {
      const file = attempt === 0 ? stem : `${stem}-${attempt + 1}`;
      const jsonName = `${file}.json`;
      try {
        await fsCall('stat', path.join(realFolder, jsonName));
        continue; // taken: never overwrite
      } catch (error) {
        if (error instanceof CoverageError) throw error;
        if (!MISSING_CODES.has(errnoOf(error)))
          throw new CoverageError('nas-unwritable', 500);
      }
      const doc = {
        name,
        file,
        model,
        saved_at: localStamp(),
        note: note.slice(0, 500),
        photos: placed.length,
        kept,
        discard,
      };
      const excludeName = `${file}.train_exclude.txt`;
      const excludeTmp = path.join(realFolder, `.${excludeName}.${PROCESS_TAG}.tmp`);
      const jsonTmp = path.join(realFolder, `.${jsonName}.${PROCESS_TAG}.tmp`);
      try {
        await fsCall('writeFile', excludeTmp, excludeText, { mode: 0o664 });
        await fsCall('writeFile', jsonTmp, JSON.stringify(doc, null, 1), {
          mode: 0o664,
        });
        // link() is the atomic "create only if absent" step, used for BOTH
        // files so a save never replaces anything already there: the exclude
        // list first, then the json (a set is listed only once its json
        // exists, so it is listed only when complete). Either name taken ->
        // the next stem; only a file this save created is ever removed.
        if (!(await linkNew(excludeTmp, realFolder, excludeName))) continue;
        if (!(await linkNew(jsonTmp, realFolder, jsonName))) {
          await unlinkQuiet(realFolder, excludeName);
          continue;
        }
        return { ok: true, file, kept, discarded: discard.length };
      } catch (error) {
        if (error instanceof CoverageError) throw error;
        throw new CoverageError('nas-unwritable', 500);
      } finally {
        await unlinkQuiet(realFolder, path.basename(jsonTmp));
        await unlinkQuiet(realFolder, path.basename(excludeTmp));
      }
    }
    throw new CoverageError('nas-unwritable', 500);
  }

  /**
   * Create folder/name as a hard link to tmp, never replacing an existing
   * file. -> true when created, false when the name is already taken.
   */
  async function linkNew(tmp, folder, name) {
    try {
      await fsCall('link', tmp, path.join(folder, name));
      return true;
    } catch (error) {
      if (error instanceof CoverageError) throw error;
      if (errnoOf(error) === 'EEXIST') return false;
      throw new CoverageError('nas-unwritable', 500);
    }
  }

  async function unlinkQuiet(folder, name) {
    try {
      await fsCall('unlink', path.join(folder, name));
    } catch {
      // A temp file that will not go away is not the caller's problem.
    }
  }

  /**
   * Save one keep set, mirroring the S3 server's POST exactly: a name, a
   * discard list of real placed photos and an optional note become
   * `<file>.train_exclude.txt` plus `<file>.json`, never overwriting.
   * @param {string} dir
   * @param {string} model
   * @param {Buffer} bodyBuffer the request body, already size-capped
   * @param {number} photosMax cap for this model's photos.json
   */
  async function saveKeepset(dir, model, bodyBuffer, photosMax) {
    // An absent or unusable cap must not mean "read whatever is there": fall
    // back to the same cap the photos.json route uses.
    const limit =
      Number.isSafeInteger(photosMax) && photosMax > 0
        ? photosMax
        : COVERAGE_ASSET_LIMITS['photos.json'];
    return withDirLock(dir, () => saveInner(dir, model, bodyBuffer, limit));
  }

  return { resolveModelDir, readAsset, listKeepsets, saveKeepset };
}
