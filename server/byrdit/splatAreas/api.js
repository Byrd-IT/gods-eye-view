// Byrd-IT: HTTP API for splat build areas, /api/byrdit/splat-areas/*.
//
//   GET    /me        { areas, user, admin } (or { areas: false })
//   GET    /          { areas: [...] }
//   POST   /          { name, note?, shape }        create
//   GET    /:id       { area }
//   PATCH  /:id       { name?, note?, shape? }      rename, note, new shape
//   DELETE /:id       move to deleted/ (kept on disk)
//
// Identity: libraryIdentity() only (X-GEV-User from a trusted proxy peer).
// Any user may read the shared list; only an area's author or the admin may
// change or remove it. Saving an area NEVER starts, queues or requests a
// build: this API only writes files. State changes need the header
// X-Requested-With: gev and, when the browser sends an Origin, the Origin host
// must be the Host header (CSRF).

import { libraryIdentity } from '../planLibrary/identity.js';
import { admitsStateChange } from '../planLibrary/api.js';
import { LibraryError } from '../planLibrary/store.js';
import { createStore, defaultRoot } from './store.js';

export const API_PREFIX = '/api/byrdit/splat-areas';
export const MAX_BODY_BYTES = 256 * 1024;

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
        reject(new LibraryError('too-large', 'The request is too large', 413));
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
        reject(new LibraryError('bad-json', 'The request body is not JSON'));
      }
    });
    req.on('error', () =>
      reject(new LibraryError('aborted', 'Request aborted')),
    );
  });
}

/**
 * Parse the request target. A malformed splat-areas target (something the URL
 * parser refuses, or a path with a broken percent escape) is answered with 400
 * straight away: the middleware must never throw out of the request handler.
 */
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

/**
 * A raw (unparsed) request target that belongs to this API. As a global
 * middleware the handler also sees unrelated targets; a malformed one of
 * those must fall through to next(), not take the 400 branch.
 */
function isAreaTarget(raw) {
  if (typeof raw !== 'string') return false;
  return /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)?\/api\/byrdit\/splat-areas(?=[/?#]|$)/.test(
    raw,
  );
}

/**
 * @param {{ store?: ReturnType<typeof createStore>, env?: object }} [deps]
 * @returns {(req, res, next) => void}
 */
export function createSplatAreasHandler({ store, env = process.env } = {}) {
  // Created on first use so that a request with no identity never touches
  // (or creates) the root directory, and tests can inject their own store.
  let areaStore = store;
  const getStore = () => {
    if (!areaStore) areaStore = createStore({ root: defaultRoot(env) });
    return areaStore;
  };

  async function route(req, res, url, who) {
    const parts = url.pathname
      .slice(API_PREFIX.length)
      .split('/')
      .filter(Boolean);
    const method = req.method;
    const write = method !== 'GET' && method !== 'HEAD';
    if (write && !admitsStateChange(req)) {
      throw new LibraryError('csrf', 'Missing or foreign request origin', 403);
    }

    if (parts[0] === 'me' && parts.length === 1 && method === 'GET') {
      return send(res, 200, {
        areas: true,
        user: who.user,
        admin: who.admin,
      });
    }
    if (!parts.length) {
      if (method === 'GET') {
        return send(res, 200, { areas: getStore().list() });
      }
      if (method === 'POST') {
        const body = await readBody(req, MAX_BODY_BYTES);
        return send(res, 201, { area: getStore().create(who.user, body) });
      }
      throw new LibraryError('method', 'Method not allowed', 405);
    }
    if (parts.length !== 1) {
      throw new LibraryError('not-found', 'No such route', 404);
    }
    const id = parts[0];
    if (method === 'GET') {
      return send(res, 200, { area: getStore().get(id) });
    }
    if (method === 'PATCH') {
      const body = await readBody(req, MAX_BODY_BYTES);
      return send(res, 200, {
        area: getStore().update(who.user, id, body, { admin: who.admin }),
      });
    }
    if (method === 'DELETE') {
      getStore().remove(who.user, id, { admin: who.admin });
      return send(res, 200, { deleted: true, id });
    }
    throw new LibraryError('method', 'Method not allowed', 405);
  }

  return function splatAreasHandler(req, res, next) {
    const url = parseTarget(req);
    if (url === null) {
      if (req.url !== '//' && !isAreaTarget(req.url)) return next();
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
    const who = libraryIdentity(req, env);
    if (!who) {
      // The map still works; the panel shows "Sign in through <the account site>".
      if (url.pathname === `${API_PREFIX}/me`) {
        return send(res, 200, { areas: false });
      }
      return send(res, 401, { error: 'no-identity' });
    }
    route(req, res, url, who).catch((error) => {
      if (error instanceof LibraryError) {
        return send(res, error.status, {
          error: error.code,
          message: error.message,
        });
      }
      // Never echo internals (paths) to the caller.
      console.error('splat areas error:', error?.code ?? error?.name);
      return send(res, 500, { error: 'internal' });
    });
  };
}

export function splatAreasPlugins({ env = process.env, ...deps } = {}) {
  const handler = createSplatAreasHandler({ env, ...deps });
  return [
    {
      name: 'byrdit-splat-areas',
      configureServer(server) {
        server.middlewares.use(handler);
      },
      configurePreviewServer(server) {
        server.middlewares.use(handler);
      },
    },
  ];
}
