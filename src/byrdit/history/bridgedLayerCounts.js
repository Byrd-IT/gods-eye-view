import {
  DEFAULT_COLLECTOR_TIMEOUT_MS,
  parseCollectorUrls,
} from './collectorBridge.js';
import { enabledBridgeFeeds } from './feeds.js';

/**
 * Layer counts for layers whose feed the collector bridge owns (t_918dddef).
 *
 * With GEV_BRIDGE_<FEED>=1 the provider plugin below the bridge never sees a
 * request, so its own cache (the one `/api/layer-counts` used to read) stops
 * moving: Context showed flights 19 h and satellites 17 d old while the layers
 * themselves were live. This reads the SAME collector snapshot the bridge
 * serves, `GET <GEV_COLLECTOR_URLS>/v1/latest/<feed>`, in order, first 200
 * wins. No upstream is ever contacted (D7), and a flights read without a
 * `view` lease creates no demand. `at` is the collector's own last-ok time,
 * so an old collector copy still reads as old.
 */

/** A count read is reused this long, so Context polling never hammers the collector. */
export const BRIDGED_COUNT_TTL_MS = 30_000;

/**
 * Collector snapshot of one feed.
 * @returns {Promise<?{body: string, at: number}>} null when no collector answers 200
 */
export async function readCollectorSnapshot(
  collectorFeed,
  {
    urls,
    timeoutMs = DEFAULT_COLLECTOR_TIMEOUT_MS,
    fetchImpl = (...args) => globalThis.fetch(...args),
    now = () => Date.now(),
  },
) {
  for (const base of urls) {
    try {
      const response = await fetchImpl(`${base}/v1/latest/${collectorFeed}`, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      if (response.status !== 200) continue;
      const lastOk = Number(response.headers.get('x-feed-last-ok'));
      const age = Number(response.headers.get('x-feed-age-ms'));
      const at =
        response.headers.get('x-feed-last-ok') && Number.isFinite(lastOk)
          ? lastOk
          : Number.isFinite(age) && response.headers.get('x-feed-age-ms')
            ? now() - age
            : null;
      return { body: text, at };
    } catch {
      /* unreachable or timed out: next collector */
    }
  }
  return null;
}

/**
 * A count source (read + warm) answering from the collector.
 * @param {object} options
 * @param {string[]} options.collectorFeeds snapshots to read, all in one count
 * @param {(snapshots: Array<?{body: string, at: ?number}>) => ?{count: number, at: ?number, complete?: boolean}} options.count
 */
export function createBridgedCountSource({
  collectorFeeds,
  count,
  urls,
  timeoutMs,
  fetchImpl,
  now = () => Date.now(),
  ttlMs = BRIDGED_COUNT_TTL_MS,
}) {
  let cached = null; // { at: readTime, value }
  let inflight = null;
  const run = () => {
    inflight ??= (async () => {
      try {
        const snapshots = await Promise.all(
          collectorFeeds.map((feed) =>
            readCollectorSnapshot(feed, { urls, timeoutMs, fetchImpl, now }),
          ),
        );
        const value = snapshots.some(Boolean) ? count(snapshots) : null;
        cached = { at: now(), value };
        return value;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
  return {
    read: () => (cached && now() - cached.at < ttlMs ? cached.value : run()),
    /** The collector owns the upstream fetch; a warm-up is one fresh collector read. */
    warm: () => run(),
  };
}

/** Whether this feed's layer is answered by the bridge (flag read from env). */
export const bridgeOwns = (env, feedName) =>
  enabledBridgeFeeds(env).includes(feedName);

export { parseCollectorUrls };
