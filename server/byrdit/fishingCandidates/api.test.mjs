// Byrd-IT fishing candidates: the middleware driven the way Vite drives it.
//
// These pin the server's contract and nothing else: /me answers one boolean to
// anybody the proxy identified; the points go to 'alice', 'byrdit' and
// 'carol' only; a caller outside the list, and an unproxied LAN caller naming
// itself, get a flat 403 with no points in the body; GET is the only method;
// an unknown path under the prefix is a 404; a foreign path is left to the
// next middleware.
//
// Every point in this file is an obvious placeholder (lat 1, lon 2). No real
// coordinates, no real boats, no real file: the store is injected.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createFishingCandidatesHandler,
  fishingCandidatesPlugins,
} from './api.js';

const PROXY = '10.0.0.9';
const LAN = '10.0.0.77';
const PREFIX = '/api/byrdit/fishing-candidates';
const ENV = {
  GEV_TRUSTED_PROXIES: PROXY,
  GEV_FISHING_USERS: 'alice,byrdit,carol',
  GEV_FISHING_CANDIDATES_FILE: '/nowhere/points.json',
};
const NO_PROXY_ENV = { GEV_FISHING_CANDIDATES_FILE: '/nowhere/points.json' };

// A fake store answer; `readCandidatesImpl` is injected so nothing reads disk.
const DATA = {
  enabled: true,
  points: [
    {
      id: 'fc_test_0001',
      lat: 1,
      lon: 2,
      boats: [{ name: 'Test Boat Alpha', mmsi: '000000000', days_seen: 3 }],
      distance_to_nearest_feature_ft: 100,
    },
  ],
};
const readCandidatesImpl = () => DATA;

/**
 * Isolated QA-viewers config for one test: a temp dir with one JSON file.
 * `names === null` leaves it absent. Always removed afterwards.
 */
