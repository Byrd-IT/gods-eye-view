import { coverageCounts } from './coverageCore.js';
import { expandCompact } from './compactCodec.js';
import { defaultArea, rankGaps } from './gaps.js';

const PREFIX = '/api/byrdit/coverage';
// The static ids and every listed build/splat model id resolve the same way;
// the server is what enforces membership of the discovered ones.
const MODEL = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const BUILD_ID = /^cm_s[0-9]{1,2}_[0-9a-f]{10}$/;
const SPLAT_LAYER_ID = /^odm-[a-z0-9][a-z0-9-]{0,100}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/;
/**
 * A build id keeps its strict cm_ shape: the wide model pattern would
 * otherwise accept `cm_s5_0123456789a`, which is not a build.
 * @param {unknown} id
 */
export function isModelId(id) {
  if (typeof id !== 'string' || !MODEL.test(id)) return false;
  return id.startsWith('cm_') ? BUILD_ID.test(id) : true;
}
function cleanBuild(b) {
  if (!b || typeof b !== 'object') return null;
  if (typeof b.id !== 'string' || !BUILD_ID.test(b.id)) return null;
  if (
    typeof b.label !== 'string' ||
    b.label.length < 1 ||
    b.label.length > 160 ||
    CONTROL.test(b.label)
  )
    return null;
  if (!Number.isSafeInteger(b.photos) || b.photos < 0) return null;
  return {
    id: b.id,
    label: b.label,
    photos: b.photos,
    placed: b.placed,
    host: b.host,
    finished: b.finished,
    parts: b.parts,
  };
}
const SET_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
/**
 * A splat camera row as the server lists it: an overlay layer id mapped to the
 * coverage model that holds that splat's cameras.
 * @param {any} s
 */
function cleanSplat(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  if (typeof s.layer !== 'string' || !SPLAT_LAYER_ID.test(s.layer)) return null;
  if (!isModelId(s.model)) return null;
  if (
    typeof s.label !== 'string' ||
    s.label.length < 1 ||
    s.label.length > 160 ||
    CONTROL.test(s.label)
  )
    return null;
  if (!Number.isSafeInteger(s.photos) || s.photos < 0 || s.photos > 10_000_000)
    return null;
  return { layer: s.layer, model: s.model, label: s.label, photos: s.photos };
}
function cleanSplats(rows) {
  const out = [];
  const seen = new Set();
  for (const raw of rows) {
    const s = cleanSplat(raw);
    if (!s || seen.has(s.layer)) continue;
    seen.add(s.layer);
    out.push(s);
  }
  return out;
}
// A published ranch map version name (and its parent), as the server checks it.
const RANCH_VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const RANCH_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RANCH_DAYS_MAX = 1_000_000;
const RANCH_MAX = 200;
/** Longest unavailable reason a tooltip shows (the server's cap, too). */
const RANCH_REASON_MAX = 200;
/**
 * A publisher's "unavailable" reason, sanitized again here so a listing from
 * an untrusted path cannot inject control characters into the DOM.
 * @param {unknown} value
 * @returns {string|null}
 */
function cleanReason(value) {
  if (typeof value !== 'string') return null;
  const clean = value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (clean.length <= RANCH_REASON_MAX) return clean;
  return `${clean.slice(0, RANCH_REASON_MAX - 1).trimEnd()}…`;
}
function cleanRanchVersion(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const int = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
  if (typeof v.version !== 'string' || !RANCH_VERSION_ID.test(v.version))
    return null;
  if (typeof v.current !== 'boolean') return null;
  if (!int(v.photos, 0, 10_000_000)) return null;
  const parent =
    typeof v.parent === 'string' && RANCH_VERSION_ID.test(v.parent)
      ? v.parent
      : null;
  let published = null;
  if (v.published !== null && v.published !== undefined) {
    if (
      typeof v.published !== 'string' ||
      v.published.length > 40 ||
      Number.isNaN(Date.parse(v.published))
    )
      return null;
    published = v.published;
  }
  const date = (value) => {
    if (value === null || value === undefined) return null;
    return typeof value === 'string' && RANCH_DATE.test(value)
      ? value
      : undefined;
  };
  const first = date(v.capture_first);
  const last = date(v.capture_last);
  if (first === undefined || last === undefined) return null;
  if (!int(v.capture_days, 0, RANCH_DAYS_MAX)) return null;
  const build =
    typeof v.build === 'string' && BUILD_ID.test(v.build) ? v.build : null;
  return {
    version: v.version,
    current: v.current,
    photos: v.photos,
    parent,
    published,
    capture_first: first,
    capture_last: last,
    capture_days: v.capture_days,
    build,
  };
}
/**
 * The `ranchMaps` block of a listing, validated exactly like the server does:
 * only the first row flagged `current` may be current, and only when the
 * block's `current` names it. Anything unusable is null.
 * @param {any} block
 */
