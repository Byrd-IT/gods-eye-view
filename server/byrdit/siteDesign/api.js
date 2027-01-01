// Byrd-IT site design: HTTP API, /api/byrdit/site-design/*.
//
//   GET    /config                    { settings, cameras, warnings }
//   GET    /me                        { library: false } | { library: true, user }
//   GET    /designs                  { designs: [meta] }
//   POST   /designs                  { name, design }        -> 201 { meta }
//   GET    /designs/:id              { meta, design }
//   PUT    /designs/:id              { name?, design }       -> { meta }
//   DELETE /designs/:id              { meta }                 (trash, 30 days)
//   GET    /buildings?west=&south=&east=&north=
//                                    { version, truncated, buildings: [...] }
//
// Every GET but /buildings is also a HEAD: same status and headers, no body. A pull that is
// over the settings' concurrency cap answers 429 { error: 'busy' } instead of
// queueing on the edge, and a request body that stalls is dropped with 408.
//
// One store, the plan library's: a design is the store's `plan` document with
// its own root (GEV_SITE_DESIGN_DIR), so it gets the same atomic writes,
// versions and 30-day trash without a second implementation of any of it.
// Only { id, name, version, createdAt, updatedAt } is ever returned as meta:
// the design itself is the document, never a listing field.
//
// Identity is the plan library's (X-GEV-User from a trusted proxy peer) and a
// caller only ever sees their own designs; there is no admin cross-user read
// here, because a site design is a customer's site. Writes carry the same CSRF
// proof as every other Byrd-IT write route (admitsStateChange).
//
// No error carries an upstream URL or a file path, and a LibraryError written
// for plans is reworded for designs ('No such plan' -> 'No such design').

import { homedir } from 'node:os';
import path from 'node:path';
import { libraryIdentity } from '../planLibrary/identity.js';
import { admitsStateChange } from '../planLibrary/api.js';
import { LibraryError, createStore } from '../planLibrary/store.js';
import { readDesign } from '../../../src/byrdit/siteDesign/model.js';
import {
  BuildingsError,
  errorKind,
  createBuildingsClient,
  parsePullBox,
} from './buildings.js';
import { createConfigReader } from './config.js';

export const API_PREFIX = '/api/byrdit/site-design';
export const PLUGIN_NAME = 'byrdit-site-design';
/** Saved designs live outside the checkout: a deploy never touches them. */
export const DESIGN_DIR_ENV = 'GEV_SITE_DESIGN_DIR';
/**
 * One design is a few hundred corners and cameras: 1 MiB is generous. This is
 * only the fallback: the live cap is `server.maxDesignBytes`, read per request.
 */
export const MAX_DESIGN_BYTES = 1024 * 1024;
/** A request body that stalls is dropped after this, unless the settings say. */
export const DEFAULT_BODY_TIMEOUT_MS = 15_000;
/** Pulls in flight at once, unless `server.maxConcurrentPulls` says otherwise. */
export const DEFAULT_MAX_CONCURRENT_PULLS = 2;

/**
 * The design root: an absolute GEV_SITE_DESIGN_DIR, else ~/gev-data/site-designs.
 * A relative value is refused (it would depend on the process's cwd).
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
export function designRoot(env = process.env) {
  const set = String(env?.[DESIGN_DIR_ENV] ?? '').trim();
  return set && path.isAbsolute(set)
    ? set
    : path.join(homedir(), 'gev-data', 'site-designs');
}

/** Routes that answer without an identity (the map is public either way). */
const OPEN_PATHS = new Set([`${API_PREFIX}/config`]);

/** GET's answer, HEAD included: the method is read, the body is not. */
const readable = (method) => method === 'GET' || method === 'HEAD';

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-length', String(Buffer.byteLength(text)));
  // A HEAD is answered exactly like the GET, headers and all, with no body.
  if (res.req?.method === 'HEAD') return res.end();
  res.end(text);
}

/**
 * Reword a plan-library message for designs. Only the noun changes: the rest
 * of the sentence is the store's contract with its caller.
 * @param {string} message
 */
export function designWording(message) {
  return String(message ?? '').replace(
    /\b(plans|plan|Plans|Plan)\b/g,
    (word) =>
      ({ plans: 'designs', plan: 'design', Plans: 'Designs', Plan: 'Design' })[
        word
      ],
  );
}

/** The only fields a design meta ever exposes. */
export function designMeta(meta) {
  return {
    id: meta?.id,
    name: meta?.name ?? '',
    version: meta?.version,
    createdAt: meta?.createdAt,
    updatedAt: meta?.updatedAt,
  };
}

/**
 * One JSON request body, capped at `limit` bytes and abandoned after
 * `timeoutMs`: a body that stalls must not hold the route (or its socket)
 * forever. 413 for oversize, 408 for a body that never finishes.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 * @param {number} [timeoutMs]
 */
