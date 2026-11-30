// Byrd-IT: fetch the gated AIS loiter-candidates API. Browser-safe, no DOM.
// Card t_7224d971.

export const API_URL = '/api/byrdit/loiter-candidates';

/**
 * `{ points, caveats, sources }` on success, or null for EVERY other outcome
 * (404 from an unauthorized login, a network error, a malformed body). The
 * caller must not be able to tell those apart — that is the whole point of
 * the layer being private, not merely access-controlled.
 * @param {{ fetchImpl?: typeof fetch }} [deps]
 */
export async function fetchLoiterCandidates({
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') return null;
  let response;
  try {
    response = await fetchImpl(API_URL, { credentials: 'same-origin' });
  } catch {
    return null;
  }
  if (!response || response.status !== 200) return null;
  let body;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (!body || !Array.isArray(body.points)) return null;
  return {
    points: body.points,
    caveats: Array.isArray(body.caveats) ? body.caveats : [],
    sources: Array.isArray(body.sources) ? body.sources : [],
  };
}
