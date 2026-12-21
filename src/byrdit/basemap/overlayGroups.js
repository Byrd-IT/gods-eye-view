import { msg } from '../../i18n/index.js';
import {
  SITE_ALIAS,
  SITE_NAME,
  SPLAT_GROUP_ALIAS,
  SPLAT_GROUP_NAME,
  SPLAT_GROUP_PREFIX,
  idPrefixRegExp,
} from '../siteAlias.js';

// The group titles are translation keys with a placeholder, so a locale can word them in its own order
// ("Bauten von {site}"): the panel renders t(group.title, group.titleValues). The values are the aliases
// when nothing private is set, so the title never shows an empty slot.
const SITE_TITLE_VALUES = Object.freeze({ site: SITE_NAME || SITE_ALIAS });
const GROUP_TITLE_VALUES = Object.freeze({
  group: SPLAT_GROUP_NAME || SPLAT_GROUP_ALIAS,
});

/**
 * Map layers grouping and search. The overlays manifest has no group field,
 * so a layer's group is read from its id (the regional copies are the same
 * id with a region prefix: `r1a-lake-depth`, `rm-hillshade`, `hillshade-wu`).
 * Order is the order the groups are listed in; Lakes comes first because the
 * lake depth contours are what people look for.
 */
// The site name, the private splat group name and its id prefix are aliases here; the real values come from the
// private settings file (see ../siteAlias.js).
export const OVERLAY_GROUPS = Object.freeze([
  Object.freeze({
    id: 'lakes',
    title: msg('Lakes and bays (depth)'),
    test: /(^|-)(lake|bay)-depth($|-)/,
  }),
  // Our own drone builds (OpenDroneMap): flat orthophotos and 3D models.
  // Matched by id so saved states and share links keep working; the
  // publish scripts name every build layer `odm-...`, apart from the splat
  // builds the next group takes.
  Object.freeze({
    id: 'ranch',
    title: msg('{site} builds'),
    titleValues: SITE_TITLE_VALUES,
    test: /^odm-(?!sp-)/,
  }),
  // Example Site splat builds: the explicit `odm-sp-example-` prefix, matched
  // BEFORE the general splat group below, because this list is also the match
  // order and the first match wins. So `odm-sp-example-<hash>-<budget>`
  // (e.g. `odm-sp-example-8f750e-50k`) and any later build of that site land
  // here even though they are `odm-sp-*` too — including ids that also carry
  // the word `ranch`. Anchored at the id start and to the trailing hyphen, so
  // near misses stay with the general splats: `odm-sp-xexample-...`,
  // `odm-sp-example` (no build suffix) and `odm-sp-ranch-example-...`
  // (`example` not at the id start).
  // A grouping rule only: it decides the sidebar section a layer is listed
  // under, never whether the layer is published, offered or reachable. The
  // proxy's allow-list (composeOverlays) drops nothing here and nothing gains
  // an id, so the private Example Site builds keep exactly the visibility the
  // manifest and the basemap auth already give them.
  Object.freeze({
    id: 'site-splats',
    title: msg('{group} splats'),
    titleValues: GROUP_TITLE_VALUES,
    test: idPrefixRegExp(SPLAT_GROUP_PREFIX),
  }),
  // Gaussian splat builds published automatically from the splat viewer
  // (S3 gev_splat_sync); ids odm-sp-*. Next in the list, so the splats show
  // right under the builds they came from: this one list is both the match
  // order (first match wins) and the display order, and the builds' test
  // skips `odm-sp-` ids to leave them here. The Example Site group above takes
  // its own splats out of this one first.
  Object.freeze({
    id: 'ranch-splats',
    title: msg('{site} splats'),
    titleValues: SITE_TITLE_VALUES,
    test: /^odm-sp-/,
  }),
  Object.freeze({
    id: 'topo',
    title: msg('Topo maps'),
    test: /(^|-)ustopo($|-)|^htmc-/,
  }),
  Object.freeze({
    id: 'hillshade',
    title: msg('Hillshade'),
    test: /(^|-)hillshade($|-)/,
  }),
  Object.freeze({
    id: 'relief',
    title: msg('Colour relief and terrain'),
    test: /(^|-)(relief|terrain-rgb)($|-)/,
  }),
  Object.freeze({
    id: 'contours',
    title: msg('Contour lines'),
    test: /(^|-)contours($|-)/,
  }),
  Object.freeze({
    id: 'water',
    title: msg('Rivers, floods and wetlands'),
    test: /^(hydro|flood|high-water-marks|low-water-crossings|watersheds|wetlands)$/,
  }),
  Object.freeze({
    id: 'land',
    title: msg('Land, boundaries and geology'),
    test: /^(address-points|boundaries|parcels|geology|nlcd|land-surveys-rrc|rrc-oil-gas|tceq-sites|txdot-transport)$/,
  }),
]);

export const OTHER_GROUP = Object.freeze({
  id: 'other',
  title: msg('Other layers'),
});

/** The group (an OVERLAY_GROUPS entry or OTHER_GROUP) of an overlay id. */
export function groupOfOverlay(id) {
  const key = String(id ?? '').toLowerCase();
  return OVERLAY_GROUPS.find((group) => group.test.test(key)) ?? OTHER_GROUP;
}

/** Groups in display order, including OTHER_GROUP last. */
export const ALL_OVERLAY_GROUPS = Object.freeze([
  ...OVERLAY_GROUPS,
  OTHER_GROUP,
]);

/**
 * Whether a layer matches a search text: every word must appear in its name,
 * id or group title (case-insensitive). An empty text matches everything.
 * @param {{id: string, name?: string}} layer
 * @param {string} groupTitle already translated
 * @param {string} query
 */
export function overlayMatches(layer, groupTitle, query) {
  const words = String(query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return true;
  const haystack =
    `${layer.name ?? ''} ${layer.id ?? ''} ${groupTitle ?? ''}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}
