// Byrd-IT site design: settings and the camera catalog, read per request.
//
// Two layers, exactly like the rest of the Byrd-IT panels:
//   config/byrdit/site-design/{settings,cameras}.json   the repo defaults
//   GEV_SITE_DESIGN_CONFIG_DIR (default ~/gev-data/site-design-config)
//                                                       optional override files
//
// There is no restart to pick an override up: every GET /config re-reads both
// files, so an owner can fix a wall height or add a camera model and the next
// page load has it. An override that does not validate is IGNORED as a whole
// (the repo default stands), reported to the caller as a generic warning and
// logged by name only — an override can be a customer's file, so neither its
// contents nor its path ever leave the server.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mergeSettings,
  validateCatalog,
  validateSettings,
} from '../../../src/byrdit/siteDesign/catalog.js';

/** Directory an owner may drop settings.json / cameras.json into. */
export const CONFIG_DIR_ENV = 'GEV_SITE_DESIGN_CONFIG_DIR';
/** The repo's own defaults (this module lives in server/byrdit/siteDesign/). */
export const REPO_CONFIG_DIR = path.resolve(
  fileURLToPath(
    new URL('../../../config/byrdit/site-design/', import.meta.url),
  ),
);
/** Warning text; deliberately says nothing about the file or what was in it. */
export const SETTINGS_WARNING = 'settings override ignored';
export const CAMERAS_WARNING = 'camera override ignored';

/** The defaults are the only config that must be valid: without them there is no panel. */
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'config-unavailable';
  }
}

/**
 * The override directory: an absolute GEV_SITE_DESIGN_CONFIG_DIR, else the
 * home default. A relative value is refused (it would resolve against the
 * process's cwd, which is not a stable answer across `vite` invocations).
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
export function defaultConfigDir(env = process.env) {
  const set = String(env?.[CONFIG_DIR_ENV] ?? '').trim();
  return set && path.isAbsolute(set)
    ? set
    : path.join(homedir(), 'gev-data', 'site-design-config');
}

/**
 * One override file: 'missing' (nothing to do), 'bad' (unreadable or not
 * JSON: ignored) or its parsed value.
 * @param {string} file
 * @returns {Promise<{ status: 'missing'|'bad'|'ok', value?: unknown }>}
 */
async function readJson(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'bad' };
  }
  try {
    return { status: 'ok', value: JSON.parse(text) };
  } catch {
    return { status: 'bad' };
  }
}

/**
 * The models list an override asks for: by id, a listed model REPLACES the
 * default with that id (whole model, never a field patch: half a camera spec
 * is worse than the published one) and an unknown id is appended, so a new
 * camera can be added without touching the repo.
 * @param {{ version?: number, models?: Array<object> }} base validated catalog
 * @param {unknown} override raw override file
 * @returns {{ version?: number, models: Array<object> }}
 */
export function mergeCameraModels(base, override) {
  const models = Array.isArray(override?.models)
    ? override.models
    : Array.isArray(override)
      ? override
      : null;
  if (!models) throw new Error('cameras override has no models list');
  const merged = (base?.models ?? []).map((model) => ({ ...model }));
  const index = new Map(merged.map((model, i) => [model.id, i]));
  for (const model of models) {
    if (!model || typeof model !== 'object' || typeof model.id !== 'string') {
      throw new Error('cameras override has a model without an id');
    }
    const at = index.get(model.id);
    if (at === undefined) {
      index.set(model.id, merged.length);
      merged.push({ ...model });
    } else {
      merged[at] = { ...model };
    }
  }
  return {
    ...base,
    ...(override?.version ? { version: override.version } : {}),
    models: merged,
  };
}

/**
 * @param {{ env?: Record<string, string|undefined>, overrideDir?: string,
 *   defaultsDir?: string, log?: (...args: unknown[]) => void }} [deps]
 * @returns {{ read: () => Promise<{ settings: object, cameras: object, warnings: string[] }> }}
 */
export function createConfigReader({
  env = process.env,
  overrideDir = defaultConfigDir(env),
  defaultsDir = REPO_CONFIG_DIR,
  log = (...args) => console.warn(...args),
} = {}) {
  async function readDefaults() {
    const settingsFile = await readJson(
      path.join(defaultsDir, 'settings.json'),
    );
    const camerasFile = await readJson(path.join(defaultsDir, 'cameras.json'));
    if (settingsFile.status !== 'ok' || camerasFile.status !== 'ok') {
      throw new ConfigError(
        'the site design defaults are missing or unreadable',
      );
    }
    try {
      return {
        settings: validateSettings(settingsFile.value),
        cameras: validateCatalog(camerasFile.value),
      };
    } catch {
      // Naming the key would name our own file's shape to every caller; the
      // deploy log gets the detail from the startup check, not from a request.
      throw new ConfigError('the site design defaults do not validate');
    }
  }

  return {
    async read() {
      const base = await readDefaults();
      const warnings = [];
      let { settings, cameras } = base;

      const settingsFile = await readJson(
        path.join(overrideDir, 'settings.json'),
      );
      if (settingsFile.status === 'bad') {
        warnings.push(SETTINGS_WARNING);
        log('[site-design] settings override ignored: unreadable or not JSON');
      } else if (settingsFile.status === 'ok') {
        try {
          settings = validateSettings(
            mergeSettings(base.settings, settingsFile.value),
          );
        } catch {
          warnings.push(SETTINGS_WARNING);
          log('[site-design] settings override ignored: does not validate');
        }
      }

      const camerasFile = await readJson(
        path.join(overrideDir, 'cameras.json'),
      );
      if (camerasFile.status === 'bad') {
        warnings.push(CAMERAS_WARNING);
        log('[site-design] camera override ignored: unreadable or not JSON');
      } else if (camerasFile.status === 'ok') {
        try {
          cameras = validateCatalog(
            mergeCameraModels(base.cameras, camerasFile.value),
          );
        } catch {
          warnings.push(CAMERAS_WARNING);
          log('[site-design] camera override ignored: does not validate');
        }
      }

      return { settings, cameras, warnings };
    },
  };
}
