// Byrd-IT: HTTP API of the AIS loiter-point candidate layer,
// /api/byrdit/loiter-candidates (card t_7224d971).
//
//   GET /api/byrdit/loiter-candidates   { points, caveats, sources }
//
// Visibility rule: ONLY the logins access.js allows ever get an answer — by
// default the owner's own (byrdit), plus anything the private settings file
// adds through GEV_LOITER_USERS. Every other
// caller — no identity, a different login, or a request from an untrusted
// peer — falls through to `next()` UNCHANGED, so the response is byte-for-
// byte what hitting a route that was never registered looks like. This is
// stricter than the trips/boats pattern (which answers a same-shaped 404):
// here even "a route exists that you can't use" must not be visible, since
// the whole point of the card is that the layer is private to two accounts,
// not merely access-controlled.
//
// No writes, so no CSRF/X-Requested-With check is needed (GET only).

import { libraryIdentity } from '../planLibrary/identity.js';
import { isAllowedCaller } from './access.js';
import { loadCandidates } from './store.js';
import { STANDARD_CAVEATS } from './normalize.js';

export const API_PREFIX = '/api/byrdit/loiter-candidates';

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(text);
}

/** A raw (unparsed) request target that belongs to this API. GET-only: a
 * HEAD on this path falls through to `next()` like any other method this
 * handler doesn't serve, rather than getting a JSON body sized as if it
 * were a GET (HEAD must not have a body at all).
 */
function isOwnTarget(req) {
  if (req.method !== 'GET') return false;
  if (typeof req.url !== 'string') return false;
  return new RegExp(
    `^(?:[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*)?${API_PREFIX.replace(/[/]/g, '\\/')}(?=[/?#]|$)`,
  ).test(req.url);
}

/**
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   load?: () => { points: object[], sources: object[] },
 * }} [deps]
 * @returns {(req, res, next) => void}
 */
export function createLoiterCandidatesHandler({
  env = process.env,
  load = loadCandidates,
} = {}) {
  return function loiterCandidatesHandler(req, res, next) {
    if (!isOwnTarget(req)) return next();
    const who = libraryIdentity(req, env);
    if (!isAllowedCaller(who, env)) return next();
    let data;
    try {
      data = load();
    } catch {
      // A disk/parse failure must not reveal anything either; the caller is
      // one of the two allowed people, so a plain empty answer is honest and
      // safe (no internals, no stack, no path).
      data = { points: [], sources: [] };
    }
    return send(res, 200, {
      points: data.points,
      sources: data.sources,
      caveats: STANDARD_CAVEATS,
    });
  };
}
