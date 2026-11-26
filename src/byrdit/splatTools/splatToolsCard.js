/**
 * The Splat tools card: ONE right-rail card (#splat-tools-panel in
 * #right-context-rail, the sibling right after MAP LAYERS) that hosts the
 * "Splats" list (heading and count, its own search box and On only filter,
 * prepended by src/byrdit/ranchMaps/panel.js through its `splatContainer`
 * option), the "Splat build areas" section (src/byrdit/splatAreas) and the
 * "Photo coverage" section with look-through and Previous/Next
 * (src/byrdit/photoCoverage). The list moved out of RANCH MAPS and the two
 * sections used to sit at the BOTTOM of the Map layers card, below nine layer
 * groups and ~1300 px of scrolling, where the owner could not find them
 * (owner correction 2026-11-26, separate menus); the sections themselves are
 * unchanged, only their host moved. The card's markup is static
 * (src/ui/views/ContextView.vue) so the panel chrome, rail layout, themes and
 * mobile sheets treat it like any other rail card; this module ADOPTS that
 * element and only shows it while the list or one of the sections is attached.
 * A document without the card (unit-test fake DOMs, embeds) gets null and
 * src/byrdit/basemap/index.js falls back to the Map layers body.
 */
import { adoptRailCard } from '../basemap/mapLayersCard.js';

export const SPLAT_TOOLS_ID = 'splat-tools-panel';
export const SPLAT_TOOLS_BODY_ID = 'gev-splat-tools-body';

/**
 * @param {Document} doc
 * @returns {{root: object, body: object, show: () => void, hide: () => void,
 *   isOpen: () => boolean}|null}
 */
export function ensureSplatToolsCard(doc = globalThis.document) {
  return adoptRailCard(doc, SPLAT_TOOLS_ID, SPLAT_TOOLS_BODY_ID);
}
