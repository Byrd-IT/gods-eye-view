import { msg } from '../i18n/index.js';

/** Class of the element each side stack hosts its rail in. */
export const PANEL_RAIL_HOST_CLASS = 'gev-panel-rail';

/** Glyph for a panel without a catalog entry, such as one a host adds. */
export const PANEL_RAIL_FALLBACK_ICON = 'more_horiz';

/**
 * How each side panel appears on its rail. Labels are the panels' own titles;
 * `context` is the label's translation context.
 */
export const PANEL_RAIL_ITEMS = Object.freeze({
  'data-panel': { icon: 'layers', label: msg('DATA LAYERS') },
  'utilities-panel': { icon: 'handyman', label: msg('UTILITIES') },
  'scene-panel': { icon: 'movie', label: msg('AUTHORING') },
  // `context` keeps the panel's name apart from the satellite class of the
  // same English word.
  'pp-toggles': { icon: 'palette', label: msg('VISUAL'), context: 'panel' },
  'cctv-panel': { icon: 'videocam', label: msg('CCTV') },
  'weather-panel': { icon: 'partly_cloudy_day', label: msg('WEATHER') },
  'news-panel': { icon: 'public', label: msg('NEWS') },
  'recent-imagery-panel': {
    icon: 'satellite_alt',
    label: msg('RECENT IMAGERY'),
  },
  'street-level-panel': { icon: 'streetview', label: msg('STREET LEVEL') },
  // Byrd-IT fork cards (byrdit/timeTravel, byrdit/dronePlan).
  'time-travel-panel': { icon: 'history', label: msg('TIME TRAVEL') },
  'map-layers-panel': { icon: 'map', label: msg('MAP LAYERS') },
  'ranch-maps-panel': { icon: 'landscape', label: msg('RANCH MAPS') },
  'splat-tools-panel': { icon: 'view_in_ar', label: msg('SPLAT TOOLS') },
  'solunar-panel': { icon: 'dark_mode', label: msg('SOLUNAR') },
  'sky-view-panel': { icon: 'star', label: msg('SKY') },
  'drone-plan-panel': { icon: 'flight', label: msg('DRONE FLIGHT PLAN') },
  'trip-planner-panel': { icon: 'sailing', label: msg('TRIP PLANNER') },
  'boat-history-panel': { icon: 'directions_boat', label: msg('BOAT HISTORY') },
  'global-context-panel': { icon: 'radar', label: msg('CONTEXT') },
  'space-missions-panel': {
    icon: 'rocket_launch',
    label: msg('Space Missions'),
  },
});

/**
 * Whether a mutation happened inside a panel rail, which no stack layout or
 * panel state depends on.
 * @param {MutationRecord} record Observed mutation.
 */
export function isPanelRailMutation(record) {
  const target =
    record.target.nodeType === 1 ? record.target : record.target.parentElement;
  return Boolean(target?.closest?.(`.${PANEL_RAIL_HOST_CLASS}`));
}
