/**
 * Per-source cache for the ocean layers: one JSON file per source under
 * `<cacheDir>/<sourceId>.json`, mirrored in memory.
 *
 * The point of the disk copy is a restart without a re-download: the ENC set
 * alone is seventy pages of ArcGIS. A record set is therefore only replaced by
 * a refresh that is plausible for its publisher, and a refresh far smaller than
 * the last good copy is refused the way `server/providers/shipwrecks.js`
 * refuses one, while the old copy stays usable until its max-stale age.
 */

import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

export const DEFAULT_OCEAN_CACHE_DIR = path.join(
  process.cwd(),
  '.gev-cache',
  'byrdit-ocean',
);

/** A failed source waits this long before it is asked again... */
export const RETRY_BASE_MS = 15 * 60 * 1000;
/** ...doubling per consecutive failure, up to a day. */
export const RETRY_MAX_MS = 24 * 60 * 60 * 1000;
/** A refresh with fewer than this share of the last good records is refused. */
export const MIN_KEEP_RATIO = 0.5;

/** Backoff before the next attempt after `failures` consecutive failures. */
export function retryDelayMs(failures) {
  const count = Math.max(1, Math.trunc(Number(failures) || 1));
  return Math.min(RETRY_BASE_MS * 2 ** (count - 1), RETRY_MAX_MS);
}

function emptyEntry() {
  return {
    records: [],
    fetchedAt: null,
    dataAsOf: null,
    retryAt: 0,
    failures: 0,
  };
}

/** A cache file is trusted only for the shape this module writes. */
function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.records)) return null;
  const fetchedAt = raw.fetchedAt === null ? null : Number(raw.fetchedAt);
  if (fetchedAt !== null && !Number.isFinite(fetchedAt)) return null;
  const records = raw.records.filter(
    (record) =>
      record &&
      typeof record === 'object' &&
      typeof record.key === 'string' &&
      record.key !== '' &&
      record.properties &&
      typeof record.properties === 'object' &&
      typeof record.properties.name === 'string' &&
      record.properties.name !== '' &&
      record.geometry &&
      typeof record.geometry === 'object',
  );
  if (!records.length && fetchedAt === null) {
    // Nothing has ever been fetched; only the backoff is worth keeping.
    if (!Number.isFinite(Number(raw.retryAt))) return null;
  }
  return {
    records,
    fetchedAt,
    dataAsOf: typeof raw.dataAsOf === 'string' ? raw.dataAsOf : null,
    retryAt: Number.isFinite(Number(raw.retryAt)) ? Number(raw.retryAt) : 0,
    failures: Number.isFinite(Number(raw.failures)) ? Number(raw.failures) : 0,
  };
}

/**
 * @param {{cacheDir?: string}} [options]
 * @returns {object} `read`, `write`, `commit`, `fail` and the resolved paths.
 */
export function createOceanStore({ cacheDir = DEFAULT_OCEAN_CACHE_DIR } = {}) {
  const entries = new Map();
  const loading = new Map();

  const fileFor = (id) => path.join(cacheDir, `${id}.json`);

  /**
   * The cached entry for a source, loaded once from disk. A corrupt or
   * unreadable file is treated as no copy at all and overwritten next time.
   */
  async function read(id) {
    if (entries.has(id)) return entries.get(id);
    if (loading.has(id)) return loading.get(id);
    const pending = (async () => {
      let entry = null;
      try {
        const raw = await fsp.readFile(fileFor(id), 'utf8');
        entry = sanitizeEntry(JSON.parse(raw));
      } catch {
        entry = null;
      }
      entries.set(id, entry);
      loading.delete(id);
      return entry;
    })();
    loading.set(id, pending);
    return pending;
  }

  async function write(id, entry) {
    entries.set(id, entry);
    await fsp.mkdir(cacheDir, { recursive: true });
    const file = fileFor(id);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fsp.writeFile(temporary, JSON.stringify(entry), 'utf8');
      await fsp.rename(temporary, file);
    } catch (error) {
      await fsp.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Replace a source's records with a fresh answer, unless it is far smaller
   * than the last good copy while that copy is still usable.
   *
   * @param {string} id - Source id.
   * @param {{records: object[], dataAsOf: string|null, at: number,
   *   maxStaleMs: number}} next - The refresh result.
   * @returns {Promise<{accepted: boolean, entry: object}>}
   */
  async function commit(id, { records, dataAsOf, at, maxStaleMs }) {
    const previous = await read(id);
    const usable =
      previous !== null &&
      previous.records.length > 0 &&
      Number.isFinite(previous.fetchedAt) &&
      at - previous.fetchedAt <= maxStaleMs;
    if (usable && records.length < previous.records.length * MIN_KEEP_RATIO)
      return { accepted: false, entry: previous };
    const entry = {
      records,
      fetchedAt: at,
      dataAsOf: dataAsOf ?? null,
      retryAt: 0,
      failures: 0,
    };
    await write(id, entry);
    return { accepted: true, entry };
  }

  /**
   * Record a failed refresh: keep whatever good copy exists and hold the
   * source back with a doubling backoff. The backoff is persisted so a restart
   * does not immediately re-ask a publisher that is down.
   */
  async function fail(id, { at }) {
    const previous = (await read(id)) ?? emptyEntry();
    const failures = previous.failures + 1;
    const entry = {
      records: previous.records,
      fetchedAt: previous.fetchedAt,
      dataAsOf: previous.dataAsOf,
      retryAt: at + retryDelayMs(failures),
      failures,
    };
    await write(id, entry);
    return entry;
  }

  return { cacheDir, fileFor, read, write, commit, fail };
}
