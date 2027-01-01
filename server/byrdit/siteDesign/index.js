// Byrd-IT site design: the Vite plugin and its runtime settings.
//
// GEV_BYRDIT_SITE_DESIGN=1 turns the feature on; anything else (unset, 0,
// true) leaves it exactly as if it did not exist: no routes, no page tag, no
// requests. The truthiness rule is the one server/byrdit/wayback/index.js
// uses, so a fleet's env files cannot enable one Byrd-IT panel and not the
// other.
//
// server/standalone/vite.config.js spreads siteDesignPlugins() into the plugin
// list; the handler is mounted for `vite dev` AND `vite preview`, because the
// preview server is what S3-S6 actually serve.

import { createStore } from '../planLibrary/store.js';
import {
  DESIGN_DIR_ENV,
  PLUGIN_NAME,
  createSiteDesignHandler,
  designRoot,
} from './api.js';
import { createBuildingsClient, buildingsBaseUrls } from './buildings.js';
import {
  CONFIG_DIR_ENV,
  createConfigReader,
  defaultConfigDir,
} from './config.js';

export const SITE_DESIGN_META_NAME = 'gev-site-design';
export { CONFIG_DIR_ENV, DESIGN_DIR_ENV, PLUGIN_NAME };

const flag = (value) => String(value ?? '').trim() === '1';

/** The feature flag: exactly `1`, after trimming (same rule as Wayback). */
export const siteDesignEnabled = (env = process.env) =>
  flag(env?.GEV_BYRDIT_SITE_DESIGN);

/**
 * Where the pieces read and write.
 * @param {Record<string, string|undefined>} [env]
 */
export function siteDesignSettingsFromEnv(env = process.env, { log } = {}) {
  return {
    root: designRoot(env),
    configDir: defaultConfigDir(env),
    buildingsUrls: buildingsBaseUrls(env, log ? { log } : {}),
  };
}

/**
 * The Vite plugins for this feature: [] unless GEV_BYRDIT_SITE_DESIGN=1.
 * @param {{ env?: Record<string, string|undefined>, store?: object,
 *   config?: object, buildings?: object, fetchImpl?: typeof fetch,
 *   log?: (...args: unknown[]) => void }} [options]
 */
export function siteDesignPlugins({ env = process.env, ...deps } = {}) {
  if (!siteDesignEnabled(env)) return [];
  const log = deps.log ?? ((...args) => console.warn(...args));
  const settings = siteDesignSettingsFromEnv(env, { log });
  const store = deps.store ?? createStore({ root: settings.root });
  const config =
    deps.config ??
    createConfigReader({ env, overrideDir: settings.configDir, log });
  const buildings =
    deps.buildings ??
    createBuildingsClient({
      baseUrls: settings.buildingsUrls,
      fetchImpl: deps.fetchImpl,
      log,
      // The tile caps and the pull budget are settings: each pull re-reads
      // them, so an owner's override applies without a restart.
      getLimits: async () => (await config.read()).settings.server,
    });
  const handler = createSiteDesignHandler({
    env,
    store,
    config,
    buildings,
    log,
  });

  return [
    {
      name: PLUGIN_NAME,
      configureServer(server) {
        server.middlewares.use(handler);
      },
      configurePreviewServer(server) {
        server.middlewares.use(handler);
      },
      // Dev serves the transformed index.html, so the panel's flag tag has to
      // come from here; under preview featureFlags.js rewrites the baked page
      // from the live env instead (and strips this one).
      transformIndexHtml() {
        return [
          {
            tag: 'meta',
            attrs: { name: SITE_DESIGN_META_NAME, content: '1' },
            injectTo: 'head',
          },
        ];
      },
    },
  ];
}
