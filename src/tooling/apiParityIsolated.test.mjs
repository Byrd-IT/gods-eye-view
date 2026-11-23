import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inventoryText,
  compare,
  validateBase,
  probe,
  inventoryBrowser,
} from '../../scripts/api-parity-isolated.mjs';

test('inventory source candidates and browser GETs without leaking queries', () => {
  const source = inventoryText(
    "fetch('/api/rail/feeds'); fetch(`/api/rail/${id}?token=secret`);",
    'src/a.js',
  );
  assert(source.some((x) => x.path === '/api/rail/feeds'));
  assert(source.some((x) => x.skipped));
  const browser = inventoryBrowser([
    { method: 'GET', url: 'http://localhost/api/firms?key=secret' },
    { method: 'POST', url: '/api/mutate' },
  ]);
  assert.equal(browser.length, 1);
  assert(!JSON.stringify(browser).includes('secret'));
});

test('compare status headers and top-level array lengths at 10 percent', () => {
  const a = {
    status: 200,
    contentType: 'application/json',
    bridge: 'a',
    reason: 'ok',
    body: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  };
  assert.equal(compare(a, { ...a, body: Array(9).fill(1) }).length, 0);
  assert(
    compare(a, {
      ...a,
      status: 201,
      bridge: 'b',
      reason: 'bad',
      body: Array(8).fill(1),
    }).length >= 4,
  );
});

test('reject unsafe bases and skip unknown route before invoking fetch', async () => {
  assert.throws(() => validateBase('http://127.0.0.1:4194/#secret'));
  assert.throws(() => validateBase('http://localhost:4194'));
  let calls = 0;
  const result = await probe(
    'http://127.0.0.1:4194',
    '/api/celestrak/active',
    async () => {
      calls++;
    },
  );
  assert(result.skipped);
  assert.equal(calls, 0);
});

test('reviewed probe compares sanitized metadata and failed requests are incomplete', async () => {
  const mock = async () =>
    new Response(JSON.stringify({ token: 'secret', items: [1, 2] }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-feed-bridge': 'private-bridge',
        'x-feed-reason': 'private-reason',
      },
    });
  const response = await probe(
    'http://127.0.0.1:4194',
    '/api/rail/feeds',
    mock,
  );
  assert.equal(response.status, 200);
  assert(!response.bridge.includes('private'));
  assert.deepEqual(compare(response, response), []);
  assert(
    compare({ error: 'request-failed' }, { error: 'request-failed' }).includes(
      'incomplete comparison',
    ),
  );
});
