// Byrd-IT: HTTP API of the fishing candidates layer, /api/byrdit/fishing-candidates/*.
//
//   GET /me    { available: boolean }   every caller, always 200
//   GET /      { enabled, points }       the three logins in identity.js only
//
// Read-only by design: there is no POST, PUT or DELETE, no CSRF dance and no
// body reading, because the app never writes this data. The points come from a
// JSON file outside the git checkout (store.js), rewritten by hand on the host;
// the app only reads it, fresh, on every request.
//
// Access: fishingCandidatesIdentity() (identity.js) — the plan library's
// proxy-header rule, then the allow-list of logins read from the private
// settings file (GEV_FISHING_USERS; unset means the owner's login only).
// Everyone else, and every unmapped/LAN peer that cannot prove a login, gets
// 403 with a flat "Not available for this login": no reason, no allow-list, no
// point count. Only /me answers at all without the allow-list, and it answers
// one boolean — the same courtesy /api/byrdit/trips/me already extends to any
// identified caller.
//
// Mounted by server/standalone/vite.config.js (both dev and preview). Nothing
// in this module writes to disk, and nothing it answers is cacheable.

import { fishingCandidatesIdentity } from './identity.js';
import { defaultDataFile, readCandidates } from './store.js';

export const API_PREFIX = '/api/byrdit/fishing-candidates';

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(text);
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
function isFishingCandidatesTarget(raw) {
  if (typeof raw !== 'string') return false;
  return /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)?\/api\/byrdit\/fishing-candidates(?=[/?#]|$)/.test(
    raw,
  );
}

const METHOD_NOT_ALLOWED = { error: 'method', message: 'Method not allowed' };

/**
 * @param {{ env?: object, readCandidatesImpl?: typeof readCandidates }} [deps]
 * @returns {(req, res, next) => void}
 */
export function createFishingCandidatesHandler({
  env = process.env,
  readCandidatesImpl = readCandidates,
} = {}) {
  function route(req, res, url) {
    const parts = url.pathname
      .slice(API_PREFIX.length)
      .split('/')
      .filter(Boolean);

    // /me: one boolean for anybody the proxy identified (and `false` for
    // anybody it did not). It must never 403 and never widen beyond yes/no.
    if (parts.length === 1 && parts[0] === 'me') {
      if (req.method !== 'GET') return send(res, 405, METHOD_NOT_ALLOWED);
      return send(res, 200, {
        available: fishingCandidatesIdentity(req, env).allowed,
      });
    }

    // The points themselves. A caller outside the allow-list learns nothing
    // more than "no": not why, not who, not how many points exist.
    if (!parts.length) {
      if (req.method !== 'GET') return send(res, 405, METHOD_NOT_ALLOWED);
      if (!fishingCandidatesIdentity(req, env).allowed) {
        return send(res, 403, {
          error: 'forbidden',
          message: 'Not available for this login',
        });
      }
      // store.js has already shaped this; the API is a thin pass-through. The
      // file is read here, per request, so an `"enabled": false` edit takes
      // effect on the next request with no restart.
      const { enabled, points } = readCandidatesImpl({
        file: defaultDataFile(env),
      });
      return send(res, 200, { enabled, points });
    }

    return send(res, 404, { error: 'not-found' });
  }

  return function fishingCandidatesHandler(req, res, next) {
    const url = parseTarget(req);
    if (url === null) {
      if (req.url !== '//' && !isFishingCandidatesTarget(req.url))
        return next();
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
    try {
      route(req, res, url);
    } catch (error) {
      // Never echo internals (paths) to the caller.
      console.error('fishing-candidates error:', error?.code ?? error?.name);
      return send(res, 500, { error: 'internal' });
    }
  };
}

export function fishingCandidatesPlugins({ env = process.env, ...deps } = {}) {
  const handler = createFishingCandidatesHandler({ env, ...deps });
  return [
    {
      name: 'byrdit-fishing-candidates',
      configureServer(server) {
        server.middlewares.use(handler);
      },
      configurePreviewServer(server) {
        server.middlewares.use(handler);
      },
    },
  ];
}
