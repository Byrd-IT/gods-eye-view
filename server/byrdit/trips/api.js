// Byrd-IT: HTTP API of the saved trips store, /api/byrdit/trips/*.
//
//   GET    /me                        { trips: true, user, admin }
//   GET    /users                     { users: [login names] }  share picker
//   GET    /                          { trips: [...] }  own + shared with me
//   GET    /?scope=all                { trips: [...] }  admin: every owner's
//   POST   /                          { name, format, content, meta?, onAtLoad?,
//                                       sharedWith? }
//   GET    /:id                       { trip, content }  owner, shared or admin
//   PUT    /:id                       { name?, content?+format?, sharedWith?,
//                                       meta?, onAtLoad? }   owner only
//   POST   /:id/copy                  { trip }  my own linked copy
//   DELETE /:id                       move to trash/ (kept on disk), owner only
//
// Visibility: a caller lists and opens the trips they own and the ones shared
// with them (marked `shared: true`); anything else is 404, the same answer a
// trip that does not exist gives. The admin may read across owners (?scope=all
// and any trip) and never write. A trusted QA viewer (GEV_QA_VIEWERS_FILE,
// server/byrdit/planLibrary/qaViewers.js) may likewise READ every owner's
// trips — existing and future — and write nothing. Only the owner renames,
// replaces, deletes or changes `sharedWith`; a recipient may copy. 'local'
// (no proxy login) sees only 'local' trips and cannot share.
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
import { isQaViewer } from '../planLibrary/qaViewers.js';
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
  // libraryIdentity() is the plan library's rule, used as it is: the header
  // counts only from a trusted proxy peer, and a malformed name is no
  // identity at all (never repaired).
  const who = libraryIdentity(req, env);
  return who
    ? { user: who.user, admin: who.admin }
    : { user: LOCAL_OWNER, admin: false };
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
      throw new TripError('csrf', 'Missing or foreign request origin', 403);
    }
    // Read across owners: the admin, and a trusted QA viewer. The viewers
    // file is read here, per request, so a revoked name loses access at once.
    const qa = who.user !== LOCAL_OWNER && isQaViewer(who.user, env);
    const readAs = { admin: who.admin === true, qa };

    if (parts[0] === 'me' && parts.length === 1 && method === 'GET') {
      return send(res, 200, {
        trips: true,
        user: who.user,
        admin: who.admin === true,
        ...(qa ? { qa: true } : {}),
      });
    }
    if (parts[0] === 'users' && parts.length === 1 && method === 'GET') {
      // Names only, from <root>/users.json; 'local' cannot share, so it is
      // offered no names.
      return send(res, 200, {
        users: who.user === LOCAL_OWNER ? [] : getStore().users(),
      });
    }
    if (!parts.length) {
      if (method === 'GET') {
        const scope = url.searchParams.get('scope') === 'all' ? 'all' : null;
        if (scope === 'all' && !who.admin && !qa) {
          throw new TripError('forbidden', 'Admin only', 403);
        }
        return send(res, 200, {
          trips: getStore().list(who.user, {
            ...readAs,
            ...(scope ? { scope } : {}),
          }),
        });
      }
      if (method === 'POST') {
        const body = await readBody(req, MAX_BODY_BYTES);
        return send(res, 201, { trip: getStore().create(who.user, body) });
      }
      throw new TripError('method', 'Method not allowed', 405);
    }
    const id = parts[0];
    if (parts.length > 2) {
      throw new TripError('not-found', 'No such route', 404);
    }
    if (parts.length === 2) {
      if (parts[1] !== 'copy' || method !== 'POST') {
        throw new TripError('not-found', 'No such route', 404);
      }
      // A copy keeps the original's name and records where it came from.
      await readBody(req, 65_536);
      return send(res, 201, { trip: getStore().copy(who.user, id, readAs) });
    }
    if (method === 'GET') {
      const { record, content } = getStore().get(who.user, id, readAs);
      return send(res, 200, { trip: record, content });
    }
    if (method === 'PUT') {
      const body = await readBody(req, MAX_BODY_BYTES);
      return send(res, 200, {
        trip: getStore().update(who.user, id, body, readAs),
      });
    }
    if (method === 'DELETE') {
      getStore().remove(who.user, id, readAs);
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
