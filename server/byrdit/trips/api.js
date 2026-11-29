// Byrd-IT: HTTP API of the saved trips store, /api/byrdit/trips/*.
//
//   GET    /me                        { trips: true, user }
//   GET    /                          { trips: [...] }  every user's trips
//   POST   /                          { name, format, content, meta?, onAtLoad? }
//   GET    /:id                       { trip, content }
//   PUT    /:id                       { name?, content?+format?, meta?, onAtLoad? }
//   DELETE /:id                       move to trash/ (kept on disk)
//
// v1 visibility: any caller may list and open any trip. Only the owner may
// rename, replace or delete one.
//
// Identity: libraryIdentity() — the X-GEV-User header Nginx Proxy Manager sets
// from the login, honoured only when the TCP peer is a trusted proxy. Without
// that identity (GEV opened by direct LAN address) the caller is 'local' and
// owns exactly the trips it saved here. Writing state needs the header
// X-Requested-With: gev and, when the browser sends an Origin, an Origin host
// equal to the Host header (the plan library's rule).
//
// The id in the path is the ONLY path the client ever influences; it is
// matched against a fixed pattern and never joined into a path unvalidated.

import { libraryIdentity } from '../planLibrary/identity.js';
import { admitsStateChange } from '../planLibrary/api.js';
import {
  createStore,
  defaultRoot,
  LOCAL_OWNER,
  MAX_META_BYTES,
  MAX_TRIP_BYTES,
  TripError,
} from './store.js';

export const API_PREFIX = '/api/byrdit/trips';
/** A JSON body carrying one trip: base64 for KMZ, plus the meta and slack. */
export const MAX_BODY_BYTES =
  Math.ceil((MAX_TRIP_BYTES * 4) / 3) + MAX_META_BYTES + 65_536;

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) {
        // Drain (keep nothing) so the 413 can reach the client, but only up
        // to one more limit's worth: an endless body is cut off.
        size += chunk.length;
        if (size > limit * 2) req.destroy();
        return;
      }
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(new TripError('too-large', 'The request is too large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('not an object');
        }
        resolve(value);
      } catch {
        reject(new TripError('bad-json', 'The request body is not JSON'));
      }
    });
    req.on('error', () => reject(new TripError('aborted', 'Request aborted')));
  });
}

function parseTarget(req) {
  if (req.url === undefined) return null;
  try {
    const url = new URL(req.url, 'http://local');
    decodeURIComponent(url.pathname);
    return url;
  } catch {
    return null;
  }
}

/** A raw (unparsed) target that belongs to this API. */
function isTripTarget(raw) {
  if (typeof raw !== 'string') return false;
  return /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)?\/api\/byrdit\/trips(?=[/?#]|$)/.test(
    raw,
  );
}

/**
 * Who is calling: the proxy login when a trusted proxy set it, else 'local'.
 * An untrusted peer never gets to name itself.
 * @param {import('node:http').IncomingMessage} req
 * @param {object} env
 */
export function callerOf(req, env = process.env) {
  const who = libraryIdentity(req, env);
  return who ? { user: who.user, admin: who.admin } : { user: LOCAL_OWNER };
}

/**
 * @param {{ store?: ReturnType<typeof createStore>, env?: object }} [deps]
 * @returns {(req, res, next) => void}
 */
export function createTripsHandler({ store, env = process.env } = {}) {
  // Built on first use, so a route this process never serves (or a test with
  // its own store) never creates the data root.
  let trips = store;
  const getStore = () => {
    if (!trips) trips = createStore({ root: defaultRoot(env) });
    return trips;
  };

  async function route(req, res, url, who) {
    const parts = url.pathname
      .slice(API_PREFIX.length)
      .split('/')
      .filter(Boolean);
    const method = req.method;
    const write = method !== 'GET' && method !== 'HEAD';
    if (write && !admitsStateChange(req)) {
      throw new TripError(
        'csrf',
        'Missing or foreign request origin',
        403,
      );
    }

    if (parts[0] === 'me' && parts.length === 1 && method === 'GET') {
      return send(res, 200, { trips: true, user: who.user });
    }
    if (!parts.length) {
      if (method === 'GET') return send(res, 200, { trips: getStore().list() });
      if (method === 'POST') {
        const body = await readBody(req, MAX_BODY_BYTES);
        return send(res, 201, { trip: getStore().create(who.user, body) });
      }
      throw new TripError('method', 'Method not allowed', 405);
    }
    if (parts.length !== 1) {
      throw new TripError('not-found', 'No such route', 404);
    }
    const id = parts[0];
    if (method === 'GET') {
      const { record, content } = getStore().get(id);
      return send(res, 200, { trip: record, content });
    }
    if (method === 'PUT') {
      const body = await readBody(req, MAX_BODY_BYTES);
      return send(res, 200, { trip: getStore().update(who.user, id, body) });
    }
    if (method === 'DELETE') {
      getStore().remove(who.user, id);
      return send(res, 200, { deleted: true, id });
    }
    throw new TripError('method', 'Method not allowed', 405);
  }

  return function tripsHandler(req, res, next) {
    const url = parseTarget(req);
    if (url === null) {
      if (req.url !== '//' && !isTripTarget(req.url)) return next();
      return send(res, 400, {
        error: 'bad-target',
        message: 'The request target is malformed',
      });
    }
    if (
      url.pathname !== API_PREFIX &&
      !url.pathname.startsWith(`${API_PREFIX}/`)
    ) {
      return next();
    }
    const who = callerOf(req, env);
    route(req, res, url, who).catch((error) => {
      if (error instanceof TripError) {
        return send(res, error.status, {
          error: error.code,
          message: error.message,
        });
      }
      // Never echo internals (paths) to the caller.
      console.error('trips error:', error?.code ?? error?.name);
      return send(res, 500, { error: 'internal' });
    });
  };
}

export function tripsPlugins({ env = process.env, ...deps } = {}) {
  const handler = createTripsHandler({ env, ...deps });
  return [
    {
      name: 'byrdit-trips',
      configureServer(server) {
        server.middlewares.use(handler);
      },
      configurePreviewServer(server) {
        server.middlewares.use(handler);
      },
    },
  ];
}
