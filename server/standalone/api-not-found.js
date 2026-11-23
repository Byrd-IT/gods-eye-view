/** Finish unmatched API requests before Vite's HTML fallback. Install last. */
export function apiNotFoundPlugin() {
  const install = (server, preview = false) => {
    server.middlewares.use('/api', (req, res) => {
      // Credential editing is deliberately absent in preview. Avoid a noisy
      // 404 for the UI's availability probe without exposing a write route.
      if (
        preview &&
        (req.method === 'GET' || req.method === 'HEAD') &&
        String(req.url || '').split('?')[0] === '/setup/status'
      ) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      res.writeHead(404, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ error: 'Unknown API route' }));
    });
  };
  return {
    name: 'api-not-found',
    configureServer: install,
    configurePreviewServer: (server) => install(server, true),
  };
}
