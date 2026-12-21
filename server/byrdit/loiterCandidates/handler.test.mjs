import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLoiterCandidatesHandler } from './handler.js';
import { atomicWriteJson, loadCandidates } from './store.js';

const PROXY_IP = '10.250.0.103';

function makeReq({ url = '/api/byrdit/loiter-candidates', method = 'GET', headers = {} } = {}) {
  return {
    url,
    method,
    headers,
    socket: { remoteAddress: headers.__peer ?? PROXY_IP },
  };
}

function captured() {
  const res = {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(text) {
      this.body = text;
    },
  };
  return res;
}

function env(extra = {}) {
  return { GEV_TRUSTED_PROXIES: PROXY_IP, ...extra };
}

/** Isolated QA-viewers config; `names === null` leaves the file absent. */
async function withQaViewers(names, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loiter-handler-qa-'));
  const file = path.join(dir, 'qa-viewers.json');
  if (names !== null) writeFileSync(file, JSON.stringify(names));
  try {
    return await fn({ file, env: env({ GEV_QA_VIEWERS_FILE: file }) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withTempRoot(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loiter-handler-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('byrdit (Brandon) and alice both get the data; a third login gets next() with no answer at all', () => {
  withTempRoot((root) => {
    atomicWriteJson(path.join(root, 'al.json'), {
      points: [{ id: 'al.json#0', lat: 30.1, lon: -87.5, label: 'Loiter point' }],
      scope: 'AL',
      method: 'm',
      generatedFrom: 'al.json',
    });
    const load = () => loadCandidates(root);
    // The default is the owner's login alone; the second login in this case's
    // title comes from the private-settings override, exactly as production
    // would supply it.
    const handler = createLoiterCandidatesHandler({
      env: env({ GEV_LOITER_USERS: 'byrdit,alice' }),
      load,
    });

    for (const user of ['byrdit', 'alice']) {
      let nextCalled = false;
      const res = captured();
      handler(makeReq({ headers: { 'x-gev-user': user } }), res, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, false, `${user} must get a direct answer`);
      assert.equal(res.statusCode, 200);
      const body = JSON.parse(res.body);
      assert.equal(body.points.length, 1);
      assert.ok(Array.isArray(body.caveats) && body.caveats.length >= 4);
    }

    let nextCalled = false;
    const resOther = captured();
    handler(makeReq({ headers: { 'x-gev-user': 'mallory' } }), resOther, () => {
      nextCalled = true;
    });
    assert.equal(
      nextCalled,
      true,
      'an unauthorized login must fall through to next(), not get a 403/404 body',
    );
    assert.equal(resOther.statusCode, null);
    assert.equal(resOther.body, null);
  });
});

test('no identity (untrusted peer / direct LAN) falls through to next()', () => {
  const handler = createLoiterCandidatesHandler({
    env: env(),
    load: () => ({ points: [], sources: [] }),
  });
  let nextCalled = false;
  const res = captured();
  handler(
    makeReq({ headers: { 'x-gev-user': 'byrdit', __peer: '203.0.113.9' } }),
    res,
    () => {
      nextCalled = true;
    },
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, null);
});

test('a request for a different path always falls through, even for byrdit', () => {
  const handler = createLoiterCandidatesHandler({ env: env() });
  let nextCalled = false;
  const res = captured();
  handler(
    makeReq({ url: '/api/byrdit/trips', headers: { 'x-gev-user': 'byrdit' } }),
    res,
    () => {
      nextCalled = true;
    },
  );
  assert.equal(nextCalled, true);
});

test('a POST to the own path falls through too (GET only)', () => {
  const handler = createLoiterCandidatesHandler({ env: env() });
  let nextCalled = false;
  const res = captured();
  handler(
    makeReq({ method: 'POST', headers: { 'x-gev-user': 'byrdit' } }),
    res,
    () => {
      nextCalled = true;
    },
  );
  assert.equal(nextCalled, true);
});

test('a HEAD request falls through too (never answers a GET-shaped JSON body with a HEAD status)', () => {
  const handler = createLoiterCandidatesHandler({ env: env() });
  let nextCalled = false;
  const res = captured();
  handler(
    makeReq({ method: 'HEAD', headers: { 'x-gev-user': 'byrdit' } }),
    res,
    () => {
      nextCalled = true;
    },
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, null);
  assert.equal(res.body, null);
});

test('a store read failure for an allowed caller answers empty, never an error body', () => {
  const handler = createLoiterCandidatesHandler({
    env: env(),
    load: () => {
      throw new Error('disk exploded /secret/path');
    },
  });
  const res = captured();
  handler(makeReq({ headers: { 'x-gev-user': 'byrdit' } }), res, () => {});
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.points, []);
  assert.ok(!res.body.includes('secret'));
  assert.ok(!res.body.includes('disk exploded'));
});

test('env override GEV_LOITER_USERS replaces the default allow-list (malformed entries dropped)', () => {
  withTempRoot((root) => {
    atomicWriteJson(path.join(root, 'al.json'), {
      points: [{ id: 'al.json#0', lat: 30.1, lon: -87.5, label: 'Loiter point' }],
      scope: null,
      method: null,
      generatedFrom: 'al.json',
    });
    const load = () => loadCandidates(root);
    const handler = createLoiterCandidatesHandler({
      env: env({ GEV_LOITER_USERS: 'ryan, Emily ,../x' }),
      load,
    });
    let nextCalled = false;
    const resByrdit = captured();
    handler(makeReq({ headers: { 'x-gev-user': 'byrdit' } }), resByrdit, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true, 'byrdit is no longer in the overridden list');

    const resRyan = captured();
    nextCalled = false;
    handler(makeReq({ headers: { 'x-gev-user': 'ryan' } }), resRyan, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(resRyan.statusCode, 200);
  });
});

// --- QA viewers: read access only -------------------------------------------

test('qa: a trusted qa-agent gets the layer; another login and no identity still get next()', async () => {
  await withQaViewers(['qa-agent'], async ({ env: qaEnv }) => {
    const load = () => ({
      points: [{ id: 'qa.json#0', lat: 30.1, lon: -87.5, label: 'QA point' }],
      sources: [],
    });
    const handler = createLoiterCandidatesHandler({ env: qaEnv, load });

    let nextCalled = false;
    const resQa = captured();
    handler(makeReq({ headers: { 'x-gev-user': 'qa-agent' } }), resQa, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false, 'qa-agent must get a direct answer');
    assert.equal(resQa.statusCode, 200);
    assert.equal(JSON.parse(resQa.body).points.length, 1);

    for (const headers of [{ 'x-gev-user': 'mallory' }, {}]) {
      let fellThrough = false;
      const res = captured();
      handler(makeReq({ headers }), res, () => {
        fellThrough = true;
      });
      assert.equal(fellThrough, true);
      assert.equal(res.statusCode, null);
      assert.equal(res.body, null);
    }

    // QA does not survive an untrusted peer either.
    let lanFellThrough = false;
    const resLan = captured();
    handler(
      makeReq({
        headers: { 'x-gev-user': 'qa-agent', __peer: '203.0.113.9' },
      }),
      resLan,
      () => {
        lanFellThrough = true;
      },
    );
    assert.equal(lanFellThrough, true);
  });
});

test('qa: qa-agent POST and HEAD never reach a mutation (they fall through)', async () => {
  await withQaViewers(['qa-agent'], async ({ env: qaEnv }) => {
    const handler = createLoiterCandidatesHandler({
      env: qaEnv,
      load: () => ({ points: [], sources: [] }),
    });
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      let nextCalled = false;
      const res = captured();
      handler(
        makeReq({ method, headers: { 'x-gev-user': 'qa-agent' } }),
        res,
        () => {
          nextCalled = true;
        },
      );
      assert.equal(nextCalled, true, `${method} must not be served`);
      assert.equal(res.statusCode, null);
      assert.equal(res.body, null);
    }
  });
});

test('qa: a missing viewers file fails closed for qa-agent', async () => {
  await withQaViewers(null, async ({ env: qaEnv }) => {
    const handler = createLoiterCandidatesHandler({
      env: qaEnv,
      load: () => ({ points: [], sources: [] }),
    });
    let nextCalled = false;
    const res = captured();
    handler(makeReq({ headers: { 'x-gev-user': 'qa-agent' } }), res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, null);
  });
});