async function withQaViewers(names, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fishing-api-qa-'));
  const file = path.join(dir, 'qa-viewers.json');
  if (names !== null) writeFileSync(file, JSON.stringify(names));
  try {
    return await fn({ file, env: { ...ENV, GEV_QA_VIEWERS_FILE: file } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fakeRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    end(text) {
      this.body = String(text ?? '');
      this.settle();
    },
  };
  res.settled = new Promise((resolve) => {
    res.settle = resolve;
  });
  return res;
}

/** One request through the handler; resolves with what the fake res captured. */
async function request(
  handler,
  { method = 'GET', url = `${PREFIX}/me`, user, peer = PROXY } = {},
) {
  const headers = { host: 'gev.example' };
  if (user !== undefined) headers['x-gev-user'] = user;
  const req = { method, url, headers, socket: { remoteAddress: peer } };
  const res = fakeRes();
  let next = false;
  handler(req, res, () => {
    next = true;
    res.settle();
  });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer for ${method} ${url}`)),
      5000,
    );
  });
  try {
    await Promise.race([res.settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try {
    json = res.body ? JSON.parse(res.body) : null;
  } catch {
    json = null;
  }
  return {
    status: res.statusCode,
    body: res.body,
    json,
    headers: res.headers,
    next,
  };
}

function handler(env = ENV) {
  return createFishingCandidatesHandler({ env, readCandidatesImpl });
}

test('me: alice, byrdit and carol are available, and nothing else is', async () => {
  for (const user of ['alice', 'byrdit', 'carol']) {
    const answer = await request(handler(), { user });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { available: true });
    assert.equal(answer.headers['cache-control'], 'no-store');
  }
  const other = await request(handler(), { user: 'mallory' });
  assert.equal(other.status, 200, '/me must not 403');
  assert.deepEqual(other.json, { available: false });
});

test('me: a direct LAN caller cannot buy in with a header', async () => {
  const answer = await request(handler(NO_PROXY_ENV), {
    user: 'alice',
    peer: LAN,
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, { available: false });
  // Nor can a trusted proxy's word for a peer that is not the proxy.
  const wrongPeer = await request(handler(), { user: 'alice', peer: LAN });
  assert.deepEqual(wrongPeer.json, { available: false });
  // No header at all.
  const anonymous = await request(handler(), {});
  assert.deepEqual(anonymous.json, { available: false });
});

test('me: reveals only the boolean', async () => {
  const answer = await request(handler(), { user: 'alice' });
  assert.deepEqual(Object.keys(answer.json), ['available']);
});

test('data: alice, byrdit and carol get the store answer verbatim', async () => {
  for (const user of ['alice', 'byrdit', 'carol']) {
    const answer = await request(handler(), { user, url: PREFIX });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, DATA);
    assert.equal(
      answer.headers['content-type'],
      'application/json; charset=utf-8',
    );
    assert.equal(answer.headers['cache-control'], 'no-store');
  }
});

test('data: the store is asked for the env files path, and re-asked per request', async () => {
  const seen = [];
  const h = createFishingCandidatesHandler({
    env: ENV,
    readCandidatesImpl: (options) => {
      seen.push(options);
      return { enabled: false, points: [] };
    },
  });
  assert.deepEqual((await request(h, { user: 'alice', url: PREFIX })).json, {
    enabled: false,
    points: [],
  });
  await request(h, { user: 'alice', url: PREFIX });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], { file: ENV.GEV_FISHING_CANDIDATES_FILE });
});

test('data: another login gets 403 and no points in the body', async () => {
  const answer = await request(handler(), { user: 'mallory', url: PREFIX });
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.json, {
    error: 'forbidden',
    message: 'Not available for this login',
  });
  assert.ok(!('points' in answer.json));
  // Not the caller's own name, not the allow-list, not a count.
  for (const name of ['mallory', 'alice', 'byrdit', 'carol', 'enabled']) {
    assert.ok(!answer.body.includes(name), `the 403 body mentioned ${name}`);
  }
});

test('an unset GEV_FISHING_USERS denies a non-owner login at the handler', async () => {
  // No allow-list setting at all, and no QA viewers file: the only login left
  // is the owner's own, so a non-owner gets nothing from either route.
  const env = {
    GEV_TRUSTED_PROXIES: PROXY,
    GEV_FISHING_CANDIDATES_FILE: '/nowhere/points.json',
    GEV_QA_VIEWERS_FILE: path.join(tmpdir(), 'no-such-qa-viewers.json'),
  };
  const h = createFishingCandidatesHandler({ env, readCandidatesImpl });
  for (const user of ['alice', 'carol']) {
    const me = await request(h, { user });
    assert.equal(me.status, 200, user);
    assert.deepEqual(me.json, { available: false }, user);
    const data = await request(h, { user, url: PREFIX });
    assert.equal(data.status, 403, user);
    assert.deepEqual(data.json, {
      error: 'forbidden',
      message: 'Not available for this login',
    });
    assert.ok(!('points' in data.json), user);
  }
  // The owner is unaffected by the missing setting.
  const owner = await request(h, { user: 'byrdit', url: PREFIX });
  assert.equal(owner.status, 200);
  assert.deepEqual(owner.json, DATA);
});

test('data: an unproxied LAN caller gets 403 even naming alice', async () => {
  const answer = await request(handler(NO_PROXY_ENV), {
    user: 'alice',
    url: PREFIX,
    peer: LAN,
  });
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.json, {
    error: 'forbidden',
    message: 'Not available for this login',
  });
  assert.ok(!answer.body.includes('fc_test_0001'));
});

test('data: GET only — HEAD, POST, PUT, DELETE are 405', async () => {
  for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) {
    const answer = await request(handler(), {
      method,
      user: 'alice',
      url: PREFIX,
    });
    assert.equal(answer.status, 405, `${method} should be refused`);
    assert.deepEqual(answer.json, {
      error: 'method',
      message: 'Method not allowed',
    });
    assert.ok(!('points' in answer.json));
  }
  // And so is a non-GET on /me.
  const me = await request(handler(), { method: 'POST', user: 'alice' });
  assert.equal(me.status, 405);
});

test('data: an unknown path under the prefix is 404', async () => {
  for (const url of [
    `${PREFIX}/points`,
    `${PREFIX}/me/extra`,
    `${PREFIX}//x`,
  ]) {
    const answer = await request(handler(), { user: 'alice', url });
    assert.equal(answer.status, 404, `${url} should be 404`);
    assert.deepEqual(answer.json, { error: 'not-found' });
  }
});

