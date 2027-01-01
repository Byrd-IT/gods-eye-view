/**
 * Site design: the server-rendered flag, checked exactly once by index.js.
 *
 * Pure: no Cesium, no DOM beyond the single meta lookup. The browser build
 * must be able to import this file in plain node (tests do).
 */
export const SITE_DESIGN_META = 'gev-site-design';

/** True only when the server rendered the page with the site-design flag on. */
export function siteDesignFlagOn(doc = globalThis.document) {
  try {
    const meta = doc?.querySelector?.(`meta[name="${SITE_DESIGN_META}"]`);
    return meta?.getAttribute?.('content') === '1';
  } catch {
    return false;
  }
}
