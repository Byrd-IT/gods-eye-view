// Byrd-IT: HTTP API of the per-user plan library, /api/byrdit/plans/*.
//
//   GET    /me                          { library, user, admin }
//   GET    /                            ?scope=mine|all  ?trash=1  list
//   POST   /                            { details..., plan }       create
//   GET    /:id                         ?owner=&version=           open
//   PUT    /:id                         { details..., plan }       new version
//   PATCH  /:id                         { details... }             rename etc.
//   POST   /:id/duplicate               { name? }
//   DELETE /:id                         move to trash (30 days)
//   POST   /:id/restore                 out of the trash
//   GET    /:id/versions                ?owner=
//   POST   /:id/versions/:n/restore     restore = a new save
//
// Identity: libraryIdentity() only (X-GEV-User from a trusted proxy peer).
// Every call is scoped to that user. The admin may add ?owner=<user> to the
// GET routes to READ another user's plans — as may a trusted QA viewer named
// in GEV_QA_VIEWERS_FILE (qaViewers.js, read per request) — and the QA
// viewer's default list covers every owner. Every write ignores ?owner= and is
// refused when it names someone else. No identity: 401 and nothing is read.
// State changes need the header X-Requested-With: gev and, when the browser
// sends an Origin, the Origin host must be the Host header (CSRF).

import { libraryIdentity, cleanUserName } from './identity.js';
import { isQaViewer } from './qaViewers.js';
import { LibraryError, MAX_PLAN_BYTES, createStore } from './store.js';

export const API_PREFIX = '/api/byrdit/plans';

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

export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/**
 * Whether a state-changing request carries the library's CSRF proof: the
 * `X-Requested-With: gev` header, and, when the browser sends an Origin, an
 * Origin host equal to the Host header. This is the one rule every Byrd-IT
 * write route uses (the plan library and the photo-coverage proxy).
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function admitsStateChange(req) {
  return req.headers['x-requested-with'] === 'gev' && sameOrigin(req);
}

/**
 * Parse the request target. A malformed plan-library target (something the
 * URL parser refuses, or a path with a broken percent escape) is answered
 * with 400 straight away: the middleware must never throw out of the
 * request handler.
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
 * A raw (unparsed) request target that belongs to this API. The handler is
 * installed as a global middleware, so it also sees targets that have
 * nothing to do with the plan library: a malformed one of those must fall
 * through to next(), not take the 400 branch. Without a parseable URL we
 * can only decide from the raw text, so match `/api/byrdit/plans` at the
 * start of the path (origin-form) or after the authority (absolute-form),
 * followed by the end of the path, a slash, a question mark or a hash.
 */
function isPlanTarget(raw) {
  if (typeof raw !== 'string') return false;
  return /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)?\/api\/byrdit\/plans(?=[/?#]|$)/.test(
    raw,
  );
}

/**
 * @param {{ store?: ReturnType<typeof createStore>, env?: object }} [deps]
 * @returns {(req, res, next) => void}
 */
export function createPlanLibraryHandler({
  store = createStore(),
  env = process.env,
} = {}) {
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
    // Trusted QA viewers read across owners; the file is read per request,
    // so a revoked name loses access on the next call.
    const qa = isQaViewer(who.user, env);
    // Whose plans: always the caller's own, unless the admin READS another's.
    const asked = url.searchParams.get('owner');
    let owner = who.user;
    const other = asked ? cleanUserName(asked) : null;
    if (asked && !other) throw new LibraryError('bad-user', 'Bad user name');
    if (other && other !== who.user) {
      if (!who.admin && !qa)
        throw new LibraryError('forbidden', 'Not your plans', 403);
      if (write)
        throw new LibraryError(
          'read-only',
          "Other users' plans are read-only",
          403,
        );
      owner = other;
    }
    const own = owner === who.user;

    if (parts[0] === 'me' && method === 'GET' && parts.length === 1) {
      return send(res, 200, {
        library: true,
        user: who.user,
        admin: who.admin,
        ...(qa ? { qa: true } : {}),
        users: who.admin ? store.users() : undefined,
      });
    }
    if (!parts.length) {
      if (method === 'GET') {
        const trash = url.searchParams.get('trash') === '1';
        if (url.searchParams.get('scope') === 'all' || qa) {
          if (!who.admin && !qa)
            throw new LibraryError('forbidden', 'Admin only', 403);
          const plans = store
            .users()
            .flatMap((u) => store.list(u, { trash, purgeOld: false }))
            .sort((a, b) => b.updatedAt - a.updatedAt);
          return send(res, 200, { plans });
        }
        return send(res, 200, {
          plans: store.list(owner, { trash, purgeOld: own }),
        });
      }
      if (method === 'POST') {
        const body = await readBody(req, MAX_PLAN_BYTES + 65_536);
        return send(res, 201, {
          plan: store.create(who.user, body, body.plan),
        });
      }
      throw new LibraryError('method', 'Method not allowed', 405);
    }
    const id = parts[0];
    if (parts.length === 1) {
      if (method === 'GET') {
        const v = url.searchParams.get('version');
        return send(res, 200, store.get(owner, id, v ? Number(v) : null));
      }
      if (method === 'PUT') {
        const body = await readBody(req, MAX_PLAN_BYTES + 65_536);
        return send(res, 200, {
          plan: store.save(who.user, id, body.plan, body),
        });
      }
      if (method === 'PATCH') {
        const body = await readBody(req, 65_536);
        return send(res, 200, { plan: store.update(who.user, id, body) });
      }
      if (method === 'DELETE') {
        return send(res, 200, { plan: store.trash(who.user, id) });
      }
      throw new LibraryError('method', 'Method not allowed', 405);
    }
    if (parts[1] === 'duplicate' && method === 'POST' && parts.length === 2) {
      const body = await readBody(req, 65_536);
      return send(res, 201, { plan: store.duplicate(who.user, id, body.name) });
    }
    if (parts[1] === 'restore' && method === 'POST' && parts.length === 2) {
      return send(res, 200, { plan: store.restore(who.user, id) });
    }
    if (parts[1] === 'versions') {
      if (parts.length === 2 && method === 'GET') {
        return send(res, 200, { versions: store.versions(owner, id) });
      }
      if (parts.length === 4 && parts[3] === 'restore' && method === 'POST') {
        const n = Number(parts[2]);
        if (!Number.isInteger(n) || n < 1) {
          throw new LibraryError('not-found', 'No such version', 404);
        }
        return send(res, 200, { plan: store.restoreVersion(who.user, id, n) });
      }
    }
    throw new LibraryError('not-found', 'No such route', 404);
  }

  return function planLibraryHandler(req, res, next) {
    // Only a malformed target that is unmistakably ours becomes a 400;
    // other middleware still sees its requests.
    // The bare authority marker cannot be parsed by downstream URL handlers.
    // Reject this explicitly requested crash case; other unrelated paths pass on.
    const url = parseTarget(req);
    if (url === null) {
      if (req.url !== '//' && !isPlanTarget(req.url)) return next();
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
        return send(res, 200, { library: false });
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
      console.error('plan library error:', error?.code ?? error?.name);
      return send(res, 500, { error: 'internal' });
    });
  };
}

export function planLibraryPlugins({ env = process.env, ...deps } = {}) {
  const handler = createPlanLibraryHandler({ env, ...deps });
  return [
    {
      name: 'byrdit-plan-library',
      configureServer(server) {
        server.middlewares.use(handler);
      },
      configurePreviewServer(server) {
        server.middlewares.use(handler);
      },
    },
  ];
}