test('a foreign path is left entirely to the next middleware', async () => {
  for (const url of [
    '/api/byrdit/trips',
    '/api/byrdit/trips/me',
    '/',
    '/api/byrdit/fishing-candidatesX',
  ]) {
    const answer = await request(handler(), { user: 'alice', url });
    assert.equal(answer.next, true, `${url} should reach next()`);
    assert.equal(answer.body, '');
    assert.equal(answer.status, 0);
  }
});

test('a malformed target under the prefix is 400, not a crash', async () => {
  const answer = await request(handler(), {
    user: 'alice',
    url: `${PREFIX}/%`,
  });
  assert.equal(answer.status, 400);
  assert.deepEqual(answer.json, {
    error: 'bad-target',
    message: 'The request target is malformed',
  });
});

test('plugins: the same two-hook vite shape as the other byrdit APIs', () => {
  const plugins = fishingCandidatesPlugins({ env: ENV, readCandidatesImpl });
  assert.equal(plugins.length, 1);
  const [plugin] = plugins;
  assert.equal(plugin.name, 'byrdit-fishing-candidates');
  const used = [];
  const fakeServer = { middlewares: { use: (fn) => used.push(fn) } };
  plugin.configureServer(fakeServer);
  plugin.configurePreviewServer(fakeServer);
  assert.equal(used.length, 2);
  assert.equal(typeof used[0], 'function');
  assert.equal(used[0], used[1], 'one handler serves dev and preview');
});

// --- QA viewers: read access only, never a mutation -------------------------

test('qa: a trusted qa-agent gets /me true and the points, read-only', async () => {
  await withQaViewers(['qa-agent'], async ({ env }) => {
    const h = createFishingCandidatesHandler({ env, readCandidatesImpl });
    const me = await request(h, { user: 'qa-agent' });
    assert.equal(me.status, 200);
    assert.deepEqual(me.json, { available: true });

    const data = await request(h, { user: 'qa-agent', url: PREFIX });
    assert.equal(data.status, 200);
    assert.deepEqual(data.json, DATA);
    assert.equal(data.headers['cache-control'], 'no-store');
  });
});

test('qa: every layer mutation stays 405 for qa-agent, with no points', async () => {
  await withQaViewers(['qa-agent'], async ({ env }) => {
    const h = createFishingCandidatesHandler({ env, readCandidatesImpl });
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      const answer = await request(h, { method, user: 'qa-agent', url: PREFIX });
      assert.equal(answer.status, 405, `${method} must be refused`);
      assert.deepEqual(answer.json, {
        error: 'method',
        message: 'Method not allowed',
      });
      assert.ok(!('points' in answer.json));
    }
    const me = await request(h, {
      method: 'POST',
      user: 'qa-agent',
      url: `${PREFIX}/me`,
    });
    assert.equal(me.status, 405);
  });
});

test('qa: another login and an untrusted qa-agent remain denied', async () => {
  await withQaViewers(['qa-agent'], async ({ env }) => {
    const h = createFishingCandidatesHandler({ env, readCandidatesImpl });
    const other = await request(h, { user: 'mallory', url: PREFIX });
    assert.equal(other.status, 403);
    assert.ok(!('points' in other.json));

    const lan = await request(h, {
      user: 'qa-agent',
      url: PREFIX,
      peer: LAN,
    });
    assert.equal(lan.status, 403);
    assert.ok(!('points' in lan.json));

    const noHeader = await request(h, { url: PREFIX });
    assert.equal(noHeader.status, 403);
  });
});

test('qa: a missing viewers file keeps qa-agent denied (fail closed)', async () => {
  await withQaViewers(null, async ({ env }) => {
    const h = createFishingCandidatesHandler({ env, readCandidatesImpl });
    const me = await request(h, { user: 'qa-agent' });
    assert.deepEqual(me.json, { available: false });
    const data = await request(h, { user: 'qa-agent', url: PREFIX });
    assert.equal(data.status, 403);
    assert.ok(!('points' in data.json));
  });
});
