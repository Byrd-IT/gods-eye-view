import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SITE_DESIGN_BASE,
  SiteDesignError,
  createSiteDesignClient,
} from './client.js';

/** A fetch stand-in that keeps its calls and answers a canned reply. */
function fakeFetch(reply) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, ...init });
    const answer = typeof reply === 'function' ? reply(url, init) : reply;
    if (answer instanceof Error) throw answer;
    const { status = 200, body = {} } = answer ?? {};
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    };
  };
  return { calls, fetchImpl };
}

test('config reads the settings and catalog without a body', async () => {
  const { calls, fetchImpl } = fakeFetch({
    body: { settings: { units: 'ft' }, cameras: { models: [] } },
  });
  const client = createSiteDesignClient({ fetchImpl });
  const config = await client.config();
  assert.equal(config.settings.units, 'ft');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${SITE_DESIGN_BASE}/config`);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].credentials, 'same-origin');
  assert.equal(calls[0].headers['x-requested-with'], 'gev');
  assert.equal(calls[0].body, undefined);
});

test('create posts the name and design as JSON, save leaves the name alone', async () => {
  const { calls, fetchImpl } = fakeFetch({
    status: 201,
    body: { meta: { id: 'd1' } },
  });
  const client = createSiteDesignClient({ fetchImpl });
  const created = await client.create('Shop', { schema: 1, cameras: [] });
  assert.equal(created.meta.id, 'd1');
  assert.deepEqual(JSON.parse(calls[0].body), {
    name: 'Shop',
    design: { schema: 1, cameras: [] },
  });
  assert.equal(calls[0].headers['content-type'], 'application/json');

  await client.save('d1', { schema: 1 }, 'New name');
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].url, `${SITE_DESIGN_BASE}/designs/d1`);
  assert.deepEqual(JSON.parse(calls[1].body), {
    name: 'New name',
    design: { schema: 1 },
  });

  await client.save('d1', { schema: 1 });
  assert.deepEqual(JSON.parse(calls[2].body), { design: { schema: 1 } });
});

test('a design id is escaped, and list, me, open and remove hit their routes', async () => {
  const { calls, fetchImpl } = fakeFetch({ body: {} });
  const client = createSiteDesignClient({ fetchImpl });
  await client.list();
  await client.me();
  await client.open('a/b');
  await client.remove('a b');
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url.slice(SITE_DESIGN_BASE.length)}`),
    ['GET /designs', 'GET /me', 'GET /designs/a%2Fb', 'DELETE /designs/a%20b'],
  );
});

test('buildings asks for the box it is given, in west/south/east/north order', async () => {
  const { calls, fetchImpl } = fakeFetch({
    body: { buildings: [], truncated: false },
  });
  const client = createSiteDesignClient({ fetchImpl });
  await client.buildings({
    west: -97.8,
    south: 30.2,
    east: -97.7,
    north: 30.3,
  });
  assert.equal(
    calls[0].url,
    `${SITE_DESIGN_BASE}/buildings?west=-97.8&south=30.2&east=-97.7&north=30.3`,
  );
});

test('a server error carries its code, status and message', async () => {
  const { fetchImpl } = fakeFetch({
    status: 401,
    body: { error: 'no-identity', message: 'Sign in through the proxy' },
  });
  const client = createSiteDesignClient({ fetchImpl });
  await assert.rejects(client.list(), (err) => {
    assert.ok(err instanceof SiteDesignError);
    assert.equal(err.name, 'SiteDesignError');
    assert.equal(err.code, 'no-identity');
    assert.equal(err.status, 401);
    assert.equal(err.message, 'Sign in through the proxy');
    return true;
  });
});

test('a body that is not JSON still names the status, and a dead network is offline', async () => {
  const html = {
    calls: [],
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      json: async () => Promise.reject(new Error('nope')),
    }),
  };
  const client = createSiteDesignClient({ fetchImpl: html.fetchImpl });
  await assert.rejects(client.config(), (err) => {
    assert.equal(err.code, 'error');
    assert.equal(err.status, 503);
    return true;
  });
  const offline = createSiteDesignClient({
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  await assert.rejects(offline.config(), (err) => {
    assert.equal(err.code, 'offline');
    assert.equal(err.status, 0);
    return true;
  });
  const none = createSiteDesignClient({ fetchImpl: null });
  await assert.rejects(none.config(), (err) => {
    assert.equal(err.code, 'offline');
    return true;
  });
});
