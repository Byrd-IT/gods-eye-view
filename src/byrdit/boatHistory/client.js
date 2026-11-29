/**
 * Boats: the browser side of `/api/byrdit/boats` (see ./DESIGN.md).
 *
 * Every write carries the API's CSRF proof (`X-Requested-With: gev`); reads
 * never do. Errors come back as `BoatsError` with the server's short code
 * only — the response text is never put into a message, because it can carry
 * the request or an Elasticsearch reply.
 *
 * Text is English: `src/byrdit/**` is exempt from the unmarked-text scan.
 */

/** Where the boat directory, the shared list and the history job live. */
export const API_PREFIX = '/api/byrdit/boats';

/** Directory states the server answers, in the order it reports them. */
export const DIRECTORY_STATES = Object.freeze([
  'ready',
  'loading',
  'unreadable',
  'off',
]);

/** The sort keys `/directory/search` accepts. */
export const SEARCH_SORTS = Object.freeze([
  'name',
  'length',
  'lastSeen',
  'daysSeen',
  'type',
  'flag',
]);

/** One MMSI: nine digits, the server's own rule. */
export const MMSI_PATTERN = /^\d{9}$/;

/** A short error code the server is allowed to send. */
const CODE = /^[a-z][a-z0-9_-]{0,40}$/;

export class BoatsError extends Error {
  /**
   * @param {string} code - the server's short code, or a client-side one.
   * @param {number} [status]
   */
  constructor(code, status = 0) {
    super(`Boats request failed (${code})`);
    this.name = 'BoatsError';
    this.code = code;
    this.status = status;
  }
}

/** A query string from defined, non-empty values; arrays join with commas. */
export function queryString(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (!value.length) continue;
      search.set(key, value.join(','));
      continue;
    }
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/** The directory state a `me` answer means, defaulting to off. */
export function directoryState(value) {
  return DIRECTORY_STATES.includes(value) ? value : 'off';
}

/** The one boat-list row shape the card and the finder rely on. */
function boatRow(row) {
  return {
    mmsi: String(row?.mmsi ?? ''),
    name: String(row?.name ?? ''),
    addedBy: String(row?.addedBy ?? ''),
    addedAt: String(row?.addedAt ?? ''),
    canRemove: row?.canRemove === true,
  };
}

/**
 * @param {{ fetchImpl?: typeof fetch }} [deps]
 */
export function createBoatsClient({ fetchImpl = globalThis.fetch } = {}) {
  /**
   * One request. `body` is JSON; the reply must be a JSON object.
   * @param {'GET'|'POST'|'PUT'|'DELETE'} method
   * @param {string} path
   * @param {{ body?: object, query?: object }} [options]
   */
  async function call(method, path = '', { body, query } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new BoatsError('offline');
    }
    const headers = { accept: 'application/json' };
    if (method !== 'GET') headers['x-requested-with'] = 'gev';
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(`${API_PREFIX}${path}${queryString(query)}`, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new BoatsError('offline');
    }
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    if (!response.ok) {
      const code =
        typeof json?.error === 'string' && CODE.test(json.error)
          ? json.error
          : 'http';
      throw new BoatsError(code, Number(response.status) || 0);
    }
    if (!json || typeof json !== 'object') {
      throw new BoatsError('bad-reply', Number(response.status) || 0);
    }
    return json;
  }

  /** A path segment from an MMSI, refused before any request when malformed. */
  const mmsiPath = (mmsi) => {
    if (typeof mmsi !== 'string' || !MMSI_PATTERN.test(mmsi)) {
      throw new BoatsError('bad-request', 400);
    }
    return `/${mmsi}`;
  };

  return {
    /** The caller's name, whether it is the admin, and the directory's state. */
    async me() {
      const json = await call('GET', '/me');
      return {
        user: String(json.user ?? 'local'),
        admin: json.admin === true,
        directory: directoryState(json.directory),
      };
    },

    /**
     * The active shared list and this person's ticks.
     * @param {{ removed?: boolean }} [options] - admin only: include removed boats.
     */
    async list({ removed = false } = {}) {
      const json = await call('GET', '/list', {
        query: removed ? { removed: 1 } : undefined,
      });
      return {
        boats: Array.isArray(json.boats) ? json.boats.map(boatRow) : [],
        selected: Array.isArray(json.selected) ? json.selected.map(String) : [],
        removed: Array.isArray(json.removed) ? json.removed.map(boatRow) : [],
      };
    },

    /** Add one boat: `{ boat, existed }`. */
    async add({ mmsi, name } = {}) {
      const json = await call('POST', '/list', {
        body: {
          mmsi: String(mmsi ?? ''),
          ...(name === undefined || name === '' ? {} : { name: String(name) }),
        },
      });
      return { boat: boatRow(json.boat), existed: json.existed === true };
    },

    /** Add many boats (the server's cap is 50). */
    async addMany(boats = []) {
      const json = await call('POST', '/list/bulk', {
        body: {
          boats: boats.map((boat) => ({
            mmsi: String(boat?.mmsi ?? ''),
            ...(boat?.name === undefined || boat.name === ''
              ? {}
              : { name: String(boat.name) }),
          })),
        },
      });
      const rows = (value) => (Array.isArray(value) ? value.map(boatRow) : []);
      return {
        added: rows(json.added),
        existed: rows(json.existed),
        refused: Array.isArray(json.refused)
          ? json.refused.map((row) => {
              // The server names a refusal in `reason`; older rows said `error`.
              const code = String(row?.reason ?? row?.error ?? '');
              return {
                mmsi: String(row?.mmsi ?? ''),
                error: CODE.test(code) ? code : '',
              };
            })
          : [],
      };
    },

    /** Remove one boat (soft delete; the adder or the admin only). */
    async remove(mmsi) {
      await call('DELETE', `/list${mmsiPath(mmsi)}`);
      return true;
    },

    /** Save this person's ticks: `{ selected }`. */
    async select(mmsi = []) {
      const json = await call('PUT', '/selection', {
        body: { mmsi: mmsi.map(String) },
      });
      return {
        selected: Array.isArray(json.selected) ? json.selected.map(String) : [],
      };
    },

    /**
     * Search the directory.
     * `bbox` is `[w, s, e, n]`; it only matters with `area: 'view'`.
     */
    async search(params = {}) {
      const json = await call('GET', '/directory/search', {
        query: {
          q: params.q,
          type: params.type,
          flag: params.flag,
          lenMin: params.lenMin,
          lenMax: params.lenMax,
          seenSince: params.seenSince,
          area: params.area,
          bbox: params.bbox,
          reports: params.reports,
          sort: params.sort,
          dir: params.dir,
          limit: params.limit,
        },
      });
      return {
        status: directoryState(json.status ?? 'ready'),
        boats: Array.isArray(json.boats) ? json.boats : [],
        total: Number(json.total) || 0,
      };
    },

    /** The type and flag dropdowns: `{ status, types, flags }`. */
    async facets() {
      const json = await call('GET', '/directory/facets');
      const rows = (value) =>
        Array.isArray(value)
          ? value.map((row) => ({
              name: String(row?.name ?? ''),
              count: Number(row?.count) || 0,
            }))
          : [];
      return {
        status: directoryState(json.status ?? 'ready'),
        types: rows(json.types),
        flags: rows(json.flags),
      };
    },

    /** Run the spot computation. The body is sent exactly as built. */
    async history(body) {
      return call('POST', '/history', { body });
    },
  };
}
