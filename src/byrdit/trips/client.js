/**
 * Saved trips: the browser side of /api/byrdit/trips. Every write carries the
 * API's CSRF proof (`X-Requested-With: gev`). Errors come back as
 * `TripsError` with the server's short code only; the response text is never
 * put into an error message.
 */
export const API_PREFIX = '/api/byrdit/trips';
/** The formats a trip may be stored in (the server's list). */
export const TRIP_FORMATS = Object.freeze(['geojson', 'kml', 'gpx', 'kmz']);
/** Largest stored file, in bytes (the server's cap). */
export const MAX_TRIP_BYTES = 5 * 1024 * 1024;

export class TripsError extends Error {
  constructor(code, status = 0) {
    super(`Trips request failed (${code})`);
    this.name = 'TripsError';
    this.code = code;
    this.status = status;
  }
}

const TRIP_ID = /^tr_[0-9a-f]{16}$/;
const CODE = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * @param {{ fetchImpl?: typeof fetch }} [deps]
 */
export function createTripsClient({ fetchImpl = globalThis.fetch } = {}) {
  async function call(method, path = '', body) {
    if (typeof fetchImpl !== 'function') {
      throw new TripsError('offline');
    }
    const headers = { accept: 'application/json' };
    if (method !== 'GET') headers['x-requested-with'] = 'gev';
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(`${API_PREFIX}${path}`, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new TripsError('offline');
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
      throw new TripsError(code, Number(response.status) || 0);
    }
    if (!json || typeof json !== 'object') {
      throw new TripsError('bad-reply', Number(response.status) || 0);
    }
    return json;
  }
  const idPath = (id) => {
    if (typeof id !== 'string' || !TRIP_ID.test(id)) {
      throw new TripsError('not-found', 404);
    }
    return `/${id}`;
  };
  return {
    /** The caller's login name, or 'local' without a proxy login. */
    async me() {
      const json = await call('GET', '/me');
      return {
        user: String(json.user ?? 'local'),
        admin: json.admin === true,
      };
    },
    /** The logins a trip may be shared with (names only). */
    async users() {
      const json = await call('GET', '/users');
      return Array.isArray(json.users) ? json.users.map(String) : [];
    },
    /** My own trips and the ones shared with me, newest first. */
    async list() {
      const json = await call('GET');
      return Array.isArray(json.trips) ? json.trips : [];
    },
    /** My own linked copy of a trip shared with me (the original is kept). */
    async copy(id) {
      return (await call('POST', `${idPath(id)}/copy`, {})).trip;
    },
    /** One trip: `{ trip, content }` — content is text, or base64 for KMZ. */
    async get(id) {
      const json = await call('GET', idPath(id));
      if (!json.trip || typeof json.trip !== 'object') {
        throw new TripsError('bad-reply');
      }
      return { trip: json.trip, content: String(json.content ?? '') };
    },
    /**
     * Save a new trip. `content` is text for geojson/kml/gpx and base64 for
     * kmz.
     */
    async create({ name, format, content, meta, onAtLoad }) {
      const json = await call('POST', '', {
        name,
        format,
        content,
        ...(meta === undefined ? {} : { meta }),
        ...(onAtLoad === undefined ? {} : { onAtLoad }),
      });
      return json.trip;
    },
    /** Rename, replace the file or change the planner meta (owner only). */
    async update(id, changes) {
      return (await call('PUT', idPath(id), changes)).trip;
    },
    /** Change the share list (owner only). */
    async share(id, sharedWith) {
      return (await call('PUT', idPath(id), { sharedWith })).trip;
    },
    /** Move a trip to the server's trash (owner only). */
    async remove(id) {
      await call('DELETE', idPath(id));
      return true;
    },
  };
}
