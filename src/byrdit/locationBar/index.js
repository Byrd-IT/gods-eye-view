/**
 * Byrd-IT fork: the LOCATION bar the command dock mounts.
 *
 * The dock imports only this module and renders `<LocationBarView />` (see the
 * `Byrd-IT fork:` comment in src/ui/views/CommandDockView.vue). Everything the
 * bar needs lives in this folder, so a future upstream merge re-applies one
 * import and one element instead of the bar's markup, styles and wiring.
 *
 * @module byrdit/locationBar
 */
export { default as LocationBarView } from './LocationBarView.vue';
export {
  POI_KEYS,
  TOUCH_TARGET_PX,
  cityPills,
  poiPills,
  readoutLines,
  trackPoiChoice,
} from './model.js';
