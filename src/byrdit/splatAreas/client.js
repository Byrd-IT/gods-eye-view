/**
 * Splat build areas: the browser side of /api/byrdit/splat-areas. Every
 * write carries the API's CSRF proof (`X-Requested-With: gev`). Errors come
 * back as `SplatAreasError` with the server's short code only; the response
 * text is never put into an error message.
 */
export const API_PREFIX = '/api/byrdit/splat-areas';

export class SplatAreasError extends Error {
  constructor(code, status = 0) {
    super(`Splat areas request failed (${code})`);
    this.name = 'SplatAreasError';
    this.code = code;
    this.status = status;
  }
}

const AREA_ID = /^sa_[0-9a-f]{16}$/;
const CODE = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * @param {{ fetchImpl?: typeof fetch }} [deps]
 */
export function createSplatAreasClient({ fetchImpl = globalThis.fetch } = {}) {
  async function call(method, path = '', body) {
    if (typeof fetchImpl !== 'function') {
      throw new SplatAreasError('offline');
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
      throw new SplatAreasError('offline');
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
      throw new SplatAreasError(code, Number(response.status) || 0);
    }
    if (!json || typeof json !== 'object') {
      throw new SplatAreasError('bad-reply', Number(response.status) || 0);
    }
    return json;
  }
  const idPath = (id) => {
    if (typeof id !== 'string' || !AREA_ID.test(id)) {
      throw new SplatAreasError('not-found', 404);
    }
    return `/${id}`;
  };
  return {
    /** `{areas: true, user, admin}` signed in, `{areas: false}` not. */
    async me() {
      const json = await call('GET', '/me');
      return json.areas === true
        ? {
            areas: true,
            user: String(json.user ?? ''),
            admin: json.admin === true,
          }
        : { areas: false };
    },
    async list() {
      const json = await call('GET');
      return Array.isArray(json.areas) ? json.areas : [];
    },
    async create({ name, note, shape }) {
      return (await call('POST', '', { name, note, shape })).area;
    },
    async update(id, changes) {
      return (await call('PATCH', idPath(id), changes)).area;
    },
    async remove(id) {
      await call('DELETE', idPath(id));
      return true;
    },
  };
}
