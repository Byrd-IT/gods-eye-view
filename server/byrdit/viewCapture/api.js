// Byrd-IT: HTTP API for view captures, /api/byrdit/captures/*.
//
//   GET  /me   { capture: false, reason }             no identity / not owner
//              { capture: true, relay: {alive, age_s} }  owner
//   POST /     { image, image_clean?, note?, context? }  201 { id, state: "queued" }
//   GET  /:id  { id, state, reason?, message_id?, age_s }
//
// A capture is "what the owner is looking at" (a JPEG plus what the page says
// about itself) handed to the Hermes relay on S3, which sends it to Telegram.
// This API only writes files under GEV_CAPTURE_DIR: it never contacts Hermes,
// Telegram or anything else, and nothing is ever sent without the owner's
// click (the browser POSTs on the click; there is no queue of its own here).
//
// Identity: libraryIdentity() only (X-GEV-User from a trusted proxy peer).
// OWNER ONLY: who.admin. A state change needs the header
// X-Requested-With: gev and, when the browser sends an Origin, the Origin host
// must be the Host header (CSRF).
//
// Check order on POST: CSRF -> body/JSON -> note -> context -> image -> relay
// heartbeat -> rate limit -> write. So a refused capture never spends the
// owner's rate-limit budget, and a request with a dead relay never touches the
// disk.

import { libraryIdentity } from '../planLibrary/identity.js';
import { admitsStateChange } from '../planLibrary/api.js';
import { LibraryError } from '../planLibrary/store.js';
import { accountSite } from '../../../src/byrdit/siteAlias.js';
import {
  MAX_CONTEXT_BYTES,
  MAX_IMAGE_BYTES,
  createStore,
  defaultRoot,
  sanitizeCaptureContext,
  sanitizeCaptureNote,
} from './store.js';

export const API_PREFIX = '/api/byrdit/captures';
/**
 * Two 6 MiB JPEGs (the selected area and its clean copy, t_640afb38) are
 * ~16 MiB of base64, plus the rest of the body.
 */
export const MAX_BODY_BYTES = 17 * 1024 * 1024;

const JPEG_DATA_URL = 'data:image/jpeg;base64,';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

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
 * The JPEG from `data:image/jpeg;base64,...`: a real one, decoded and checked
 * (magic bytes, non-empty, <= 6 MiB). The message never echoes any input.
 * @param {unknown} raw
 * @returns {Buffer}
 */
function decodeCaptureImage(raw) {
  const bad = () =>
    new LibraryError(
      'bad-image',
      'The image must be a JPEG data URL of at most 6 MiB',
      400,
    );
  if (typeof raw !== 'string' || !raw.startsWith(JPEG_DATA_URL)) throw bad();
  const encoded = raw.slice(JPEG_DATA_URL.length);
  // 4/3 plus the padding, rounded up: refuse before decoding an oversized one.
  if (!encoded || encoded.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8) {
    throw bad();
  }
  if (!BASE64.test(encoded)) throw bad();
  const image = Buffer.from(encoded, 'base64');
  if (!image.length || image.length > MAX_IMAGE_BYTES) throw bad();
  if (image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) throw bad();
  return image;
}

/**
 * The context sanitiser of CONTRACT §4, refusing only what the contract
 * refuses: not an object, or more than 32 KiB of JSON.
 * @param {unknown} raw
 */
function cleanContext(raw) {
  if (raw === undefined || raw === null) return sanitizeCaptureContext({});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LibraryError(
      'bad-context',
      'The capture context must be an object',
      400,
    );
  }
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(raw));
  } catch {
    size = MAX_CONTEXT_BYTES + 1;
  }
  if (size > MAX_CONTEXT_BYTES) {
    throw new LibraryError(
      'bad-context',
      'The capture context is too large',
      400,
    );
  }
  return sanitizeCaptureContext(raw);
}

/**
 * Parse the request target. A malformed captures target (something the URL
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
 * middleware the handler also sees unrelated targets; a malformed one of those
 * must fall through to next(), not take the 400 branch.
 */
function isCaptureTarget(raw) {
  if (typeof raw !== 'string') return false;
  return /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)?\/api\/byrdit\/captures(?=[/?#]|$)/.test(
    raw,
  );
}