function cleanRanchMaps(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  if (!Array.isArray(block.versions)) return null;
  const versions = [];
  const seen = new Set();
  for (const raw of block.versions.slice(0, RANCH_MAX)) {
    const v = cleanRanchVersion(raw);
    if (!v || seen.has(v.version)) continue;
    seen.add(v.version);
    versions.push(v);
  }
  if (!versions.length) return null;
  let current =
    typeof block.current === 'string' && RANCH_VERSION_ID.test(block.current)
      ? block.current
      : null;
  let claimed = false;
  for (const v of versions) {
    if (!v.current) continue;
    if (!claimed && current !== null && v.version === current) {
      claimed = true;
      continue;
    }
    v.current = false;
  }
  if (!claimed) current = null;
  // Additive, like the server: version -> sanitized reason, only for listed
  // versions, and the key is absent when there is nothing to say so a listing
  // from before the manifest carried it keeps the same shape.
  const unavailable = {};
  const rawUnavailable = block.unavailable_versions;
  if (
    rawUnavailable &&
    typeof rawUnavailable === 'object' &&
    !Array.isArray(rawUnavailable)
  ) {
    for (const [version, value] of Object.entries(rawUnavailable)) {
      if (!seen.has(version)) continue;
      const reason = cleanReason(value);
      if (reason) unavailable[version] = reason;
    }
  }
  return {
    current,
    versions,
    ...(Object.keys(unavailable).length
      ? { unavailable_versions: unavailable }
      : {}),
  };
}
/**
 * The two NAS failures the owner is told about by name. Every other failure
 * (another server code, a network error, a body that is not JSON) keeps the
 * one generic message. The server's own `message` is never displayed: the
 * browser owns the wording of every message it shows.
 */
// ---- compact overlay documents (see tools/cov_nas_publish.py) --------------
// The decoder lives in compactCodec.js because the server's keep-set reader
// needs the same bounds and the same expansion.
export { expandCompact };

