import test from 'node:test';
import assert from 'node:assert/strict';
import { apiNotFoundPlugin } from '../../server/standalone/api-not-found.js';
import { initKeySetup } from '../keySetup.js';
import { createPinia } from 'pinia';
import { useProviderSettingsStore } from '../ui/stores/providerSettings.js';

function request(hook, url, method = 'GET') {
  let handler;
  apiNotFoundPlugin()[hook]({ middlewares: { use: (_path, fn) => { handler = fn; } } });
  const response = {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; },
  };
  handler({ url, method }, response);
  return response;
}

test('preview setup status is silently unavailable without enabling key writes', () => {
  for (const method of ['GET', 'HEAD']) {
    const result = request('configurePreviewServer', '/setup/status?probe=1', method);
    assert.equal(result.status, 204);
    assert.equal(result.body, '');
    assert.equal(result.headers['Cache-Control'], 'no-store');
  }
  for (const [url, method] of [['/setup/keys', 'POST'], ['/setup/status', 'POST'], ['/setup/status/extra', 'GET']]) {
    assert.equal(request('configurePreviewServer', url, method).status, 404);
  }
  assert.equal(request('configureServer', '/setup/status').status, 404);
});

test('the setup UI hides itself when preview returns 204', async () => {
  const store = useProviderSettingsStore(createPinia());
  let jsonCalls = 0;
  const response = new Response(null, { status: 204 });
  response.json = async () => {
    jsonCalls += 1;
    throw new SyntaxError('empty response');
  };
  const result = await initKeySetup({
    documentRef: { getElementById: () => ({ dataset: {} }) },
    store,
    fetchImpl: async () => response,
  });
  assert.equal(jsonCalls, 0);
  assert.equal(result, null);
  assert.equal(store.view.available, false);
  assert.equal(store.controls, null);
});
