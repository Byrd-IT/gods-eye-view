import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_PREFIX,
  SplatAreasError,
  createSplatAreasClient,
} from './client.js';

const ID = 'sa_0123456789abcdef';

function fakeFetch(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return typeof reply === 'function' ? reply(url, init) : reply;
  };
  return { calls, fetchImpl };
}
const json = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test('me: signed in and not signed in', async () => {
  let f = fakeFetch(json(200, { areas: true, user: 'byrdit', admin: true }));
  let c = createSplatAreasClient({ fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.me(), { areas: true, user: 'byrdit', admin: true });
  assert.equal(f.calls[0].url, `${API_PREFIX}/me`);
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.headers['x-requested-with'], undefined);
  f = fakeFetch(json(200, { areas: false }));
  c = createSplatAreasClient({ fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.me(), { areas: false });
});

test('writes carry the CSRF header and a JSON body; ids are checked', async () => {
  const f = fakeFetch((url, init) =>
    init.method === 'DELETE'
      ? json(200, { deleted: true, id: ID })
      : json(init.method === 'POST' ? 201 : 200, { area: { id: ID } }),
  );
  const c = createSplatAreasClient({ fetchImpl: f.fetchImpl });
  const shape = { kind: 'box', ring: [] };
  assert.deepEqual(await c.create({ name: 'A', shape }), { id: ID });
  assert.equal(f.calls[0].url, API_PREFIX);
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.headers['x-requested-with'], 'gev');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { name: 'A', shape });
  await c.update(ID, { name: 'B' });
  assert.equal(f.calls[1].url, `${API_PREFIX}/${ID}`);
  assert.equal(f.calls[1].init.method, 'PATCH');
  assert.equal(await c.remove(ID), true);
  assert.equal(f.calls[2].init.method, 'DELETE');
  assert.equal(f.calls[2].init.body, undefined);
  await assert.rejects(c.update('../etc', {}), { code: 'not-found' });
  await assert.rejects(c.remove(`${ID}/x`), { code: 'not-found' });
  assert.equal(f.calls.length, 3);
});

test('list returns [] for a reply without an array', async () => {
  const c = createSplatAreasClient({
    fetchImpl: fakeFetch(json(200, { areas: 'x' })).fetchImpl,
  });
  assert.deepEqual(await c.list(), []);
});

test('errors carry only a short code, never the reply text', async () => {
  const secret = 'Bearer sk-SYNTHETIC-TOKEN-ABC123 https://u:p@host/x';
  const c = createSplatAreasClient({
    fetchImpl: fakeFetch(json(403, { error: 'forbidden', message: secret }))
      .fetchImpl,
  });
  const error = await c.list().catch((e) => e);
  assert(error instanceof SplatAreasError);
  assert.equal(error.code, 'forbidden');
  assert.equal(error.status, 403);
  const text = `${error.message} ${error.stack} ${JSON.stringify(error)}`;
  assert(!text.includes('SYNTHETIC'));
  // A code that is not a plain short word is not passed through.
  const odd = createSplatAreasClient({
    fetchImpl: fakeFetch(json(500, { error: secret })).fetchImpl,
  });
  const e2 = await odd.list().catch((e) => e);
  assert.equal(e2.code, 'http');
  assert(!`${e2.message}${JSON.stringify(e2)}`.includes('SYNTHETIC'));
});

test('network failure, bad JSON, missing fetch', async () => {
  const down = createSplatAreasClient({
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED https://u:secret@host');
    },
  });
  const e = await down.me().catch((x) => x);
  assert.equal(e.code, 'offline');
  assert(!e.message.includes('secret'));
  const garbage = createSplatAreasClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('bad');
      },
    }),
  });
  assert.equal((await garbage.list().catch((x) => x)).code, 'bad-reply');
  const none = createSplatAreasClient({ fetchImpl: null });
  assert.equal((await none.me().catch((x) => x)).code, 'offline');
});
