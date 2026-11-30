// Byrd-IT: Vite plugin entry of the AIS loiter-candidate API (card
// t_7224d971). The handler itself is in handler.js; this module only wires
// the middleware into the dev and preview servers, same shape as boats/trips.

import { createLoiterCandidatesHandler } from './handler.js';

export function loiterCandidatesPlugins({ env = process.env, ...deps } = {}) {
  const handler = createLoiterCandidatesHandler({ env, ...deps });
  return [
    {
      name: 'byrdit-loiter-candidates',
      configureServer(server) {
        server.middlewares.use(handler);
      },
      configurePreviewServer(server) {
        server.middlewares.use(handler);
      },
    },
  ];
}
