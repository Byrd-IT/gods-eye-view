/**
 * The Ranch maps card: ONE right-rail card (#ranch-maps-panel in
 * #right-context-rail, the sibling between MAP LAYERS and SPLAT TOOLS) that
 * hosts every COLMAP map build and every splat, each with a switch for the
 * map itself and a "Cameras" switch for the cameras attached to it, using the
 * same look/check tools the splat viewer has (src/byrdit/photoCoverage).
 * The owner wanted the splat COLMAP maps apart from the MAP LAYERS menu.
 * The card's markup is static (src/ui/views/ContextView.vue) so the panel
 * chrome, rail layout, themes and mobile sheets treat it like any other rail
 * card; this module ADOPTS that element. src/byrdit/basemap/index.js mounts
 * src/byrdit/ranchMaps/panel.js into it and only shows the card while that
 * panel is attached. A document without the card (unit-test fake DOMs,
 * embeds) gets null and the mount is skipped.
 */
import { adoptRailCard } from '../basemap/mapLayersCard.js';

export const RANCH_MAPS_ID = 'ranch-maps-panel';
export const RANCH_MAPS_BODY_ID = 'gev-ranch-maps-body';

/**
 * @param {Document} doc
 * @returns {{root: object, body: object, show: () => void, hide: () => void,
 *   isOpen: () => boolean}|null}
 */
export function ensureRanchMapsCard(doc = globalThis.document) {
  return adoptRailCard(doc, RANCH_MAPS_ID, RANCH_MAPS_BODY_ID);
}
