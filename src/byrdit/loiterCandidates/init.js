// Byrd-IT: load the AIS loiter-candidates layer onto the map, for the two
// accounts the server will actually answer (card t_7224d971). Drawn through
// the page's file import — the same path a person's own imported file, a
// saved trip, or the boat-history spots take — so show/hide/remove needs no
// new map code; see src/byrdit/boatHistory/panel.js `drawResult()` for the
// sibling pattern this follows.
//
// There is no UI panel for this: a user who cannot reach the API (anyone but
// byrdit/audis) gets null back and nothing is ever drawn, imported, or shown
// — not even an empty layer entry or an error toast, since either one would
// reveal to every other login that a private layer exists.

import { fetchLoiterCandidates } from './client.js';
import { GEO_FILE_NAME, candidatesToGeoJson } from './export.js';

/**
 * @param {{
 *   draw?: (file: File) => Promise<unknown>|unknown,
 *   removeLayer?: (id: string) => unknown,
 *   fetchImpl?: typeof fetch,
 *   FileCtor?: typeof File,
 * }} [deps]
 * @returns {Promise<{ destroy(): void, drawnId: string|null }|null>}
 */
export async function initLoiterCandidates({
  draw = null,
  removeLayer = null,
  fetchImpl = globalThis.fetch,
  FileCtor = globalThis.File,
} = {}) {
  if (typeof draw !== 'function' || typeof FileCtor !== 'function') return null;
  const data = await fetchLoiterCandidates({ fetchImpl });
  if (!data || !data.points.length) return null;
  const geo = candidatesToGeoJson(data);
  if (!geo.features.length) return null;
  const file = new FileCtor([JSON.stringify(geo)], GEO_FILE_NAME, {
    type: 'application/geo+json',
  });
  let outcome;
  try {
    outcome = await draw(file);
  } catch {
    return null;
  }
  const first = Array.isArray(outcome) ? outcome[0] : outcome;
  const drawnId =
    first?.ok !== false && typeof first?.id === 'string' ? first.id : null;
  return {
    drawnId,
    destroy() {
      if (drawnId != null && typeof removeLayer === 'function')
        removeLayer(drawnId);
    },
  };
}
