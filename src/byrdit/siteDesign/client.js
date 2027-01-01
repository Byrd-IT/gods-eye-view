/**
 * Browser side of the site design store (server/byrdit/siteDesign/api.js).
 * `fetchImpl` is injectable for tests. Every call returns the parsed JSON or
 * throws a SiteDesignError carrying the server's error code.
 *
 * One base, one shape: the routes are the ones in docs/byrdit-site-design.md,
 * the CSRF header is the same `x-requested-with` the plan library uses, and
 * credentials are same-origin so the proxy's identity (X-GEV-User) travels.
 */
export const SITE_DESIGN_BASE = '/api/byrdit/site-design';

export class SiteDesignError extends Error {
  /**
   * @param {string} code The server's `error` code, or a client one
   *   ('offline' when the request never reached the server).
   * @param {number} status HTTP status, 0 when there was no response.
   * @param {string} [message] The server's message, if it sent one.
   */
  constructor(code, status, message) {
    super(message || code);
    this.name = 'SiteDesignError';
    this.code = code;
    this.status = status;
  }
}

/**
 * @param {{ fetchImpl?: Function, base?: string }} [deps]
 * @returns {{ config: () => Promise<object>, me: () => Promise<object>,
 *   list: () => Promise<object>, create: (name: string, design: object) => Promise<object>,
 *   open: (id: string) => Promise<object>, save: (id: string, design: object, name?: string) => Promise<object>,
 *   remove: (id: string) => Promise<object>,
 *   buildings: (box: {west:number,south:number,east:number,north:number}) => Promise<object> }}
 */
export function createSiteDesignClient({
  fetchImpl = globalThis.fetch?.bind(globalThis),
  base = SITE_DESIGN_BASE,
} = {}) {
  async function call(method, path, body) {
    if (!fetchImpl) throw new SiteDesignError('offline', 0);
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        credentials: 'same-origin',
        headers: {
          'x-requested-with': 'gev',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new SiteDesignError('offline', 0);
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new SiteDesignError(
        json?.error ?? 'error',
        Number(res.status) || 0,
        json?.message,
      );
    }
    return json ?? {};
  }
  const id = (value) => encodeURIComponent(String(value ?? ''));
  const box = (b) => {
    const part = (key) => {
      const n = Number(b?.[key]);
      return `${key}=${Number.isFinite(n) ? n : ''}`;
    };
    return `?${['west', 'south', 'east', 'north'].map(part).join('&')}`;
  };
  return {
    /** Settings and the camera catalog. No identity needed. */
    config: () => call('GET', '/config'),
    /** Whether this browser has a library identity. */
    me: () => call('GET', '/me'),
    /** This user's designs, as meta records. */
    list: () => call('GET', '/designs'),
    /** Save a new design; the server answers 201 with its meta. */
    create: (name, design) => call('POST', '/designs', { name, design }),
    open: (designId) => call('GET', `/designs/${id(designId)}`),
    /** Overwrite a design. `name` is left alone when it is not given. */
    save: (designId, design, name) =>
      call(
        'PUT',
        `/designs/${id(designId)}`,
        name === undefined ? { design } : { name, design },
      ),
    /** Move a design to the trash (30 days). */
    remove: (designId) => call('DELETE', `/designs/${id(designId)}`),
    /** Our own OSM + Overture buildings inside a lon/lat box. */
    buildings: (b) => call('GET', `/buildings${box(b)}`),
  };
}