function readBody(req, limit, timeoutMs = DEFAULT_BODY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const wait =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_BODY_TIMEOUT_MS;
    const timer = setTimeout(() => {
      // Stop reading (and stop buffering): the client is broken, so the answer
      // goes back without the rest of the body.
      chunks.length = 0;
      req.pause?.();
      settle(
        reject,
        new LibraryError('timeout', 'The request body took too long', 408),
      );
    }, wait);
    req.on('data', (chunk) => {
      if (settled) return;
      if (over) {
        // Drain (keep nothing) so the 413 can reach the client, but only up to
        // one more limit's worth: an endless body is cut off.
        size += chunk.length;
        if (size > limit * 2) req.destroy();
        return;
      }
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        settle(
          reject,
          new LibraryError('too-large', 'The request is too large', 413),
        );
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (!size) return settle(resolve, {});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('not an object');
        }
        settle(resolve, value);
      } catch {
        settle(
          reject,
          new LibraryError('bad-json', 'The request body is not JSON'),
        );
      }
    });
    req.on('error', () =>
      settle(reject, new LibraryError('aborted', 'Request aborted')),
    );
  });
}

/**
 * Parse the request target. A malformed target that is unmistakably ours is
 * answered with 400 straight away: the middleware is global, so it must never
 * throw out of the request handler.
 * @param {import('node:http').IncomingMessage} req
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

/** A raw request target of ours, for a URL the parser refuses. */
function isSiteDesignTarget(raw) {
  if (typeof raw !== 'string') return false;
  return /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)?\/api\/byrdit\/site-design(?=[/?#]|$)/.test(
    raw,
  );
}

/**
 * Validate one design document against the live settings.
 * @param {unknown} raw
 * @param {object} settings
 */
function readDesignOrThrow(raw, settings) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LibraryError('bad-design', 'The design must be an object');
  }
  try {
    return readDesign(raw, settings);
  } catch (error) {
    const code = error?.code === 'newer-schema' ? 'newer-schema' : 'bad-design';
    throw new LibraryError(
      code,
      code === 'newer-schema'
        ? 'This design was saved by a newer version'
        : 'The design is not valid',
    );
  }
}

/**
 * @param {{ store?: ReturnType<typeof createStore>, config?: ReturnType<typeof createConfigReaderLike>,
 *   buildings?: ReturnType<typeof createBuildingsClient>, env?: object,
 *   log?: (...args: unknown[]) => void }} [deps]
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next: () => void) => void}
 */
