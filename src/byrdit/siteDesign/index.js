/**
 * Site design: the fork's camera-coverage card (docs/byrdit-site-design.md).
 *
 * `initSiteDesign` is the whole entry point — src/app/toolsCore.js calls it
 * beside the drone planner and keeps its handle for QA — and it returns null
 * while `GEV_BYRDIT_SITE_DESIGN` is off, so nothing is built and nothing
 * fetches.
 */
export { initSiteDesign, PANEL_ID, BODY_ID } from './panel.js';
