/**
 * Read-only Elasticsearch client for /api/history (gev-history DESIGN 4.3,
 * card B9 item 5).
 *
 * - Reader key ONLY: GEV_HISTORY_ES_API_KEY must be the B1 key
 *   `gev-history-reader` (or the name in GEV_HISTORY_READER_KEY_NAME). Before
 *   the first query the client asks ES who the key is
 *   (/_security/_authenticate) and refuses to run with any other key, e.g.
 *   the collector's write key, so a mis-pasted .env cannot turn the history
 *   API into a writer. The check is repeated after a failure.
 * - Fixed endpoints only: _search, _pit (open/close) on the index names in
 *   HISTORY_INDICES. There is no path or body passthrough from the request.
 * - Errors never leak: every failure (network, timeout, non-2xx, bad JSON,
 *   shard failures) becomes HistoryUnavailableError with a short internal
 *   `reason` for the server log; the HTTP layer answers 503
 *   {error:'history_unavailable'} without it.
 */

export const DEFAULT_ES_TIMEOUT_MS = 10_000;
/**
 * Deadline of one ES request of a VESSEL history read (t_85f317d7). Vessel
 * slices and tracks are collapse/doc-value reads over billions of AIS docs on
 * spinning disks. Measured cold on the live cluster 2027-01-02, global slices
 * took 3-27 s and two of eight still failed at 30 s (they answered in 15-17 s
 * on the retry), past the client's 10 s default. Only these reads ask for the
 * longer deadline (search/searchAll `timeoutMs`, never below the client's).
 */
export const VESSEL_ES_TIMEOUT_MS = 45_000;
export const DEFAULT_READER_KEY_NAME = 'gev-history-reader';
export const PIT_KEEP_ALIVE = '30s';
/** PIT keep-alive of a read whose request deadline exceeds 30 s. */
export const PIT_KEEP_ALIVE_LONG = '60s';
/** No read deadline is ever raised past this (the reverse proxy's limit). */
export const MAX_ES_TIMEOUT_MS = 60_000;
/**
 * All ES requests of one vessel TRACK together (PIT open, pages, sampling).
 * The order is per request (45 s) < whole track (this) < the vessels layer's
 * wait (TRACK_TIMEOUT_MS, 55 s) < the reverse proxy (60 s).
 */
export const VESSEL_TRACK_BUDGET_MS = 50_000;
export const PAGE_SIZE = 5_000;
/** Largest ES response body read (bytes); a slice page is ~1-3 MB. */
export const MAX_ES_BODY_BYTES = 48 * 1024 * 1024;

/** Every index expression the history API may read (no others). */
export const HISTORY_INDICES = Object.freeze({
  ingestLog: 'gev-history-ingest-log',
  military: 'gev-history-military',
  adsblol: 'gev-history-aircraft-adsblol,gev-history-aircraft-adsblol-hist',
  opensky: 'gev-history-aircraft-opensky',
  fires: 'gev-history-fires,gev-history-fires-hist-*',
  perimeters: 'gev-history-perimeters,gev-history-perimeters-hist-*',
  cyclones: 'gev-history-cyclones,gev-history-cyclones-hist-*',
  launches: 'gev-history-launches,gev-history-launches-hist-*',
  // B10: AISStream recorder + the NOAA MarineCadastre archive (B18)
  vessels: 'gev-history-vessels,gev-history-vessels-noaa',
  // t_18bdc983: the boat history tool queries each AIS stream ALONE (the
  // comma pair above 504s at the proxy on big aggregations) and reads the
  // vessel directory the ops card t_d4b326f7 builds.
  vesselsLive: 'gev-history-vessels',
  vesselsNoaa: 'gev-history-vessels-noaa',
  // Three-stream routing (t_b70503ac): the quarterly NOAA copy holds the
  // verified range [2020-01-05T16:13:46Z, cutoff) and `vesselsAll` is the
  // one expression a single search may span (see vesselRouting.js).
  vesselsQuarterly: 'gev-quarterly-vessels-noaa',
  vesselsAll:
    'gev-history-vessels,gev-history-vessels-noaa,gev-quarterly-vessels-noaa',
  vesselDirectory: 'gev-history-vessel-directory',
  vesselStatic: 'gev-history-vessel-static',
  transit: 'gev-history-transit',
  bikeshare: 'gev-history-bikeshare',
  bikeshareStations: 'gev-history-bikeshare-stations',
  // B12c: CelesTrak GP (recorded group 'active'), USGS quakes + the B13
  // archive, wind cycle ids (no grids), imagery availability metadata
  gp: 'gev-history-gp',
  // t_fb39d790: Space-Track GP_HISTORY archive (no group column; snap in s)
  gpHist: 'gev-history-gp-hist-*',
  quakes: 'gev-history-quakes,gev-history-quakes-hist-*',
  // t_a49a1f4a (2B, decision B): the live collector alone and the B13
  // archive alone, for the archive-only revised-later fallback
  quakesLive: 'gev-history-quakes',
  quakesArchive: 'gev-history-quakes-hist-*',
  cycles: 'gev-history-cycles',
  imagery: 'gev-history-imagery',
  // t_7d3de14d: ECCC AQHI hourly observations (change-only) and the GNSS
  // integrity cells (one doc per cell per 5 min snapshot)
  aqhi: 'gev-history-aqhi',
  gnss: 'gev-history-gnss-integrity',
  // t_7d3de14d: recorded USGS gauge readings (read-only, owner decision 2A)
  water: 'usgs-water-levels',
});
const ALLOWED = new Set(Object.values(HISTORY_INDICES));
/**
 * Response filters (filter_path) a search may ask for (t_5dc0e0c3: the
 * doc-value collapse pages of historyCollapse.js). Each keeps `timed_out`
 * and `_shards.failed`, which checkShards reads.
 */
