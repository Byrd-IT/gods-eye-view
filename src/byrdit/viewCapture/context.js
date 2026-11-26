/**
 * @module byrdit/viewCapture/context
 * @description Where the capture was taken from, as plain data: the
 * `gev-capture/1` context object of CONTRACT §4, built from what the page
 * already holds. Nothing here names a splat, a COLMAP build or a layer type:
 * the base map, the layers and the overlays come from the app's own
 * registries, and whatever else is on screen describes itself through
 * `./describers.js`.
 *
 * The builder never throws: every section is read on its own, and a section
 * that cannot be read becomes null (or an empty list). The server sanitizes
 * the object again, so a value that slips through here is only ever dropped,
 * never a failed capture.
 */
import { findCamera } from '../../render/rendererOf.js';
import { getLocale } from '../../i18n/index.js';
import { layerNameForId } from '../../ui/layerNames.js';
import {
  collectCaptureDescriptions,
  sanitizeCaptureDescriptions,
} from './describers.js';

/** The context schema version, as CONTRACT §4 names it. */
export const CAPTURE_CONTEXT_SCHEMA = 'gev-capture/1';
/** Most layer entries carried, matching the server's cut. */
export const MAX_CAPTURE_LAYERS = 80;
/** Degrees per radian: the camera reports angles in radians. */
const DEG_PER_RAD = 180 / Math.PI;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/** A number rounded to `places` decimals. */
function round(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

/** A trimmed, non-empty string, or null. */
function textOf(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text || null;
}

/**
 * A heading in degrees, normalized to 0..360 and rounded to 0.1; 360 reads 0.
 * @param {number} radians
 * @returns {number|null}
 */
function headingDegrees(radians) {
  if (!finite(radians)) return null;
  const wrapped = (((radians * DEG_PER_RAD) % 360) + 360) % 360;
  const rounded = round(wrapped, 1);
  return rounded >= 360 ? 0 : rounded;
}

/**
 * A pitch in degrees, clamped to -90..90 and rounded to 0.1.
 * @param {number} radians
 * @returns {number|null}
 */
function pitchDegrees(radians) {
  if (!finite(radians)) return null;
  const degrees = Math.min(90, Math.max(-90, radians * DEG_PER_RAD));
  return round(degrees, 1);
}

/** The eye, in degrees and metres; null when the camera cannot be read. */
function readCamera(win) {
  try {
    const pose = findCamera(win?.__godsEyeView?.viewer)?.pose?.();
    if (!pose || typeof pose !== 'object') return null;
    // A pose without a position names no place: no camera section.
    if (!finite(pose.lat) || !finite(pose.lon) || !finite(pose.height))
      return null;
    return {
      lat: round(pose.lat, 6),
      lon: round(pose.lon, 6),
      height_m: round(pose.height, 1),
      heading_deg: headingDegrees(pose.heading),
      pitch_deg: pitchDegrees(pose.pitch),
    };
  } catch {
    return null;
  }
}

/** The base map stack that is showing, by its own id and label. */
function readBasemap(win) {
  try {
    const stack = win?.__godsEyeView?.mapStackController?.getActiveStack?.();
    if (!stack) return null;
    if (typeof stack === 'string') {
      const id = textOf(stack);
      return id ? { id, label: id } : null;
    }
    const id = textOf(stack.id);
    if (!id) return null;
    return { id, label: textOf(stack.label) ?? textOf(stack.name) ?? id };
  } catch {
    return null;
  }
}

/** Every enabled data layer, named the way the layer panel names it. */
function readLayers(win) {
  try {
    const all = win?.__godsEyeView?.dataManager?.getAll?.();
    if (!Array.isArray(all)) return [];
    const out = [];
    for (const layer of all) {
      if (out.length >= MAX_CAPTURE_LAYERS) break;
      if (!layer?.enabled) continue;
      const id = textOf(layer.id);
      if (!id) continue;
      out.push({ id, label: layerNameForId(id) ?? textOf(layer.name) ?? id });
    }
    return out;
  } catch {
    return [];
  }
}

/** Every active map overlay, labelled by the row the overlays handle shows. */
function readOverlays(win) {
  try {
    const state = win?.__gevOverlays?.state?.();
    if (!state || typeof state !== 'object') return [];
    const active = Array.isArray(state.active) ? state.active : [];
    const rows = Array.isArray(state.layers) ? state.layers : [];
    const labels = new Map();
    for (const row of rows) {
      const id = textOf(row?.id);
      if (!id) continue;
      labels.set(id, textOf(row.name) ?? textOf(row.label) ?? id);
    }
    const out = [];
    for (const value of active) {
      if (out.length >= MAX_CAPTURE_LAYERS) break;
      const id = textOf(value);
      if (!id) continue;
      out.push({ id, label: labels.get(id) ?? id });
    }
    return out;
  } catch {
    return [];
  }
}

/** The page a share link would open this view with, or null. */
function readShareUrl(shell) {
  try {
    const url = shell?.shareLinkManager?.buildLink?.();
    if (typeof url !== 'string') return null;
    const text = url.trim();
    return /^https?:\/\//i.test(text) ? text : null;
  } catch {
    return null;
  }
}

/** The active locale: the page's own, else the document's, else English. */
function readLocale(win) {
  try {
    const locale = textOf(getLocale());
    if (locale) return locale;
  } catch {
    // Fall through to the document.
  }
  try {
    const lang = textOf(win?.document?.documentElement?.lang);
    if (lang) return lang;
  } catch {
    // Fall through to English.
  }
  return 'en';
}

/** The viewport and the layout it makes: the phone shell or the desktop. */
function readPage(win, shell) {
  let w = 0;
  let h = 0;
  let dpr = 1;
  let phone = false;
  try {
    w = finite(win?.innerWidth) ? Math.round(win.innerWidth) : 0;
    h = finite(win?.innerHeight) ? Math.round(win.innerHeight) : 0;
    const ratio = win?.devicePixelRatio;
    dpr = finite(ratio) && ratio > 0 ? ratio : 1;
  } catch {
    // No window: the defaults above stand.
  }
  try {
    // The phone shell says so on the body; a narrow window says it by width.
    phone =
      win?.document?.body?.classList?.contains?.('mobile-shell') === true ||
      (w > 0 && w <= 767);
  } catch {
    phone = w > 0 && w <= 767;
  }
  return {
    share_url: readShareUrl(shell),
    locale: readLocale(win),
    viewport: { w, h },
    dpr,
    layout: phone ? 'phone' : 'desktop',
  };
}

/** The timestamp, ISO in UTC; never a throw, even from a broken clock. */
function readCapturedAt(now) {
  try {
    const date = now();
    if (date instanceof Date && Number.isFinite(date.getTime()))
      return date.toISOString();
  } catch {
    // Fall back to the clock this build can read.
  }
  try {
    return new Date().toISOString();
  } catch {
    return '';
  }
}

/** What the modules that registered a describer say is on screen. */
function readShown(describe) {
  try {
    const answer = describe();
    if (answer && typeof answer.then === 'function') return [];
    return sanitizeCaptureDescriptions(answer);
  } catch {
    return [];
  }
}

/**
 * Build the `gev-capture/1` context of the view on screen now.
 * @param {object} [options]
 * @param {object} [options.win] The page's window (default `globalThis.window`).
 * @param {object|null} [options.shell] The application shell, for its share
 *   link manager.
 * @param {() => Array<object>} [options.describe] The describer registry's
 *   collector (`collectCaptureDescriptions`).
 * @param {() => Date} [options.now] The clock, for `captured_at`.
 * @returns {{schema: string, captured_at: string, page: object,
 *   camera: object|null, basemap: object|null, layers_on: object[],
 *   overlays_on: object[], shown: object[]}}
 */
export function buildCaptureContext({
  win = globalThis.window,
  shell = null,
  describe = collectCaptureDescriptions,
  now = () => new Date(),
} = {}) {
  try {
    return {
      schema: CAPTURE_CONTEXT_SCHEMA,
      captured_at: readCapturedAt(now),
      page: readPage(win, shell),
      camera: readCamera(win),
      basemap: readBasemap(win),
      layers_on: readLayers(win),
      overlays_on: readOverlays(win),
      shown: readShown(describe),
    };
  } catch {
    // Every reader above catches its own failure; this is the last net, so a
    // capture always has a context object to send.
    return {
      schema: CAPTURE_CONTEXT_SCHEMA,
      captured_at: '',
      page: {
        share_url: null,
        locale: 'en',
        viewport: { w: 0, h: 0 },
        dpr: 1,
        layout: 'desktop',
      },
      camera: null,
      basemap: null,
      layers_on: [],
      overlays_on: [],
      shown: [],
    };
  }
}