function relayDownMessage(relay) {
  const age = relay.age_s;
  const waited =
    age === null
      ? 'has not checked in at all'
      : `has not checked in for ${age} s`;
  return `The Hermes relay on S3 ${waited}: nothing was sent`;
}

/**
 * @param {{
 *   store?: ReturnType<typeof createStore>, env?: object,
 * }} [deps]
 * @returns {(req, res, next) => void}
 */
export function createViewCaptureHandler({ store, env = process.env } = {}) {
  // Created on first use so that a request with no identity never touches
  // (or creates) the root directory, and tests can inject their own store.
  let captureStore = store;
  const getStore = () => {
    if (!captureStore) {
      captureStore = createStore({ root: defaultRoot(env) });
    }
    return captureStore;
  };

  async function route(req, res, url, who) {
    const parts = url.pathname
      .slice(API_PREFIX.length)
      .split('/')
      .filter(Boolean);
    const method = req.method;

    if (!parts.length) {
      if (method !== 'POST') {
        throw new LibraryError('method', 'Method not allowed', 405);
      }
      if (!admitsStateChange(req)) {
        throw new LibraryError(
          'csrf',
          'Missing or foreign request origin',
          403,
        );
      }
      const body = await readBody(req, MAX_BODY_BYTES);
      const note = sanitizeCaptureNote(body.note);
      const context = cleanContext(body.context);
      const image = decodeCaptureImage(body.image);
      // The clean copy is optional (older pages never send it); when sent it
      // must be as good a JPEG as the image itself.
      const cleanImage =
        body.image_clean === undefined || body.image_clean === null
          ? null
          : decodeCaptureImage(body.image_clean);
      const captureStore = getStore();
      const relay = captureStore.relayStatus();
      if (!relay.alive) {
        throw new LibraryError('relay-down', relayDownMessage(relay), 503);
      }
      captureStore.admitPost(who.user);
      const created = captureStore.create({
        user: who.user,
        note,
        context,
        image,
        cleanImage,
      });
      return send(res, 201, { id: created.id, state: 'queued' });
    }

    if (parts.length !== 1) {
      throw new LibraryError('not-found', 'No such route', 404);
    }
    if (method !== 'GET') {
      throw new LibraryError('method', 'Method not allowed', 405);
    }
    // GET needs no CSRF header: it changes nothing the caller can see except
    // the expiry of a capture the relay never picked up.
    return send(res, 200, getStore().status(parts[0]));
  }

  return function viewCaptureHandler(req, res, next) {
    const url = parseTarget(req);
    if (url === null) {
      if (req.url !== '//' && !isCaptureTarget(req.url)) return next();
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
    const parts = url.pathname
      .slice(API_PREFIX.length)
      .split('/')
      .filter(Boolean);
    if (
      url.pathname === `${API_PREFIX}/me` &&
      parts.length === 1 &&
      (req.method === 'GET' || req.method === 'HEAD')
    ) {
      if (!who) return send(res, 200, { capture: false, reason: 'sign-in' });
      if (!who.admin) {
        return send(res, 200, { capture: false, reason: 'owner-only' });
      }
      return send(res, 200, {
        capture: true,
        relay: getStore().relayStatus(),
      });
    }
    if (!who) {
      return send(res, 401, {
        error: 'no-identity',
        message: `Sign in through ${accountSite(env)} to use captures`,
      });
    }
    if (!who.admin) {
      return send(res, 403, {
        error: 'owner-only',
        message: 'Only the owner may capture or read captures',
      });
    }
    route(req, res, url, who).catch((error) => {
      if (error instanceof LibraryError) {
        return send(res, error.status, {
          error: error.code,
          message: error.message,
        });
      }
      // Never echo internals (paths, bodies, notes) to the caller or the log.
      console.error('view capture error:', error?.code ?? error?.name);
      return send(res, 500, {
        error: 'internal',
        message: 'The capture service failed',
      });
    });
  };
}

export function viewCapturePlugins({ env = process.env, ...deps } = {}) {
  const handler = createViewCaptureHandler({ env, ...deps });
  return [
    {
      name: 'byrdit-view-capture',
      configureServer(server) {
        server.middlewares.use(handler);
      },
      configurePreviewServer(server) {
        server.middlewares.use(handler);
      },
    },
  ];
}
