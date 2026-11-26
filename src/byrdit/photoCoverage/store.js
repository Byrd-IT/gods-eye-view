import { coverageCounts } from './coverageCore.js';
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
export function createCoverageStore({ fetchImpl = globalThis.fetch } = {}) {
  let state = null,
    generation = 0;
  async function json(path, options) {
    try {
      const r = await fetchImpl(`${PREFIX}/${path}`, options);
      if (!r.ok) throw new Error('request failed');
      return await r.json();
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
     * Both map kinds from ONE listing request: the COLMAP builds and the splat
     * cameras the server mapped to a splat overlay layer. A listing without
     * `splats` (a host with no splat cameras manifest) yields an empty list.
     */
    async listMaps() {
      const doc = await json('models');
      const builds = Array.isArray(doc?.builds) ? doc.builds : [];
      const splats = Array.isArray(doc?.splats) ? doc.splats : [];
      return {
        builds: builds.map(cleanBuild).filter(Boolean),
        splats: cleanSplats(splats),
      };
    },
    async load(model) {
      if (!isModelId(model)) throw new Error('Unknown coverage model');
      const g = ++generation;
      state = null;
      const [meta, pd, cells] = await Promise.all(
        ['model.json', 'photos.json', 'cells.json'].map((file) =>
          json(`${model}/${file}`),
        ),
      );
      if (g !== generation) return null;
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