export const SEARCH_FILTER_PATHS = Object.freeze([
  'took,timed_out,_shards.failed,hits.hits._id,hits.hits.fields',
]);
const FILTER_PATHS = new Set(SEARCH_FILTER_PATHS);

export class HistoryUnavailableError extends Error {
  constructor(reason) {
    super('history_unavailable');
    this.reason = String(reason).slice(0, 120);
  }
}

/** Client configuration from the environment; null when not configured. */
export function esConfigFromEnv(env = {}) {
  const url = String(env.GEV_HISTORY_ES_URL ?? '').trim();
  const apiKey = String(env.GEV_HISTORY_ES_API_KEY ?? '').trim();
  if (!url || !apiKey) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    return null;
  const timeout = Number(env.GEV_HISTORY_ES_TIMEOUT_MS);
  return {
    url: parsed.href.replace(/\/+$/, ''),
    apiKey,
    readerKeyName:
      String(env.GEV_HISTORY_READER_KEY_NAME ?? '').trim() ||
      DEFAULT_READER_KEY_NAME,
    timeoutMs:
      Number.isInteger(timeout) && timeout > 0 && timeout <= 60_000
        ? timeout
        : DEFAULT_ES_TIMEOUT_MS,
  };
}

/**
 * @param {object} options
 * @param {string} options.url ES base URL
 * @param {string} options.apiKey reader API key (encoded form)
 * @param {string} [options.readerKeyName]
 * @param {number} [options.timeoutMs] deadline for the whole request (headers + body)
 * @param {number} [options.maxBodyBytes] largest body read, enforced while streaming
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createHistoryEsClient({
  url,
  apiKey,
  readerKeyName = DEFAULT_READER_KEY_NAME,
  timeoutMs = DEFAULT_ES_TIMEOUT_MS,
  maxBodyBytes = MAX_ES_BODY_BYTES,
  fetchImpl = (...args) => globalThis.fetch(...args),
}) {
  let verified = null; // Promise<void> while/after the identity check

  /**
   * The deadline of one request: the client's `timeoutMs`, raised (never
   * lowered) to a caller's per-read `timeoutMs` (t_85f317d7: vessel reads
   * get VESSEL_ES_TIMEOUT_MS). Anything else keeps the client deadline.
   */
  function deadlineOf(readTimeoutMs) {
    const asked = Number(readTimeoutMs);
    return Number.isFinite(asked) && asked > timeoutMs
      ? Math.min(asked, MAX_ES_TIMEOUT_MS)
      : timeoutMs;
  }

  /**
   * One ES request. The deadline (timeoutMs) covers the WHOLE exchange:
   * connect, headers AND body. The body is read as a byte stream and
   * abandoned as soon as it passes maxBodyBytes (no unbounded buffering).
   */
  async function call(method, path, body, readTimeoutMs, deadlineAt) {
    // `deadlineAt` (epoch ms) is what a multi-request read has left in all
    const left = Number.isFinite(deadlineAt)
      ? Math.max(1, deadlineAt - Date.now())
      : Infinity;
    const controller = new AbortController();
    let timedOut = false;
    let rejectDeadline;
    const deadline = new Promise((_, reject) => (rejectDeadline = reject));
    deadline.catch(() => {});
    const timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
        rejectDeadline(new HistoryUnavailableError('es_timeout'));
      },
      Math.min(deadlineOf(readTimeoutMs), left),
    );
    const fail = (reason) =>
      new HistoryUnavailableError(timedOut ? 'es_timeout' : reason);
    try {
      let response;
      try {
        response = await Promise.race([
          fetchImpl(url + path, {
            method,
            headers: {
              Authorization: `ApiKey ${apiKey}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal,
          }),
          deadline,
        ]);
      } catch (error) {
        if (error instanceof HistoryUnavailableError) throw error;
        throw fail(error?.name === 'AbortError' ? 'es_timeout' : 'es_network');
      }
      const length = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(length) && length > maxBodyBytes) {
        controller.abort();
        response.body?.cancel?.().catch(() => {});
        throw new HistoryUnavailableError('es_body_too_large');
      }
      let text;
      try {
        text = await Promise.race([readBody(response), deadline]);
      } catch (error) {
        controller.abort();
        if (error instanceof HistoryUnavailableError) throw error;
        throw fail('es_read');
      }
      return parseReply(response, text);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Response body as text, at most maxBodyBytes bytes (streamed). */
  async function readBody(response) {
    const stream = response.body;
    if (!stream?.getReader) {
      // non-stream bodies (test doubles): still bounded by the deadline
      const text = await response.text();
      if (new TextEncoder().encode(text).length > maxBodyBytes)
        throw new HistoryUnavailableError('es_body_too_large');
      return text;
    }
    const reader = stream.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBodyBytes)
          throw new HistoryUnavailableError('es_body_too_large');
        chunks.push(value);
      }
    } catch (error) {
      reader.cancel().catch(() => {});
      throw error;
    }
    const all = new Uint8Array(bytes);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.byteLength;
    }
    return new TextDecoder().decode(all);
  }

  function parseReply(response, text) {
    if (!response.ok)
      throw new HistoryUnavailableError(`es_${response.status}`);
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new HistoryUnavailableError('es_bad_json');
    }
    return json;
  }

  function verify() {
    verified ??= call('GET', '/_security/_authenticate').then(
      (who) => {
        const name = who?.api_key?.name;
        if (who?.authentication_type !== 'api_key' || name !== readerKeyName)
          throw new HistoryUnavailableError('not_reader_key');
      },
      (error) => {
        throw error;
      },
    );
    return verified.catch((error) => {
      verified = null; // re-check on the next request
      throw error;
    });
  }

  function indexPath(index) {
    if (!ALLOWED.has(index)) throw new HistoryUnavailableError('index_denied');
    return '/' + index;
  }

  function checkShards(json) {
    if (
      json?.timed_out === true ||
      json?._shards?.failed > 0 ||
      // ES can report a shard as unqueried without counting it failed when a
      // caller allows partial answers. A routed vessel read must never take
      // that path: successful + skipped must cover the shards it asked for.
      (typeof json?._shards?.total === 'number' &&
        typeof json?._shards?.successful === 'number' &&
        json._shards.successful + (json._shards.skipped ?? 0) <
          json._shards.total)
    )
      throw new HistoryUnavailableError('es_partial');
    return json;
  }

  /**
   * Query parameters of a read. Normal history reads keep the historical
   * tolerant behaviour (an index being built must not break unrelated feeds).
   * A routed vessel read passes `requireAllIndices`, which turns a missing
   * stream or a partial shard answer into an error instead of a smaller,
   * silently wrong result.
   */
  function indexParams(requireAllIndices) {
    return requireAllIndices
      ? 'allow_no_indices=false&ignore_unavailable=false'
      : 'allow_no_indices=true&ignore_unavailable=true';
  }

  /**
   * @param {object} [options]
   * @param {string} [options.filterPath] response filter (allowlisted)
   * @param {boolean} [options.requireAllIndices] refuse a partial answer
   * @param {number} [options.timeoutMs] per-read deadline (raised, never
   *   lowered, over the client's): the vessel reads pass
   *   VESSEL_ES_TIMEOUT_MS (t_85f317d7)
   */
  async function search(
    index,
    body,
    {
      filterPath,
      requireAllIndices = false,
      timeoutMs: readTimeoutMs,
      deadlineAt,
    } = {},
  ) {
    await verify();
    // t_5dc0e0c3: a response filter from the fixed allowlist only
    if (filterPath !== undefined && !FILTER_PATHS.has(filterPath))
      throw new HistoryUnavailableError('filter_path_denied');
    const filter =
      filterPath === undefined
        ? ''
        : `&filter_path=${encodeURIComponent(filterPath)}`;
    const partial = requireAllIndices
      ? '&allow_partial_search_results=false'
      : '';
    return checkShards(
      await call(
        'POST',
        `${indexPath(index)}/_search?${indexParams(requireAllIndices)}${partial}${filter}`,
        body,
        readTimeoutMs,
        deadlineAt,
      ),
    );
  }

  /**
   * All hits of `query` up to `maxRows`, paged with a point in time and
   * search_after (DESIGN 4.3: PIT + search_after pages internally).
   * With `stopWhenOver`, an answer whose total exceeds `maxRows` stops after
   * the first page and returns no hits ({stopped: true, total}).
   * `timeoutMs` (per-read deadline, raised over the client's) applies to
   * EVERY request of the read: the PIT open, each page and the close
   * (t_85f317d7, vessel tracks).
   * @returns {Promise<{hits: object[], total: number, truncated: boolean, pages: number}>}
   */
  async function searchAll(
    index,
    {
      query,
      sort,
      _source,
      maxRows,
      pageSize = PAGE_SIZE,
      stopWhenOver = false,
    },
    { requireAllIndices = false, timeoutMs: readTimeoutMs, deadlineAt } = {},
  ) {
    await verify();
    // keep-alive counts from when a request is SENT: it must outlast one
    const keepAlive =
      deadlineOf(readTimeoutMs) > 30_000 ? PIT_KEEP_ALIVE_LONG : PIT_KEEP_ALIVE;
    const opened = await call(
      'POST',
      `${indexPath(index)}/_pit?keep_alive=${keepAlive}&${indexParams(requireAllIndices)}`,
      undefined,
      readTimeoutMs,
      deadlineAt,
    );
    let pit = opened?.id;
    if (typeof pit !== 'string' || !pit)
      throw new HistoryUnavailableError('es_pit');
    const hits = [];
    let total = 0;
    let pages = 0;
    let after;
    const partial = requireAllIndices
      ? '?allow_partial_search_results=false'
      : '';
    try {
      for (;;) {
        const size = Math.min(pageSize, maxRows + 1 - hits.length);
        const json = checkShards(
          await call(
            'POST',
            `/_search${partial}`,
            {
              size,
              query,
              _source,
              pit: { id: pit, keep_alive: keepAlive },
              sort: [...(sort ?? []), { _shard_doc: 'asc' }],
              track_total_hits: pages === 0 ? true : false,
              ...(after ? { search_after: after } : {}),
            },
            readTimeoutMs,
            deadlineAt,
          ),
        );
        pages += 1;
        if (pages === 1) total = json?.hits?.total?.value ?? 0;
        if (typeof json?.pit_id === 'string') pit = json.pit_id;
        // stopWhenOver: the caller has a cheaper way to read an over-cap
        // answer (e.g. /track samples the whole range), so do not page on
        if (stopWhenOver && pages === 1 && total > maxRows) {
          return { hits: [], total, truncated: true, pages, stopped: true };
        }
        const page = json?.hits?.hits ?? [];
        hits.push(...page);
        if (page.length < size || hits.length > maxRows) break;
        after = page.at(-1)?.sort;
        if (!after) break;
      }
    } finally {
      call('DELETE', '/_pit', { id: pit }, readTimeoutMs).catch(() => {});
    }
    const truncated = hits.length > maxRows || total > maxRows;
    return { hits: hits.slice(0, maxRows), total, truncated, pages };
  }

  return { search, searchAll, verify };
}
