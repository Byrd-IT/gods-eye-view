/**
 * A saved trip's own styling: a trip file written by the planner carries a
 * `kind` (launch, via-*, leg-scout, arrow-*, track-*) and a `color` on every
 * feature. The import pipeline draws a plain GeoJSON in one colour at one
 * size, so a trip whose features carry those properties is converted to KML
 * first: KML carries a per-placemark <Style>, which the same pipeline already
 * honours (line colour and width, pin scale, pin heading).
 *
 * Only a GeoJSON that uses a known `kind` is converted. Any other file —
 * including a GeoJSON with a `color` but no `kind` — is imported exactly as it
 * was before. Point colour is NOT applied: KML pins fall back to the default
 * pin bitmap, which the renderer tints, so a per-pin colour would come out
 * wrong; lines and polygons do carry their colour.
 */

/** How each kind draws: pin scale, line width in pixels. */
export const KIND_STYLE = Object.freeze({
  primary: Object.freeze({ scale: 1.4, width: 4 }),
  launch: Object.freeze({ scale: 1.1, width: 4 }),
  'via-aton': Object.freeze({ scale: 0.85, width: 3 }),
  'via-pass': Object.freeze({ scale: 0.85, width: 3 }),
  'via-gulf': Object.freeze({ scale: 0.85, width: 3 }),
  'leg-scout': Object.freeze({ scale: 0.6, width: 2 }),
  'arrow-out': Object.freeze({ scale: 0.45, width: 2 }),
  'arrow-ret': Object.freeze({ scale: 0.45, width: 2 }),
  'track-out': Object.freeze({ scale: 1, width: 3 }),
  'track-return': Object.freeze({ scale: 1, width: 3 }),
});

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** A CSS hex colour as KML's `aabbggrr`, or null when it is not one. */
export function kmlColor(hex) {
  const match = HEX.exec(String(hex ?? '').trim());
  if (!match) return null;
  const digits =
    match[1].length === 3
      ? match[1]
          .split('')
          .map((digit) => digit + digit)
          .join('')
      : match[1];
  const rr = digits.slice(0, 2);
  const gg = digits.slice(2, 4);
  const bb = digits.slice(4, 6);
  return `ff${bb}${gg}${rr}`.toLowerCase();
}

const escapeXml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });

/** Whether any feature of this GeoJSON is a trips-style feature. */
export function usesTripStyles(geojson) {
  const features =
    geojson?.type === 'FeatureCollection'
      ? geojson.features
      : geojson?.type === 'Feature'
        ? [geojson]
        : [];
  if (!Array.isArray(features)) return false;
  return features.some(
    (feature) => typeof feature?.properties?.kind === 'string',
  );
}

function styleOf(properties) {
  const kind = properties?.kind;
  return KIND_STYLE[kind] ?? null;
}

