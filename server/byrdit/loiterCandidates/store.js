// Byrd-IT: on-disk store for the normalized AIS loiter-point candidates
// (card t_7224d971). <root>/*.json each hold one source file's already-
// normalized `{ points, scope, method, generatedFrom }` (written by
// scripts/load_loiter_candidates.mjs, never by the HTTP server). The server
// only reads and merges; <root> is OUTSIDE the git checkout (GEV_LOITER_
// CANDIDATES_DIR, default ~/gev-data/loiter-candidates) so a deploy never
// touches it and a new research file is loaded with no code change.

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

export const CANDIDATES_DIR_ENV = 'GEV_LOITER_CANDIDATES_DIR';

/** Store root: an absolute env override, else ~/gev-data/loiter-candidates. */
export function defaultRoot(env = process.env) {
  const set = env?.[CANDIDATES_DIR_ENV];
  return set && path.isAbsolute(set)
    ? set
    : path.join(homedir(), 'gev-data', 'loiter-candidates');
}

/**
 * Atomic write of a JSON-serializable value: temp file in the same
 * directory, fsync, rename, directory fsync. Mirrors the boats/trips store
 * convention so a crash mid-write never leaves a half-written file.
 * @param {string} file
 * @param {unknown} value
 */
export function atomicWriteJson(file, value) {
  const data = `${JSON.stringify(value, null, 2)}\n`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    const dirFd = openSync(path.dirname(file), 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best-effort (not every filesystem supports it).
  }
}

/**
 * The `.json` files directly under root, sorted for a stable merge order.
 * A missing or unreadable directory is simply empty (first run, no files
 * loaded yet).
 * @param {string} root
 */
function listFiles(root) {
  try {
    return readdirSync(root)
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

/**
 * All candidate points merged from every file under root, plus the union of
 * every file's scope/method as `sources[]`. Not cached: this is a 2-user
 * feature reading a handful of small files, so re-reading on every request
 * is cheap, and it means a `scripts/load_loiter_candidates.mjs` run is
 * visible on the very next request with no restart and no cache-invalidation
 * bug to get wrong (an earlier mtime-keyed cache here gave a false hit when
 * two writes to the same file landed in the same millisecond).
 * @param {string} [root]
 * @returns {{ points: object[], sources: object[] }}
 */
export function loadCandidates(root = defaultRoot()) {
  const files = listFiles(root);
  const points = [];
  const sources = [];
  for (const name of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path.join(root, name), 'utf8'));
    } catch {
      // A corrupt or half-written file is skipped, not fatal to the others.
      continue;
    }
    if (Array.isArray(parsed?.points)) points.push(...parsed.points);
    sources.push({
      file: name,
      scope: parsed?.scope ?? null,
      method: parsed?.method ?? null,
      generatedFrom: parsed?.generatedFrom ?? null,
      count: Array.isArray(parsed?.points) ? parsed.points.length : 0,
    });
  }
  return { points, sources };
}
