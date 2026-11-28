/**
 * The Map layers card: ONE right-rail card (#map-layers-panel in
 * #right-context-rail, a sibling of DISPLAY, CCTV, STREET LEVEL, TIME TRAVEL,
 * DRONE FLIGHT PLAN and CONTEXT) that hosts the map overlay layers (lake depth
 * contours, hillshade, topo, contours ...), grouped, with a search box. It is
 * a fork module (DESIGN.md 4.1). The card's markup is static
 * (src/ui/views/ContextView.vue) so the standard panel chrome, rail layout,
 * themes and mobile sheets treat it like any other rail card; this module
 * ADOPTS that element and only shows it while the overlays are on offer.
 * A document without the card (unit-test fake DOMs, embeds) gets null and the
 * panel floats instead.
 */
export const MAP_LAYERS_ID = 'map-layers-panel';
export const MAP_LAYERS_BODY_ID = 'gev-map-layers-body';
const claims = new WeakMap();

/**
 * Adopt the static rail card element that carries `rootId` and `bodyId`.
 *
 * Visibility is reference counted per card element: independent sections
 * sharing one card each take their own claim, so one of them hiding (the
 * user switched its layer off) never takes the card away from the other.
 * The counting lives here so a new card (src/byrdit/splatTools) reuses the
 * same contract instead of copying it.
 * @param {Document} doc
 * @param {string} rootId The card element's id.
 * @param {string} bodyId The element the sections mount into.
 * @returns {{root: object, body: object, show: () => void, hide: () => void,
 *   isOpen: () => boolean}|null}
 */
export function adoptRailCard(doc, rootId, bodyId) {
  const root = doc?.getElementById?.(rootId) ?? null;
  const body = doc?.getElementById?.(bodyId) ?? null;
  if (!root || !body) return null;
  let claimed = false;
  return {
    root,
    body,
    show() {
      if (!claimed) {
        claimed = true;
        claims.set(root, (claims.get(root) ?? 0) + 1);
      }
      root.hidden = false;
    },
    hide() {
      if (!claimed) return;
      claimed = false;
      const remaining = Math.max(0, (claims.get(root) ?? 1) - 1);
      claims.set(root, remaining);
      root.hidden = remaining === 0;
    },
    isOpen: () => !(root.classList?.contains('collapsed') ?? true),
  };
}

/**
 * @param {Document} doc
 * @returns {{root: object, body: object, show: () => void, hide: () => void,
 *   isOpen: () => boolean}|null}
 */
export function ensureMapLayersCard(doc = globalThis.document) {
  return adoptRailCard(doc, MAP_LAYERS_ID, MAP_LAYERS_BODY_ID);
}
