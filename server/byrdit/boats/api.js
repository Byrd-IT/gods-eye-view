// Byrd-IT: Vite plugin entry of the boat history API (/api/byrdit/boats,
// card t_18bdc983). The handler itself is in handler.js; this module only
// builds the default dependencies and registers the middleware.
//
// The two pure modules the panel owns — src/byrdit/boatHistory/spots.js
// (computeSpots, thinTrack) and directoryDoc.js (normalizeDirectoryDoc) — are
// shared with the browser and are loaded on the first request that needs them,
// not at import time. A checkout without them (the panel half is committed
// separately) still boots and still serves the boat list; only a /history or
// /directory/search request would then fail, and neither is served before the
// panel that calls it exists.

import { createBoatsHandler } from './handler.js';

/**
 * The browser-safe pure modules, by dynamic import so this module (and the
 * Vite config that imports it) loads without them.
 */
export async function loadBoatModules() {
  const [spots, directory] = await Promise.all([
    import('../../../src/byrdit/boatHistory/spots.js'),
    import('../../../src/byrdit/boatHistory/directoryDoc.js'),
  ]);
  return {
    computeSpots: spots.computeSpots,
    thinTrack: spots.thinTrack,
    normalizeDoc: directory.normalizeDirectoryDoc,
  };
}

export function boatsPlugins({ env = process.env, ...deps } = {}) {
  const handler = createBoatsHandler({
    env,
    loadModules: loadBoatModules,
    ...deps,
  });
  return [
    {
      name: 'byrdit-boats',
      configureServer(server) {
        server.middlewares.use(handler);
      },
      configurePreviewServer(server) {
        server.middlewares.use(handler);
      },
    },
  ];
}