/** One `lon,lat[,height]` tuple, as KML writes coordinates. */
function tuple(coordinate) {
  const c = Array.isArray(coordinate) ? coordinate : [];
  const lon = Number(c[0]);
  const lat = Number(c[1]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const height = Number(c[2]);
  return Number.isFinite(height) && c.length > 2
    ? `${lon},${lat},${height}`
    : `${lon},${lat}`;
}

function lineCoordinates(coordinates) {
  const tuples = (Array.isArray(coordinates) ? coordinates : [])
    .map(tuple)
    .filter(Boolean);
  return tuples.length >= 2 ? tuples.join(' ') : null;
}

function polygonCoordinates(rings) {
  const out = [];
  for (const ring of Array.isArray(rings) ? rings : []) {
    const text = lineCoordinates(ring);
    if (!text) continue;
    // KML rings must close.
    const points = text.split(' ');
    if (points[0] !== points[points.length - 1]) points.push(points[0]);
    out.push(points.join(' '));
  }
  return out.length ? out.join(' ') : null;
}

function geometryXml(geometry) {
  const type = geometry?.type;
  switch (type) {
    case 'Point':
    case 'MultiPoint': {
      const points =
        type === 'Point' ? [geometry.coordinates] : geometry.coordinates || [];
      const xml = [];
      for (const point of Array.isArray(points) ? points : []) {
        const text = tuple(point);
        if (text) xml.push(`<Point><coordinates>${text}</coordinates></Point>`);
      }
      return xml.join('');
    }
    case 'LineString':
    case 'MultiLineString': {
      const lines =
        type === 'LineString'
          ? [geometry.coordinates]
          : geometry.coordinates || [];
      const xml = [];
      for (const line of Array.isArray(lines) ? lines : []) {
        const text = lineCoordinates(line);
        if (text)
          xml.push(
            `<LineString><tessellate>1</tessellate><coordinates>${text}</coordinates></LineString>`,
          );
      }
      return xml.join('');
    }
    case 'Polygon':
    case 'MultiPolygon': {
      const polygons =
        type === 'Polygon'
          ? [geometry.coordinates]
          : geometry.coordinates || [];
      const xml = [];
      for (const polygon of Array.isArray(polygons) ? polygons : []) {
        const rings = [];
        for (const ring of Array.isArray(polygon) ? polygon : []) {
          const text = polygonCoordinates([ring]);
          if (!text) continue;
          rings.push(
            `<LinearRing><coordinates>${text}</coordinates></LinearRing>`,
          );
        }
        if (rings.length)
          xml.push(
            `<Polygon><tessellate>1</tessellate><outerBoundaryIs>${rings[0]}</outerBoundaryIs>${rings
              .slice(1)
              .map((ring) => `<innerBoundaryIs>${ring}</innerBoundaryIs>`)
              .join('')}</Polygon>`,
          );
      }
      return xml.join('');
    }
    default:
      return '';
  }
}

function styleXml(style, color) {
  // A per-pin colour is not written: KML pins fall back to the default pin
  // bitmap, which the renderer tints, so an IconStyle colour would come out
  // wrong. The line (and the polygon outline) carries the feature's colour.
  const parts = [`<IconStyle><scale>${style.scale}</scale></IconStyle>`];
  parts.push(
    `<LineStyle>${color ? `<color>${color}</color>` : ''}<width>${style.width}</width></LineStyle>`,
  );
  return `<Style>${parts.join('')}</Style>`;
}

/**
 * A trips-style GeoJSON as KML: one Placemark per part, with the style the
 * feature's `kind` asks for (and the colour its `color` names on lines).
 * @param {object} geojson
 * @returns {string|null} KML, or null when the file is not a trips file
 */
export function kmlFromTripsGeoJson(geojson) {
  if (!usesTripStyles(geojson)) return null;
  const features =
    geojson?.type === 'FeatureCollection'
      ? geojson.features || []
      : geojson?.type === 'Feature'
        ? [geojson]
        : [];
  const placemarks = [];
  for (const feature of features) {
    if (!feature || typeof feature !== 'object') continue;
    const style = styleOf(feature.properties) ?? { scale: 1, width: 3 };
    const color = kmlColor(feature.properties?.color);
    const geometry = geometryXml(feature.geometry);
    if (!geometry) continue;
    const heading = Number(feature.properties?.heading);
    const headingXml =
      Number.isFinite(heading) && heading !== 0
        ? `<heading>${((heading % 360) + 360) % 360}</heading>`
        : '';
    // The heading belongs inside IconStyle, ahead of the scale.
    const styled = styleXml(style, color).replace(
      '<scale>',
      `${headingXml}<scale>`,
    );
    placemarks.push(
      `<Placemark><name>${escapeXml(feature.properties?.name ?? '')}</name>${styled}${geometry}</Placemark>`,
    );
  }
  if (!placemarks.length) return null;
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>' +
    placemarks.join('') +
    '</Document></kml>'
  );
}