const NAS_MESSAGES = Object.freeze({
  'nas-missing': 'Map data is not on the NAS yet',
  'nas-unreachable': 'Map storage is not reachable',
});
/** The fixed error for a NAS code, tagged so the panel can name it. */
function nasError(code) {
  const error = new Error(NAS_MESSAGES[code]);
  error.code = code;
  return error;
}
export function createCoverageStore({ fetchImpl = globalThis.fetch } = {}) {
  let state = null,
    generation = 0;
  async function json(path, options) {
    let response;
    try {
      response = await fetchImpl(`${PREFIX}/${path}`, options);
    } catch {
      throw new Error('Coverage service unavailable');
    }
    if (!response.ok) {
      // A non-ok answer may name a fixed code. Only the two NAS codes change
      // the message; the body is parsed best-effort, and anything unusable
      // (no json(), a body that is not JSON, an unknown code) falls through
      // to the generic text.
      let code = null;
      try {
        const body = await response.json();
        code = typeof body?.error === 'string' ? body.error : null;
      } catch {
        code = null;
      }
      throw code !== null && Object.hasOwn(NAS_MESSAGES, code)
        ? nasError(code)
        : new Error('Coverage service unavailable');
    }
    try {
      return await response.json();
    } catch {
      throw new Error('Coverage service unavailable');
    }
  }
  const snapshot = () => {
    if (!state) return null;
    const counts = coverageCounts(state.cells, state.photos, state.discarded);
    return {
      ...state,
      discarded: new Set(state.discarded),
      counts,
      gaps: rankGaps(state.cells, state.mask, counts),
    };
  };
  return {
    snapshot,
    async listBuilds() {
      const doc = await json('models');
      const rows = Array.isArray(doc?.builds) ? doc.builds : [];
      return rows.map(cleanBuild).filter(Boolean);
    },
    /**
     * Both map kinds from ONE listing request: the COLMAP builds, the splat
     * cameras the server mapped to a splat overlay layer, and the published
     * ranch map versions (`ranchMaps`, null when the server has none).
     * A listing without `splats` (a host with no splat cameras manifest) yields
     * an empty list.
     */
    async listMaps() {
      const doc = await json('models');
      const builds = Array.isArray(doc?.builds) ? doc.builds : [];
      const splats = Array.isArray(doc?.splats) ? doc.splats : [];
      return {
        builds: builds.map(cleanBuild).filter(Boolean),
        splats: cleanSplats(splats),
        ranchMaps: cleanRanchMaps(doc?.ranchMaps),
      };
    },
    async load(model) {
      if (!isModelId(model)) throw new Error('Unknown coverage model');
      const g = ++generation;
      state = null;
      // A compact sidecar is expanded back to the raw document here; a legacy
      // raw file passes through untouched. Both cost what the document costs.
      const fetchDoc = (file, compact) =>
        json(
          `${model}/${file}`,
          compact ? { headers: { 'x-gev-cov-compact': '1' } } : undefined,
        );
      const expandDoc = async (file, kind, doc) => {
        try {
          return expandCompact(doc, kind);
        } catch {
          // An envelope this client cannot expand is not a reason to lose the
          // map: ask again without the opt-in and use the untouched plain
          // document, exactly as a legacy client would. A plain document is
          // never expanded, so this second call cannot throw for that reason.
          const plain = await fetchDoc(file, false);
          if (g !== generation) return null;
          return expandCompact(plain, kind);
        }
      };
      const [meta, pdDoc, cellsDoc] = await Promise.all([
        fetchDoc('model.json', false),
        fetchDoc('photos.json', true),
        fetchDoc('cells.json', true),
      ]);
      if (g !== generation) return null;
      const pd = await expandDoc('photos.json', 'photos', pdDoc);
      if (!pd) return null;
      const cells = await expandDoc('cells.json', 'cells', cellsDoc);
      if (!cells) return null;
      if (meta.id !== model || pd.model !== model || cells.model !== model)
        throw new Error('Mismatched coverage model');
      coverageCounts(cells, pd.photos);
      state = {
        model,
        meta,
        photos: pd.photos,
        cells,
        mask: defaultArea(cells, pd.photos),
        discarded: new Set(),
        history: [],
      };
      return snapshot();
    },
    clear() {
      generation++;
      state = null;
    },
    setKept(names, kept) {
      if (!state || !Array.isArray(names)) throw new Error('No coverage model');
      const known = new Set(
        state.photos.filter((p) => p.placed).map((p) => p.name),
      );
      if (names.some((n) => !known.has(n))) throw new Error('Unknown photo');
      state.history.push(new Set(state.discarded));
      for (const name of names)
        if (kept) state.discarded.delete(name);
        else state.discarded.add(name);
      return snapshot();
    },
    undo() {
      if (state?.history.length) state.discarded = state.history.pop();
      return snapshot();
    },
    async listSets() {
      if (!state) throw new Error('No coverage model');
      return json(`${state.model}/keepsets.json`);
    },
    async loadSet(file) {
      if (!state || !SET_FILE.test(file)) throw new Error('Invalid keep set');
      const s = state,
        doc = await json(`${s.model}/keepsets/${file}.json`);
      if (state !== s) return null;
      const known = new Set(
        s.photos.filter((p) => p.placed).map((p) => p.name),
      );
      if (
        doc.model !== s.model ||
        !Array.isArray(doc.discard) ||
        doc.discard.some((n) => !known.has(n))
      )
        throw new Error('Invalid keep set');
      s.history.push(new Set(s.discarded));
      s.discarded = new Set(doc.discard);
      return snapshot();
    },
    async save(name, note = '') {
      if (!state) throw new Error('No coverage model');
      const s = state;
      return json(`${s.model}/keepsets`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-requested-with': 'gev',
        },
        body: JSON.stringify({ name, note, discard: [...s.discarded] }),
      });
    },
  };
}
