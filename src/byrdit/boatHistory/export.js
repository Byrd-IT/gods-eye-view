/**
 * Boat history export — spots turned into the planner's marks, a GPX download
 * and a GeoJSON file the map's file import can read.
 *
 * Pure and browser-safe: no DOM, no network, no imports. Every text that comes
 * from boat data is escaped before it reaches XML so a vessel name can never
 * break (or inject into) the download.
 */

const SIX_DP = 1e6;

/** Escape XML text content and attribute values. */
function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Escape HTML entities: GeoJSON property text is rendered, never parsed. */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Six decimals of latitude/longitude (about 0.1 m). */
function fixed6(value) {
  const number = Number(value);
  return Number.isFinite(number) ? (number / 1).toFixed(6) : '0.000000';
}

/** Round a coordinate to six decimals for GeoJSON numbers. */
function round6(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * SIX_DP) / SIX_DP : null;
}

/** UTC date stamp `YYYY-MM-DD`, or '' when the value is not a time. */
function dateOnly(value) {
  const time = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(time)) return '';
  return new Date(time).toISOString().slice(0, 10);
}

/** Two decimals for hours, the way the panel states them. */
function fixed2(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(2) : '0.00';
}

/** "Annie Girl" / "369112000, 367162710" label for one spot's boats. */
function boatNamesOf(spot, boatNames) {
  const lookup = boatNames && typeof boatNames === 'object' ? boatNames : {};
  const mmsis = Array.isArray(spot?.boats) ? spot.boats : [];
  const names = mmsis.map((mmsi) => {
    const named = lookup[mmsi] ?? lookup[String(mmsi)];
    const text = typeof named === 'string' ? named.trim() : '';
    return text || String(mmsi);
  });
  return names.join(', ');
}

/** One line of plain text describing a spot, shared by GPX and GeoJSON. */
function descriptionOf(spot, boatNames) {
  const boats = Array.isArray(spot?.boats) ? spot.boats.length : 0;
  const names = boatNamesOf(spot, boatNames);
  const parts = [
    `visits ${Number(spot?.visits) || 0}`,
    `hours ${fixed2(spot?.hours)}`,
    `boats ${boats}${names ? ` (${names})` : ''}`,
  ];
  const first = dateOnly(spot?.first);
  const last = dateOnly(spot?.last);
  if (first) parts.push(`first ${first}`);
  if (last) parts.push(`last ${last}`);
  return parts.join(', ');
}

/**
 * Spots as planner marks — the shape the trip planner's `candidatesFor`
 * reads from the `boatWatch` source.
 * @param {Array<Object>} spots ranked spots from `computeSpots`
 * @returns {Array<Object>} marks, one per spot
 */
export function spotsToMarks(spots) {
  if (!Array.isArray(spots)) return [];
  return spots.map((spot) => ({
    name: `Boat spot #${spot.rank}`,
    lat: Number(spot.lat),
    lon: Number(spot.lon),
    coord: [Number(spot.lon), Number(spot.lat)],
    depthFt: null,
    struct: 'boat-watch',
    source: 'boatWatch',
    rank: spot.rank,
    visits: spot.visits,
    hours: spot.hours,
    boatCount: spot.boatCount,
    boats: Array.isArray(spot.boats) ? [...spot.boats] : [],
    first: spot.first,
    last: spot.last,
  }));
}

/**
 * GPX 1.1 document with one waypoint per spot, named `BW 01`, `BW 02`, ...
 * @param {Array<Object>} spots
 * @param {{ title?: string, boatNames?: Object<string, string> }} [opts]
 * @returns {string} GPX 1.1 XML
 */
export function spotsToGpx(spots, opts = {}) {
  const list = Array.isArray(spots) ? spots : [];
  const boatNames = opts?.boatNames || {};
  const title = String(opts?.title || 'GEV boat spots');
  let latest = -Infinity;
  for (const spot of list) {
    for (const value of [spot?.last, spot?.first]) {
      const time = typeof value === 'number' ? value : Date.parse(value);
      if (Number.isFinite(time) && time > latest) latest = time;
    }
  }
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Gods Eye View" xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">',
    '  <metadata>',
    `    <name>${escapeXml(title)}</name>`,
  ];
  if (Number.isFinite(latest)) {
    lines.push(`    <time>${new Date(latest).toISOString()}</time>`);
  }
  lines.push('  </metadata>');
  for (const spot of list) {
    const rank = Math.max(0, Math.round(Number(spot?.rank) || 0));
    lines.push(`  <wpt lat="${fixed6(spot?.lat)}" lon="${fixed6(spot?.lon)}">`);
    lines.push(`    <name>BW ${String(rank).padStart(2, '0')}</name>`);
    lines.push(`    <desc>${escapeXml(descriptionOf(spot, boatNames))}</desc>`);
    lines.push('  </wpt>');
  }
  lines.push('</gpx>');
  return `${lines.join('\n')}\n`;
}

/**
 * GeoJSON FeatureCollection: a Point per spot and a LineString per track
 * segment, ready for the page's file import.
 * @param {Array<Object>} spots
 * @param {{ track?: Array<Array<[number, number, number]>>, boatNames?: Object<string, string> }} [opts]
 * @returns {Object} FeatureCollection
 */
export function spotsToGeoJson(spots, opts = {}) {
  const list = Array.isArray(spots) ? spots : [];
  const boatNames = opts?.boatNames || {};
  const features = [];
  list.forEach((spot, index) => {
    const rank = Number(spot?.rank) || index + 1;
    const top = index < 10;
    features.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [round6(spot?.lon), round6(spot?.lat)],
      },
      properties: {
        name: `Boat spot #${rank}`,
        rank,
        visits: Number(spot?.visits) || 0,
        hours: Number(spot?.hours) || 0,
        boats: Array.isArray(spot?.boats) ? [...spot.boats] : [],
        first: dateOnly(spot?.first),
        last: dateOnly(spot?.last),
        'marker-color': top ? '#d32f2f' : '#f57c00',
        'marker-size': top ? 'large' : 'medium',
        description: escapeHtml(descriptionOf(spot, boatNames)),
      },
    });
  });
  const segments = Array.isArray(opts?.track) ? opts.track : [];
  let index = 0;
  for (const segment of segments) {
    if (!Array.isArray(segment) || segment.length < 2) continue;
    index += 1;
    features.push({
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: segment.map((point) => [
          round6(point?.[0]),
          round6(point?.[1]),
        ]),
      },
      properties: { name: `Boat track ${index}`, stroke: '#00bcd4' },
    });
  }
  return { type: 'FeatureCollection', features };
}

/**
 * A safe download name for the GPX: no path characters, no leading dots.
 * @param {string} title
 * @returns {string} file name ending in `.gpx`
 */
export function gpxFileName(title) {
  const base = String(title ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[/\\:*?"<>|]/g, '-')
    .replace(/\.gpx$/i, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '')
    .slice(0, 80)
    .replace(/[.\-\s]+$/g, '');
  return `${base || 'boat-spots'}.gpx`;
}