export function createSiteDesignHandler({
  store = null,
  config = null,
  buildings = null,
  env = process.env,
  log = (...args) => console.warn(...args),
} = {}) {
  const designs = store ?? createStore({ root: designRoot(env) });
  const reader = config ?? createConfigReader({ env, log });
  const puller = buildings ?? createBuildingsClient({});
  const pull = (request) => puller.pull(request);
  // Pulls in flight through THIS handler. The cap is a setting, so an owner can
  // raise it without a restart; the default keeps one click from queuing a
  // county's worth of tile fetches on a shared box.
  let pullsInFlight = 0;

  async function route(req, res, url, who) {
    const parts = url.pathname
      .slice(API_PREFIX.length)
      .split('/')
      .filter(Boolean);
    const method = req.method;
    const write = !readable(method);
    if (write && !admitsStateChange(req)) {
      throw new LibraryError('csrf', 'Missing or foreign request origin', 403);
    }

    if (parts[0] === 'config' && parts.length === 1) {
      if (!readable(method))
        throw new LibraryError('method', 'Method not allowed', 405);
      // Read per request: an owner's override takes effect on the next load.
      const { settings, cameras, warnings } = await reader.read();
      return send(res, 200, { settings, cameras, warnings });
    }

    if (parts[0] === 'buildings' && parts.length === 1) {
      // Method first: a HEAD or a POST sent while pulls are busy is still a
      // 405, not a 429 about a pull it would never have made.
      if (method !== 'GET')
        throw new LibraryError('method', 'Method not allowed', 405);
      const { settings } = await reader.read();
      // The area cap is the owner's setting, in feet, converted to degrees.
      const box = parsePullBox(url.searchParams, {
        maxSpanFt: settings?.pull?.maxSpanFt,
      });
      const cap =
        Number.isFinite(settings?.server?.maxConcurrentPulls) &&
        settings.server.maxConcurrentPulls > 0
          ? Math.floor(settings.server.maxConcurrentPulls)
          : DEFAULT_MAX_CONCURRENT_PULLS;
      if (pullsInFlight >= cap)
        throw new LibraryError(
          'busy',
          'The buildings layer is busy: try again',
          429,
        );
      pullsInFlight += 1;
      try {
        // One pull limit: the smaller of the owner's pull cap and the server's
        // own, so neither setting is dead config.
        return send(
          res,
          200,
          await pull({
            ...box,
            maxBuildings: Math.min(
              ...[
                settings?.pull?.maxBuildings,
                settings?.server?.maxPullBuildings,
              ]
                .map((n) =>
                  Number.isFinite(n) && n > 0 ? Math.floor(n) : null,
                )
                .filter((n) => n !== null),
            ),
          }),
        );
      } finally {
        pullsInFlight -= 1;
      }
    }

    if (parts[0] === 'me' && parts.length === 1) {
      if (!readable(method))
        throw new LibraryError('method', 'Method not allowed', 405);
      if (!who) throw new LibraryError('no-identity', 'No identity', 401);
      return send(res, 200, { library: true, user: who.user });
    }

    if (parts[0] !== 'designs') {
      throw new LibraryError('not-found', 'No such route', 404);
    }
    if (!who) throw new LibraryError('no-identity', 'No identity', 401);

    if (parts.length === 1) {
      if (readable(method)) {
        return send(res, 200, {
          designs: designs.list(who.user).map(designMeta),
        });
      }
      if (method === 'POST') {
        const { settings } = await reader.read();
        const body = await readBody(
          req,
          settings?.server?.maxDesignBytes ?? MAX_DESIGN_BYTES,
          settings?.server?.bodyTimeoutMs,
        );
        const design = readDesignOrThrow(body.design, settings);
        return send(res, 201, {
          meta: designMeta(
            designs.create(who.user, { name: body.name }, design),
          ),
        });
      }
      throw new LibraryError('method', 'Method not allowed', 405);
    }

    const id = parts[1];
    if (parts.length !== 2) {
      throw new LibraryError('not-found', 'No such route', 404);
    }
    if (readable(method)) {
      const { meta, plan } = designs.get(who.user, id);
      // A trashed design is gone from every read until it is restored; the
      // store keeps it (and its versions) for 30 days.
      if (meta.deletedAt)
        throw new LibraryError('not-found', 'No such design', 404);
      return send(res, 200, { meta: designMeta(meta), design: plan });
    }
    if (method === 'PUT') {
      const { settings } = await reader.read();
      const body = await readBody(
        req,
        settings?.server?.maxDesignBytes ?? MAX_DESIGN_BYTES,
        settings?.server?.bodyTimeoutMs,
      );
      const design = readDesignOrThrow(body.design, settings);
      const details = body.name === undefined ? {} : { name: body.name };
      return send(res, 200, {
        meta: designMeta(designs.save(who.user, id, design, details)),
      });
    }
    if (method === 'DELETE') {
      const { meta } = designs.get(who.user, id);
      if (meta.deletedAt)
        throw new LibraryError('not-found', 'No such design', 404);
      return send(res, 200, { meta: designMeta(designs.trash(who.user, id)) });
    }
    throw new LibraryError('method', 'Method not allowed', 405);
  }

  return function siteDesignHandler(req, res, next) {
    const url = parseTarget(req);
    if (url === null) {
      if (req.url !== '//' && !isSiteDesignTarget(req.url)) return next();
      return send(res, 400, {
        error: 'bad-target',
        message: 'The request target is malformed',
      });
    }
    if (
      url.pathname !== API_PREFIX &&
      !url.pathname.startsWith(`${API_PREFIX}/`)
    ) {
      // A target that is unmistakably ours but normalises elsewhere (dot
      // segments, for one) is still answered by us: never a filesystem path.
      if (isSiteDesignTarget(req.url))
        return send(res, 404, {
          error: 'not-found',
          message: 'No such route',
        });
      return next();
    }
    const who = libraryIdentity(req, env);
    if (!who) {
      if (url.pathname === `${API_PREFIX}/me`)
        return send(res, 200, { library: false });
      if (!OPEN_PATHS.has(url.pathname))
        return send(res, 401, { error: 'no-identity' });
    }
    route(req, res, url, who).catch((error) => {
      if (error instanceof LibraryError) {
        return send(res, error.status, {
          error: error.code,
          message: designWording(error.message),
        });
      }
      if (error instanceof BuildingsError) {
        return send(res, error.status, {
          error: error.code,
          message: error.message,
        });
      }
      if (error?.code === 'config-unavailable') {
        // The message names the problem, never a file or a path.
        return send(res, 500, {
          error: 'config-unavailable',
          message: error.message,
        });
      }
      // Never echo internals (paths, upstream URLs) to the caller.
      log('[site-design] unexpected error:', errorKind(error));
      return send(res, 500, { error: 'internal' });
    });
  };
}
