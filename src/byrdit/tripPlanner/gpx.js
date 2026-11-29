/**
 * Read a person's own GPX waypoints as candidate marks.
 *
 * Only `<wpt>` elements are read: a track or a route is someone's movement,
 * not a mark to fish. Depth is taken from the description when it says so
 * ("Depth (ft) 95", "Depth: 95 ft"), because that is how the ADCNR export and
 * most hand-made lists write it; a mark without one keeps `depthFt: null` and
 * the depth filter never invents a number for it.
 *
 * Regex-based on purpose: the same code runs in the browser and under
 * `node --test`, and no GPX in hand needs a full XML parser.
 */

const WPT = /<wpt\b([^>]*)>([\s\S]*?)<\/wpt>/gi;
const ATTR = (name, text) =>
  new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(text)?.[1] ?? null;

/** The text of the first `<tag>` inside a waypoint body, decoded. */
function tag(body, name) {
  const found = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(
    body,
  );
  if (!found) return '';
  return decodeEntities(found[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
}

/** XML entities a Garmin export uses. Tags are stripped: values are text. */
export function decodeEntities(text) {
  // A numeric entity must name a real code point: an out-of-range or surrogate
  // value yields nothing rather than throwing out of the parser.
  const numeric = (digits, radix) => {
    const code = Number.parseInt(digits, radix);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
    if (code >= 0xd800 && code <= 0xdfff) return '';
    return String.fromCodePoint(code);
  };
  return String(text ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => numeric(code, 10))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => numeric(code, 16))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Depth in feet written into a description, or null. */
export function depthFromText(text) {
  const clean = String(text ?? '');
  const labelled =
    /depth[^0-9<]{0,20}(\d{1,4}(?:\.\d+)?)/i.exec(clean) ??
    /\bdepth\b\s*[:=]?\s*(\d{1,4}(?:\.\d+)?)/i.exec(clean);
  if (!labelled) return null;
  const value = Number(labelled[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Structure word written into a description, or ''. */
export function structFromText(text) {
  const found = /structure[^A-Za-z]{0,20}([A-Za-z][A-Za-z /'-]{1,40})/i.exec(
    String(text ?? ''),
  );
  return found ? found[1].trim().replace(/\s+/g, ' ') : '';
}

/**
 * Parse GPX text into candidate marks.
 * @param {string} text
 * @returns {{ name: string, lat: number, lon: number, depthFt: number|null,
 *   struct: string, year: string, coord: number[] }[]}
 */
export function parseGpxWaypoints(text) {
  const marks = [];
  const source = String(text ?? '');
  for (const found of source.matchAll(WPT)) {
    const attrs = found[1] ?? '';
    const body = found[2] ?? '';
    const lat = Number(ATTR('lat', attrs));
    const lon = Number(ATTR('lon', attrs));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const desc = [tag(body, 'desc'), tag(body, 'cmt')].join(' ');
    const name = tag(body, 'name') || `Mark ${marks.length + 1}`;
    const year = /\byear[^0-9]{0,20}(\d{4})/i.exec(desc);
    marks.push({
      name,
      lat,
      lon,
      coord: [lon, lat],
      depthFt: depthFromText(desc),
      struct: structFromText(desc),
      year: year ? year[1] : '',
    });
  }
  return marks;
}
