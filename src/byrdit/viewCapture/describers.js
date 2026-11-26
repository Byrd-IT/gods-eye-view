/**
 * @module byrdit/viewCapture/describers
 * @description The view capture's self-description registry. The capture is
 * general purpose: it photographs whatever is on screen, so the modules on
 * screen say what it is themselves. A module registers one describer when its
 * panel attaches and unregisters it when it detaches; the capture code never
 * names a splat, a COLMAP build or a layer type.
 *
 * A describer runs synchronously, inside the capture, and returns one
 * `{title, text}`, an array of them, or null. It must not throw: one that does,
 * or one that returns a Promise, is skipped and the others still answer.
 * `collectCaptureDescriptions()` returns the `shown` array of the
 * `gev-capture/1` context (CONTRACT §4): at most 20 entries, source and title
 * at most 60 characters, text at most 300, each cut with an ellipsis.
 */
/** Most entries one capture carries, across every describer. */
export const MAX_CAPTURE_ENTRIES = 20;
/** Longest `source` kept, characters. */
export const MAX_CAPTURE_SOURCE = 60;
/** Longest `title` kept, characters. */
export const MAX_CAPTURE_TITLE = 60;
/** Longest `text` kept, characters. */
export const MAX_CAPTURE_TEXT = 300;

/**
 * The source names the modules of this build register under. They travel to
 * the relay as data (the Telegram summary is English), so they are not
 * translated: they read the same in every locale.
 */
export const CAPTURE_SOURCE = Object.freeze({
  ranchMaps: 'ranch-maps',
  photoCoverage: 'photo-coverage',
});

/**
 * One line of text, whitespace collapsed and cut to `max` with an ellipsis
 * (the whole string, ellipsis included, is at most `max`).
 * @param {unknown} value
 * @param {number} max
 * @returns {string} '' when there is nothing to show.
 */
function oneLine(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/**
 * The entries a describer's answer carries: none for null, the array itself
 * for an array, the value alone otherwise.
 * @param {unknown} result
 * @returns {unknown[]}
 */
function entriesOf(result) {
  if (result === null || result === undefined) return [];
  return Array.isArray(result) ? result : [result];
}

/**
 * Keep only well-formed entries, cut to the context's limits, in order.
 * Anything malformed is dropped, never an error.
 * @param {unknown} entries
 * @returns {{source: string, title: string, text: string}[]}
 */
export function sanitizeCaptureDescriptions(entries) {
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (out.length >= MAX_CAPTURE_ENTRIES) break;
    if (!entry || typeof entry !== 'object') continue;
    const source = oneLine(entry.source, MAX_CAPTURE_SOURCE);
    const title = oneLine(entry.title, MAX_CAPTURE_TITLE);
    const text = oneLine(entry.text, MAX_CAPTURE_TEXT);
    if (!source || !title || !text) continue;
    out.push({ source, title, text });
  }
  return out;
}

/**
 * A registry of describers, one per source. Its own state, for a test or for
 * a capture that keeps a private set; the page uses the one below.
 * @returns {{register: (source: string, fn: Function) => () => void,
 *   collect: () => {source: string, title: string, text: string}[]}}
 */
export function createDescriberRegistry() {
  /** Source name -> describer, in registration order. */
  const describers = new Map();

  /**
   * @param {string} source The module's own name, e.g. `'ranch-maps'`.
   * @param {() => ({title: string, text: string}|object[]|null|undefined)} fn
   *   Answers what that module has on screen right now, synchronously.
   * @returns {() => void} Unregisters this describer, once; safe to call more
   *   than once, and it never removes a newer describer registered under the
   *   same source.
   */
  function register(source, fn) {
    const name = oneLine(source, MAX_CAPTURE_SOURCE);
    if (!name || typeof fn !== 'function') return () => {};
    // A second registration under one source replaces the first but keeps its
    // place, so the shown list stays in the order the modules joined.
    describers.set(name, fn);
    return () => {
      if (describers.get(name) === fn) describers.delete(name);
    };
  }

  /**
   * Ask every describer, in registration order, and answer the `shown` array.
   * A throwing describer, or one that answers a Promise, is skipped; the rest
   * still run, and the whole call never throws.
   * @returns {{source: string, title: string, text: string}[]}
   */
  function collect() {
    const raw = [];
    for (const [source, fn] of describers) {
      if (raw.length >= MAX_CAPTURE_ENTRIES) break;
      let result;
      try {
        result = fn();
      } catch {
        continue;
      }
      // Synchronous only: a Promise is skipped, not awaited.
      if (result && typeof result.then === 'function') continue;
      for (const entry of entriesOf(result)) {
        if (raw.length >= MAX_CAPTURE_ENTRIES) break;
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry.title !== 'string' || typeof entry.text !== 'string')
          continue;
        raw.push({ source, title: entry.title, text: entry.text });
      }
    }
    return sanitizeCaptureDescriptions(raw);
  }

  return { register, collect };
}

/** The page's registry: every attached module describes itself through it. */
const pageRegistry = createDescriberRegistry();

/**
 * Teach the capture what one module has on screen.
 * @param {string} source The module's own name (see `CAPTURE_SOURCE`).
 * @param {Function} fn See `createDescriberRegistry`.
 * @returns {() => void} Unregister: call from the module's detach.
 */
export const registerCaptureDescriber = pageRegistry.register;

/**
 * What every attached module says is on screen now (the context's `shown`).
 * @returns {{source: string, title: string, text: string}[]}
 */
export const collectCaptureDescriptions = pageRegistry.collect;
