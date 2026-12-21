// Byrd-IT photo-coverage proxy: auth, CSRF, closed route allowlist, traversal,
// fixed origin, redirect refusal, credential redaction, size and time limits.
// Every upstream call is a synthetic fetch; every credential is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  COVERAGE_BUILDS_ENV,
  COVERAGE_BUILDS_MAX,
  COVERAGE_BUILDS_MAX_BYTES,
  COVERAGE_BUILD_ID,
  COVERAGE_SPLATS_ENV,
  COVERAGE_SPLATS_MAX,
  COVERAGE_SPLATS_MAX_BYTES,
  SPLAT_CAMERA_MODEL_ID,
  SPLAT_LAYER_ID,
  RANCH_VERSION_ID,
  COVERAGE_RANCH_MAPS_MAX,
  COVERAGE_RANCH_REASON_MAX,
  sanitizeRanchReason,
  readCoverageBuilds,
  readCoverageUnavailable,
  readSplatCameras,
  readRanchMaps,
  COVERAGE_API_PREFIX,
  COVERAGE_ASSET_LIMITS,
  COVERAGE_MODEL_IDS,
  COVERAGE_MODELS,
  COVERAGE_ORIGIN,
  COVERAGE_ORIGIN_ENV,
  coverageOrigin,
  COVERAGE_TOKEN_PATH,
  createCoverageHandler,
  coveragePlugins,
  defaultReadToken,
  isSafeCoverageSegment,
  isSafeCoverageToken,
  matchCoverageRoute,
  parseCoverageTarget,
} from './api.js';
import { createNasReader } from './nasStore.js';

const TOKEN = 'synthetic-coverage-token-0123456789abcdef';
const UPSTREAM = `${COVERAGE_ORIGIN}/${TOKEN}/cov`;

const jsonResponse = (value, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const bytesResponse = (value, type = 'application/octet-stream') =>
  new Response(Buffer.from(value), {
    status: 200,
    headers: { 'content-type': type },
  });

async function boot({
  trusted = '127.0.0.1',
  token = TOKEN,
  readToken = () => token,
  fetchImpl = async () => jsonResponse({ ok: true }),
  env = {},
  // A case that points at a NAS root exercises the NAS source; every other
  // case here is about the S3 proxy. Production defaults to `nas`, which the
  // NAS cases assert through a handler built from the environment alone.
  source = env?.GEV_COVERAGE_NAS_ROOT ? 'nas' : 'proxy',
  ...rest
} = {}) {
  const calls = [];
  const logs = [];
  const handler = createCoverageHandler({
    env: {
      GEV_TRUSTED_PROXIES: trusted,
      // The origin is required; every case gets the documentation-range example
      // unless it names its own (or unsets it on purpose).
      GEV_COVERAGE_ORIGIN: COVERAGE_ORIGIN,
      // The two manifests a case does not name must not be the machine's own:
      // this checkout's host has live files at the default paths, and a case
      // that asserts the static body (or the absence of a listing) would read
      // them. A case that wants one points its env var at its own file.
      GEV_COVERAGE_BUILDS_FILE: path.join(tmpdir(), 'no-such-coverage-builds.json'),
      GEV_SPLAT_CAMERAS_FILE: path.join(tmpdir(), 'no-such-splat-cameras.json'),
      ...env,
    },
    readToken,
    source,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return fetchImpl(url, init);
    },
    logger: { error: (...args) => logs.push(args) },
    ...rest,
  });
  const server = http.createServer((req, res) =>
    handler(req, res, () => {
      res.statusCode = 404;
      res.end('next');
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const call = (method, suffix, options = {}) => {
    const { headers = {}, body, origin, contentType } = options;
    const user = Object.prototype.hasOwnProperty.call(options, 'user')
      ? options.user
      : 'Alice';
    return new Promise((resolve, reject) => {
      const h = { ...headers };
      if (user !== undefined) h['x-gev-user'] = user;
      let payload = body;
      if (method === 'POST' && payload !== undefined) {
        if (typeof payload === 'object' && !Buffer.isBuffer(payload)) {
          payload = JSON.stringify(payload);
          if (contentType === undefined) h['content-type'] = 'application/json';
        } else if (contentType !== undefined) {
          h['content-type'] = contentType;
        } else {
          h['content-type'] = 'application/json';
        }
      } else if (contentType !== undefined) {
        h['content-type'] = contentType;
      }
      if (origin !== undefined) h.origin = origin;
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: `${COVERAGE_API_PREFIX}${suffix}`,
          headers: h,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const text = buffer.toString('utf8');
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              /* not every answer is JSON */
            }
            resolve({
              status: res.statusCode,
              headers: res.headers,
              buffer,
              text,
              json,
            });
          });
        },
      );
      request.on('error', reject);
      request.end(payload);
    });
  };
  return {
    call,
    calls,
    logs,
    port,
    handler,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function direct(handler, url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(name, value) {
        this.headers[name.toLowerCase()] = value;
      },
      end(text) {
        resolve({
          status: this.statusCode,
          headers: this.headers,
          text:
            text === undefined
              ? ''
              : typeof text === 'string'
                ? text
                : Buffer.from(text).toString('utf8'),
        });
      },
    };
    const req = {
      method,
      url,
      headers: { 'x-gev-user': 'Alice', ...headers },
      socket: { remoteAddress: '127.0.0.1' },
    };
    const fallthrough = handler(req, res, () => resolve(null));
    if (fallthrough !== undefined) resolve(null);
  });
}

test('the example origin, credential file and static model list are explicit', () => {
  // An alias from the documentation range: it reaches nothing.
  assert.equal(COVERAGE_ORIGIN, 'http://203.0.113.103:8791');
  assert.equal(COVERAGE_TOKEN_PATH, '/etc/gods-eye-view/coverage-token');
  assert.deepEqual(COVERAGE_MODEL_IDS, ['s4_today', 's6_shop800', 'nov16plus']);
  assert.deepEqual(
    COVERAGE_MODELS.map(({ id, state }) => [id, state]),
    [
      ['s4_today', 'configured'],
      ['s6_shop800', 'configured'],
      ['nov16plus', 'configured'],
    ],
  );
  for (const [name, bytes] of Object.entries(COVERAGE_ASSET_LIMITS)) {
    assert.ok(Number.isSafeInteger(bytes) && bytes > 0, name);
  }
});

test('credential and path segments accept only one safe URL segment', () => {
  for (const good of [TOKEN, 'a_b-c.d~e+==', 's4_today', 'model.json']) {
    assert.equal(isSafeCoverageToken(good), true, good);
  }
  for (const bad of [
    '',
    '.',
    '..',
    '../x',
    'a/b',
    'a\\b',
    'a b',
    'a%2fb',
    'a\nb',
    'x'.repeat(513),
    null,
    5,
  ]) {
    assert.equal(isSafeCoverageToken(bad), false, String(bad));
  }
  for (const good of ['model.json', 'a_b-c.d~e+==', 'keepsets', 'a'.repeat(128)])
    assert.equal(isSafeCoverageSegment(good), true, good);
  for (const bad of [
    '',
    '.',
    '..',
    '.hidden',
    'a/b',
    'a\\b',
    'a b',
    'a:b',
    'a%2fb',
    'a'.repeat(129),
    null,
    5,
  ])
    assert.equal(isSafeCoverageSegment(bad), false, String(bad));
});

test('parseCoverageTarget refuses traversal, encoding, queries and fragments', () => {
  for (const raw of [
    '/api/byrdit/coverage/s4_today/../model.json',
    '/api/byrdit/coverage/s4_today/%2e%2e/model.json',
    '/api/byrdit/coverage/s4_today/..%2fmodel.json',
    '/api/byrdit/coverage/s4_today/model%2ejson',
    '/api/byrdit/coverage/s4_today/model.json?x=1',
    '/api/byrdit/coverage/s4_today/model.json#x',
    '/api/byrdit/coverage/s4_today\\model.json',
    '/api/byrdit/coverage//s4_today/model.json',
    '/api/byrdit/coverage/s4_today/.hidden',
    '/api/byrdit/coverage/s4_today/thumbs/../../x',
  ]) {
    assert.deepEqual(parseCoverageTarget(raw), { bad: true }, raw);
  }
  for (const raw of [
    '/other',
    '/api/byrdit/coveragex',
    '/api/byrdit/plan',
    'http://evil.example/other',
  ]) {
    assert.equal(parseCoverageTarget(raw), null, raw);
  }
  assert.deepEqual(parseCoverageTarget('/api/byrdit/coverage'), { rest: [] });
  assert.deepEqual(parseCoverageTarget('/api/byrdit/coverage/'), { rest: [] });
  assert.deepEqual(
    parseCoverageTarget('/api/byrdit/coverage/s4_today/model.json'),
    { rest: ['s4_today', 'model.json'] },
  );
  assert.deepEqual(
    parseCoverageTarget(
      'http://evil.example/api/byrdit/coverage/s4_today/model.json',
    ),
    { rest: ['s4_today', 'model.json'] },
  );
});

test('the route allowlist is closed and names no index.json', () => {
  const route = (suffix) => matchCoverageRoute(parseCoverageTarget(suffix).rest);
  assert.equal(route('/api/byrdit/coverage/models').kind, 'models');
  assert.equal(route('/api/byrdit/coverage/s4_today/model.json').kind, 'json');
  assert.equal(route('/api/byrdit/coverage/s4_today/photos.json').kind, 'json');
  assert.equal(route('/api/byrdit/coverage/s4_today/cells.json').kind, 'json');

  assert.equal(route('/api/byrdit/coverage/s4_today/points.bin').kind, 'binary');
  assert.equal(
    route('/api/byrdit/coverage/s4_today/thumbs/a.jpg').kind,
    'thumb',
  );
  assert.equal(route('/api/byrdit/coverage/s4_today/thumbs/a/b.png'), null);
  assert.equal(route('/api/byrdit/coverage/s4_today/keepsets').kind, 'keepsets');
  assert.equal(
    route('/api/byrdit/coverage/s4_today/keepsets/k1.json').kind,
    'keepset',
  );
  for (const suffix of [
    '/api/byrdit/coverage/s4_today/index.json',
    '/api/byrdit/coverage/s4_today/secret.json',
    '/api/byrdit/coverage/evil/model.json',
    '/api/byrdit/coverage/s4_today/thumbs',
    '/api/byrdit/coverage/s4_today/thumbs/a/b/c/d/e.jpg',
    '/api/byrdit/coverage/s4_today/keepsets/a/b',
    '/api/byrdit/coverage/s4_today/keepsets/a/restore',
  ]) {
    assert.equal(route(suffix), null, suffix);
  }
});

test('no identity is 401: no credential read, no upstream call', async () => {
  let reads = 0;
  const s = await boot({
    readToken: () => {
      reads += 1;
      return TOKEN;
    },
  });
  try {
    const list = await s.call('GET', '/models', { user: undefined });
    assert.equal(list.status, 401);
    const asset = await s.call('GET', '/s4_today/model.json', {
      user: undefined,
    });
    assert.equal(asset.status, 401);
    assert.equal(reads, 0, 'the credential file is not touched');
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('a header from an untrusted peer is ignored', async () => {
  const s = await boot({ trusted: '10.9.9.9' });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 401);
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('the static model list is local, authenticated and credential-free', async () => {
  let reads = 0;
  const s = await boot({
    readToken: () => {
      reads += 1;
      return TOKEN;
    },
  });
  try {
    for (const suffix of ['', '/', '/models']) {
      const r = await s.call('GET', suffix);
      assert.equal(r.status, 200, suffix);
      assert.deepEqual(r.json, {
        source: 'static',
        models: COVERAGE_MODELS,
        builds: [],
      });
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['set-cookie'], undefined);
      assert.ok(!r.text.includes(TOKEN));
    }
    assert.equal(reads, 0, 'listing is local and needs no credential');
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('CSRF: POST keepsets needs X-Requested-With and a same-origin Origin', async () => {
  let reads = 0;
  const s = await boot({
    readToken: () => {
      reads += 1;
      return TOKEN;
    },
    fetchImpl: async (_url, init) =>
      init.method === 'POST'
        ? jsonResponse({ id: 'k1' }, 201)
        : jsonResponse({ model: 's4_today' }),
  });
  try {
    const body = { name: 'keep' };
    const missing = await s.call('POST', '/s4_today/keepsets', {
      body,
      headers: { 'x-requested-with': '' },
    });
    assert.equal(missing.status, 403);
    const foreign = await s.call('POST', '/s4_today/keepsets', {
      body,
      headers: { 'x-requested-with': 'gev' },
      origin: 'https://evil.example',
    });
    assert.equal(foreign.status, 403);
    const wrongPort = await s.call('POST', '/s4_today/keepsets', {
      body,
      headers: { 'x-requested-with': 'gev' },
      origin: `http://127.0.0.1:${s.port + 1}`,
    });
    assert.equal(wrongPort.status, 403);
    assert.equal(reads, 0, 'a refused write never reads the credential');
    assert.equal(s.calls.length, 0);
    const same = await s.call('POST', '/s4_today/keepsets', {
      body,
      headers: { 'x-requested-with': 'gev' },
      origin: `http://127.0.0.1:${s.port}`,
    });
    assert.equal(same.status, 201);
    const noOrigin = await s.call('POST', '/s4_today/keepsets', {
      body,
      headers: { 'x-requested-with': 'gev' },
    });
    assert.equal(noOrigin.status, 201, 'an absent Origin is the same-origin case');
    // A read needs no CSRF proof.
    const read = await s.call('GET', '/s4_today/model.json');
    assert.equal(read.status, 200);
  } finally {
    await s.close();
  }
});

test('every allowed GET route reaches only its fixed upstream path', async () => {
  const cases = [
    ['/s4_today/model.json', 's4_today/model.json', 'json'],
    ['/s4_today/photos.json', 's4_today/photos.json', 'json'],
    ['/s4_today/cells.json', 's4_today/cells.json', 'json'],

    ['/s4_today/points.bin', 's4_today/points.bin', 'binary'],
    ['/s6_shop800/keepsets.json', 's6_shop800/keepsets.json', 'json'],
    ['/s6_shop800/keepsets/k_1.json', 's6_shop800/keepsets/k_1.json', 'json'],
    ['/nov16plus/thumbs/a.jpg', 'nov16plus/thumbs/a.jpg', 'jpg'],

  ];
  for (const [suffix, upstreamPath, kind] of cases) {
    const s = await boot({
      fetchImpl: async () =>
        kind === 'binary'
          ? bytesResponse('points')
          : kind === 'jpg'
            ? bytesResponse('jpeg', 'image/jpeg')
            : kind === 'png'
              ? bytesResponse('png', 'image/png')
              : jsonResponse({ path: upstreamPath }),
    });
    try {
      const r = await s.call('GET', suffix);
      assert.equal(r.status, 200, suffix);
      assert.equal(s.calls.length, 1, suffix);
      assert.equal(s.calls[0].url, `${UPSTREAM}/${upstreamPath}`, suffix);
      assert.equal(s.calls[0].init.method, 'GET');
      assert.equal(s.calls[0].init.redirect, 'manual');
      assert.equal(s.calls[0].init.body, undefined);
      assert.deepEqual(
        Object.keys(s.calls[0].init.headers)
          .map((name) => name.toLowerCase())
          .sort(),
        ['accept', 'user-agent'],
        'no browser header is forwarded',
      );
      if (kind === 'json')
        assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
      if (kind === 'binary')
        assert.equal(r.headers['content-type'], 'application/octet-stream');
      if (kind === 'jpg') assert.equal(r.headers['content-type'], 'image/jpeg');
      if (kind === 'png') assert.equal(r.headers['content-type'], 'image/png');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers.location, undefined);
      assert.equal(r.headers['set-cookie'], undefined);
      assert.ok(!r.text.includes(TOKEN));
    } finally {
      await s.close();
    }
  }
});

test('trainer exclude list is proxied as text from the actual upstream route', async () => {
  const s = await boot({ fetchImpl: async () => bytesResponse('photo.jpg\n', 'text/plain') });
  try {
    const r = await s.call('GET', '/s4_today/keepsets/saved.train_exclude.txt');
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(r.text, 'photo.jpg\n');
    assert.equal(s.calls[0].url, `${UPSTREAM}/s4_today/keepsets/saved.train_exclude.txt`);
  } finally { await s.close(); }
});

test('POST keepsets forwards the exact body and only JSON headers', async () => {
  const body = '{"name":"keep","photo_ids":["a","b"]}';
  let seen;
  const s = await boot({
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return jsonResponse({ id: 'k1' }, 201);
    },
  });
  try {
    const r = await s.call('POST', '/s6_shop800/keepsets', {
      body,
      headers: { 'x-requested-with': 'gev' },
    });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json, { id: 'k1' });
    assert.equal(seen.url, `${UPSTREAM}/s6_shop800/keepsets`);
    assert.equal(seen.init.method, 'POST');
    assert.equal(Buffer.from(seen.init.body).toString('utf8'), body);
    assert.deepEqual(
      Object.keys(seen.init.headers)
        .map((name) => name.toLowerCase())
        .sort(),
      ['accept', 'content-type', 'user-agent'],
    );
    assert.equal(seen.init.headers['Content-Type'], 'application/json');
    assert.equal(seen.init.redirect, 'manual');
  } finally {
    await s.close();
  }
});

test('POST keepsets rejects non-JSON and oversized bodies before upstream', async () => {
  let reads = 0;
  const s = await boot({
    readToken: () => {
      reads += 1;
      return TOKEN;
    },
    postBodyLimit: 16,
  });
  try {
    const text = await s.call('POST', '/s4_today/keepsets', {
      body: 'hello',
      contentType: 'text/plain',
      headers: { 'x-requested-with': 'gev' },
    });
    assert.equal(text.status, 415);
    const huge = await s.call('POST', '/s4_today/keepsets', {
      body: '{"a":"123456789"}',
      headers: { 'x-requested-with': 'gev' },
    });
    assert.equal(huge.status, 413);
    assert.equal(reads, 0, 'neither malformed write reads the credential');
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('a response over its cap is refused; a request path over its cap is 400', async () => {
  const s = await boot({
    limits: { 'model.json': 32 },
    fetchImpl: async () =>
      new Response(JSON.stringify({ x: 'y'.repeat(64) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 502);
    assert.ok(!r.text.includes(TOKEN));
  } finally {
    await s.close();
  }
  const long = await boot();
  try {
    const r = await long.call(
      'GET',
      `/s4_today/thumbs/${'a'.repeat(1100)}.jpg`,
    );
    assert.equal(r.status, 400);
    assert.equal(long.calls.length, 0);
  } finally {
    await long.close();
  }
});

test('upstream 404 is 404; every other refusal is a sanitized 502', async () => {
  for (const status of [401, 403, 429, 500, 503]) {
    const s = await boot({
      fetchImpl: async () =>
        new Response(`upstream error ${TOKEN}`, {
          status,
          headers: {
            'content-type': 'text/plain',
            'www-authenticate': `Basic ${TOKEN}`,
            'set-cookie': `a=${TOKEN}`,
          },
        }),
    });
    try {
      const r = await s.call('GET', '/s4_today/model.json');
      assert.equal(r.status, 502, String(status));
      assert.deepEqual(r.json, {
        error: 'upstream-refused',
        message: 'The coverage origin refused the request',
      });
      assert.ok(!r.text.includes(TOKEN));
      assert.equal(r.headers['www-authenticate'], undefined);
      assert.equal(r.headers['set-cookie'], undefined);
      assert.equal(r.headers.location, undefined);
      assert.ok(
        s.logs.every((args) =>
          args.every((arg) => !String(arg).includes(TOKEN)),
        ),
      );
    } finally {
      await s.close();
    }
  }
  const s = await boot({ fetchImpl: async () => new Response('no', { status: 404 }) });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, {
      error: 'not-found',
      message: 'No such coverage route',
    });
    assert.equal(s.calls.length, 1);
  } finally {
    await s.close();
  }
});

test('upstream success headers are never copied', async () => {
  const s = await boot({
    fetchImpl: async () =>
      new Response('{"ok":true}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          location: `http://evil.example/${TOKEN}`,
          'set-cookie': `a=${TOKEN}`,
          'www-authenticate': `Basic ${TOKEN}`,
        },
      }),
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 200);
    for (const name of ['location', 'set-cookie', 'www-authenticate'])
      assert.equal(r.headers[name], undefined, name);
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
    assert.ok(!r.text.includes(TOKEN));
  } finally {
    await s.close();
  }
});

test('redirects are refused and Location is never forwarded', async () => {
  const s = await boot({
    fetchImpl: async () =>
      new Response(null, {
        status: 302,
        headers: { location: `http://evil.example/${TOKEN}` },
      }),
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'upstream-redirect');
    assert.equal(r.headers.location, undefined);
    assert.ok(!r.text.includes(TOKEN));
    assert.equal(s.calls[0].init.redirect, 'manual');
  } finally {
    await s.close();
  }
});

test('the credential never reaches a response or a log', async () => {
  const thrown = new Error(`failed ${COVERAGE_ORIGIN}/${TOKEN}/cov`);
  thrown.cause = new Error(TOKEN);
  const s = await boot({
    fetchImpl: async () => {
      throw thrown;
    },
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'upstream-error');
    assert.ok(!r.text.includes(TOKEN));
    assert.ok(!JSON.stringify(r.headers).includes(TOKEN));
    assert.ok(
      s.logs.every((args) =>
        args.every((arg) => !String(arg).includes(TOKEN)),
      ),
    );
  } finally {
    await s.close();
  }

  const readFailure = await boot({
    readToken: () => {
      throw new Error(`cannot read ${TOKEN}`);
    },
  });
  try {
    const r = await readFailure.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'coverage-unavailable');
    assert.ok(!r.text.includes(TOKEN));
    assert.equal(readFailure.calls.length, 0);
    assert.ok(
      readFailure.logs.every((args) =>
        args.every((arg) => !String(arg).includes(TOKEN)),
      ),
    );
  } finally {
    await readFailure.close();
  }

  const invalid = await boot({ token: `${TOKEN}/extra` });
  try {
    const r = await invalid.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 503);
    assert.ok(!r.text.includes(TOKEN));
    assert.equal(invalid.calls.length, 0);
  } finally {
    await invalid.close();
  }
});

test('a success body that echoes the credential is refused, not forwarded', async () => {
  const s = await boot({
    fetchImpl: async () =>
      jsonResponse({ model: 's4_today', leak: TOKEN }),
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'upstream-leak');
    assert.ok(!r.text.includes(TOKEN));
    assert.ok(
      s.logs.every((args) =>
        args.every((arg) => !String(arg).includes(TOKEN)),
      ),
    );
  } finally {
    await s.close();
  }
});

test('short credentials are scanned too: JSON and binary reflections fail closed', async () => {
  // Every one of these passes isSafeCoverageToken; the first three are shorter
  // than the old 8-byte scan floor. None of these strings occurs in the fixed
  // error body, so its absence proves the upstream body was not forwarded.
  const tokens = ['q7z', 'abc1234', 'tok-7ch', TOKEN];
  for (const token of tokens) {
    for (const kind of ['json', 'binary']) {
      const s = await boot({
        token,
        fetchImpl: async () =>
          kind === 'json'
            ? jsonResponse({ model: 's4_today', leak: token })
            : bytesResponse(
                Buffer.concat([
                  Buffer.from([0x00, 0x7f, 0xff]),
                  Buffer.from(token, 'utf8'),
                ]),
              ),
      });
      try {
        const suffix =
          kind === 'json' ? '/s4_today/model.json' : '/s4_today/points.bin';
        const r = await s.call('GET', suffix);
        assert.equal(r.status, 502, `${token} ${kind}`);
        assert.equal(r.json.error, 'upstream-leak', `${token} ${kind}`);
        assert.equal(r.json.message, 'The coverage origin response was refused');
        assert.ok(
          !r.buffer.includes(Buffer.from(token, 'utf8')),
          `${token} ${kind}: the reflected credential is not forwarded`,
        );
        assert.ok(
          s.logs.every((args) =>
            args.every((arg) => !String(arg).includes(token)),
          ),
          `${token} ${kind}: the credential is not logged`,
        );
      } finally {
        await s.close();
      }
    }
  }
});

test('a short credential is not refused when the body does not reflect it', async () => {
  for (const [suffix, response] of [
    ['/s4_today/model.json', () => jsonResponse({ ok: true })],
    ['/s4_today/points.bin', () => bytesResponse(Buffer.from([0x00, 0x01, 0x02]))],
  ]) {
    const s = await boot({ token: 'q7z', fetchImpl: async () => response() });
    try {
      const r = await s.call('GET', suffix);
      assert.equal(r.status, 200, suffix);
      assert.equal(s.calls.length, 1, suffix);
    } finally {
      await s.close();
    }
  }
});

test('upstream timeouts are bounded and sanitized', async () => {
  const s = await boot({
    timeoutMs: 20,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true },
        );
      }),
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 504);
    assert.equal(r.json.error, 'upstream-timeout');
    assert.ok(!r.text.includes(TOKEN));
  } finally {
    await s.close();
  }
});

test('method allowlist: unknown methods are 405 with the right Allow', async () => {
  const s = await boot();
  try {
    const cases = [
      ['PUT', '/s4_today/model.json', 'GET'],
      ['POST', '/s4_today/model.json', 'GET'],
      ['POST', '/s4_today/keepsets/k1.json', 'GET'],
      ['DELETE', '/s4_today/keepsets', 'POST'],
      ['HEAD', '/s4_today/model.json', 'GET'],
    ];
    for (const [method, suffix, allow] of cases) {
      const r = await s.call(method, suffix, {
        headers: { 'x-requested-with': 'gev' },
      });
      assert.equal(r.status, 405, `${method} ${suffix}`);
      assert.equal(r.headers.allow, allow, `${method} ${suffix}`);
    }
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('unknown routes are 404 and never touch upstream', async () => {
  const s = await boot();
  try {
    for (const suffix of [
      '/s4_today/index.json',
      '/s4_today/secret.json',
      '/evil/model.json',
      '/s4_today/thumbs',
      '/s4_today/keepsets/a/b',
    ]) {
      const r = await s.call('GET', suffix);
      assert.equal(r.status, 404, suffix);
      assert.equal(r.json.error, 'not-found', suffix);
    }
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('unrelated targets fall through; malformed coverage targets are 400', async () => {
  const calls = [];
  const handler = createCoverageHandler({
    env: {
      GEV_TRUSTED_PROXIES: '127.0.0.1',
      GEV_COVERAGE_ORIGIN: COVERAGE_ORIGIN,
      GEV_COVERAGE_BUILDS_FILE: path.join(tmpdir(), 'no-such-coverage-builds.json'),
    },
    // This case is about target parsing, so it stays on the S3 proxy path; the
    // NAS source has its own cases below.
    source: 'proxy',
    readToken: () => TOKEN,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ ok: true });
    },
    logger: { error: () => {} },
  });
  for (const url of ['/other%', '/api/byrdit/coveragex', '/api/byrdit/plan']) {
    assert.equal(await direct(handler, url), null, url);
  }
  for (const url of [
    '/api/byrdit/coverage/../other',
    '/api/byrdit/coverage/s4_today/model%.json',
    '/api/byrdit/coverage/%2e%2e/x',
    '/api/byrdit/coverage/s4_today/../model.json',
    '/api/byrdit/coverage/s4_today/model.json?x=1',
    '/api/byrdit/coverage/s4_today/model.json#x',
    '/api/byrdit/coverage/s4_today\\model.json',
    '/api/byrdit/coverage//s4_today/model.json',
  ]) {
    const answer = await direct(handler, url);
    assert.equal(answer.status, 400, url);
    assert.equal(JSON.parse(answer.text).error, 'bad-target', url);
  }
  // An absolute-form target naming another authority still reaches the one
  // fixed origin: the request's host is never used as an upstream.
  const absolute = await direct(
    handler,
    'http://evil.example/api/byrdit/coverage/s4_today/model.json',
  );
  assert.equal(absolute.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${UPSTREAM}/s4_today/model.json`);
});

test('defaultReadToken reads the credential file and trims it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gev-coverage-token-'));
  try {
    const file = path.join(dir, 'coverage-token');
    writeFileSync(file, `  ${TOKEN}\n`, { mode: 0o600 });
    assert.equal(defaultReadToken(file), TOKEN);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the plugin installs the same handler for dev and preview', () => {
  const [plugin] = coveragePlugins({
    env: { GEV_COVERAGE_BUILDS_FILE: path.join(tmpdir(), 'no-such-coverage-builds.json') },
    readToken: () => TOKEN,
    fetchImpl: async () => jsonResponse({ ok: true }),
  });
  assert.equal(plugin.name, 'byrdit-coverage');
  const installed = [];
  for (const key of ['configureServer', 'configurePreviewServer']) {
    plugin[key]({ middlewares: { use: (handler) => installed.push(handler) } });
  }
  assert.equal(installed.length, 2);
  assert.equal(typeof installed[0], 'function');
  assert.equal(installed[0], installed[1]);
});

test('the plugin hooks return nothing, so Vite has no post hook to call', () => {
  const [plugin] = coveragePlugins({
    env: { GEV_COVERAGE_BUILDS_FILE: path.join(tmpdir(), 'no-such-coverage-builds.json') },
    readToken: () => TOKEN,
    fetchImpl: async () => jsonResponse({ ok: true }),
  });
  // connect's `use` returns the app; a hook that passed it on would hand
  // Vite a post hook that calls the app with no request.
  const app = () => {
    throw new Error('the app was called as a post hook');
  };
  app.use = () => app;
  for (const key of ['configureServer', 'configurePreviewServer'])
    assert.equal(plugin[key]({ middlewares: app }), undefined, key);
});

test('a real Vite dev server starts and stops with the coverage plugin', async () => {
  const { createServer } = await import('vite');
  const server = await createServer({
    configFile: false,
    root: path.dirname(new URL(import.meta.url).pathname),
    plugins: coveragePlugins({
      env: { GEV_COVERAGE_BUILDS_FILE: path.join(tmpdir(), 'no-such-coverage-builds.json') },
      readToken: () => TOKEN,
      fetchImpl: async () => jsonResponse({ ok: true }),
    }),
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true, include: [] },
    logLevel: 'silent',
  });
  await server.close();
});

// ---- discovered COLMAP builds ----
const GOOD = {
  id: 'cm_s5_0123456789',
  label: 'S5 ~/colmap-nov21-all/geo (2 parts) - 2026-11-21',
  host: 'S5',
  photos: 976,
  placed: 976,
  finished: '2026-11-21T15:33:00-06:00',
  built_at: '2026-11-25T19:02:11-06:00',
  parts: 2,
};
const tmpDirs = [];
function manifest(builds, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cov-builds-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'coverage-builds.json');
  writeFileSync(
    file,
    JSON.stringify({ schema: 'gev-coverage-builds/1', updated: 'x', builds, ...extra }),
  );
  return file;
}
function rawFile(text) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cov-builds-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'coverage-builds.json');
  writeFileSync(file, text);
  return file;
}
test.after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
const withId = (n) => `cm_s5_${n.toString(16).padStart(10, '0')}`;

test('builds constants are exported as contracted', () => {
  assert.equal(COVERAGE_BUILDS_ENV, 'GEV_COVERAGE_BUILDS_FILE');
  assert.equal(COVERAGE_BUILDS_MAX_BYTES, 1024 * 1024);
  assert.equal(COVERAGE_BUILDS_MAX, 500);
  assert.ok(COVERAGE_BUILD_ID.test('cm_s5_0123456789'));
  assert.ok(!COVERAGE_BUILD_ID.test('cm_s5_012345678g'));
});

test('readCoverageBuilds: valid, missing, oversize, bad JSON, wrong schema', () => {
  assert.deepEqual(readCoverageBuilds(manifest([GOOD])), [GOOD]);
  assert.deepEqual(readCoverageBuilds(path.join(tmpdir(), 'no-such-cov-file')), []);
  assert.deepEqual(readCoverageBuilds(undefined), []);
  assert.deepEqual(readCoverageBuilds(rawFile('{nope')), []);
  assert.deepEqual(readCoverageBuilds(manifest([GOOD], { schema: 'other/1' })), []);
  assert.deepEqual(readCoverageBuilds(manifest({ not: 'array' })), []);
  const big = rawFile(
    JSON.stringify({
      schema: 'gev-coverage-builds/1',
      builds: [GOOD],
      pad: 'x'.repeat(COVERAGE_BUILDS_MAX_BYTES),
    }),
  );
  assert.deepEqual(readCoverageBuilds(big), []);
});

test('readCoverageBuilds drops each invalid entry on its own', () => {
  const bad = [
    { id: 'cm_s5_0123456780X' },
    { id: 'CM_s5_0123456781' },
    { id: 'cm_s123_0123456782' },
    { id: 'cm_s5_0123456783', label: '' },
    { id: 'cm_s5_0123456784', label: 'x'.repeat(161) },
    { id: 'cm_s5_0123456785', label: 'a\nb' },
    { id: 'cm_s5_0123456786', label: 'a\u007fb' },
    { id: 'cm_s5_0123456787', label: 'a\u0000b' },
    { id: 'cm_s5_0123456788', host: 'S' },
    { id: 'cm_s5_0123456789', host: 's5' },
    { id: 'cm_s5_012345678a', photos: -1 },
    { id: 'cm_s5_012345678b', photos: 1.5 },
    { id: 'cm_s5_012345678c', photos: 10_000_001, placed: 1 },
    { id: 'cm_s5_012345678d', photos: 5, placed: 6 },
    { id: 'cm_s5_012345678e', finished: 'yesterday' },
    { id: 'cm_s5_012345678f', built_at: 5 },
    { id: 'cm_s5_0123456790', parts: 0 },
    { id: 'cm_s5_0123456791', parts: 65 },
    { id: 'cm_s5_0123456792', parts: 1.5 },
    null,
    'str',
    [],
  ].map((o) => (o && typeof o === 'object' && !Array.isArray(o) ? { ...GOOD, ...o } : o));
  const ok2 = { ...GOOD, id: 'cm_s6_abcdefabcd', label: 'L' };
  assert.deepEqual(readCoverageBuilds(manifest([...bad, GOOD, ok2])), [GOOD, ok2]);
  // each bad entry alone is dropped
  for (const b of bad) assert.deepEqual(readCoverageBuilds(manifest([b])), []);
  assert.equal(readCoverageBuilds(manifest([{ ...GOOD, label: 'x'.repeat(160) }])).length, 1);
  assert.equal(readCoverageBuilds(manifest([{ ...GOOD, photos: 0, placed: 0 }])).length, 1);
});

test('readCoverageBuilds: duplicate ids keep the first; 501 entries cap at 500', () => {
  const dup = readCoverageBuilds(manifest([GOOD, { ...GOOD, label: 'second' }]));
  assert.equal(dup.length, 1);
  assert.equal(dup[0].label, GOOD.label);
  const many = Array.from({ length: 501 }, (_, i) => ({ ...GOOD, id: withId(i) }));
  const got = readCoverageBuilds(manifest(many));
  assert.equal(got.length, 500);
  assert.equal(got[499].id, withId(499));
});

test('models route: static fields unchanged, builds added', async () => {
  const none = await boot({ readBuilds: () => [] });
  const some = await boot({ readBuilds: () => [GOOD] });
  try {
    const r0 = await none.call('GET', '/models');
    assert.deepEqual(r0.json, { source: 'static', models: COVERAGE_MODELS, builds: [] });
    const r1 = await some.call('GET', '/models');
    assert.equal(r1.json.source, 'static');
    assert.deepEqual(r1.json.models, COVERAGE_MODELS);
    assert.deepEqual(r1.json.builds, [
      {
        id: GOOD.id,
        state: 'discovered',
        kind: 'colmap-build',
        label: GOOD.label,
        host: 'S5',
        photos: 976,
        placed: 976,
        finished: GOOD.finished,
        parts: 2,
      },
    ]);
    assert.equal(some.calls.length, 0);
  } finally {
    await none.close();
    await some.close();
  }
});

test('a listed build proxies; unlisted or malformed cm ids never reach upstream', async () => {
  const s = await boot({
    readBuilds: () => [GOOD],
    fetchImpl: async () => jsonResponse({ id: GOOD.id }),
  });
  try {
    const r = await s.call('GET', `/${GOOD.id}/model.json`);
    assert.equal(r.status, 200);
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0].url, `${UPSTREAM}/${GOOD.id}/model.json`);
    for (const id of ['cm_s5_aaaaaaaaaa', 'cm_s5_zzzzzzzzzz', 'cm_s5_01234567891', 'cm_x']) {
      const bad = await s.call('GET', `/${id}/model.json`);
      assert.equal(bad.status, 404, id);
    }
    assert.equal(s.calls.length, 1);
  } finally {
    await s.close();
  }
  assert.equal(matchCoverageRoute([GOOD.id, 'model.json']), null);
  assert.equal(
    matchCoverageRoute([GOOD.id, 'model.json'], {}, new Set([GOOD.id])).kind,
    'json',
  );
  assert.equal(matchCoverageRoute(['cm_nope', 'model.json'], {}, new Set(['cm_nope'])), null);
});

test('the env var picks the manifest; the cache re-reads when it changes', async () => {
  const file = manifest([GOOD]);
  const s = await boot({ env: { GEV_COVERAGE_BUILDS_FILE: file } });
  try {
    let r = await s.call('GET', '/models');
    assert.deepEqual(r.json.builds.map((b) => b.id), [GOOD.id]);
    const second = { ...GOOD, id: 'cm_s6_abcdefabcd', label: 'Second build' };
    writeFileSync(
      file,
      JSON.stringify({ schema: 'gev-coverage-builds/1', builds: [GOOD, second] }),
    );
    r = await s.call('GET', '/models');
    assert.deepEqual(r.json.builds.map((b) => b.id), [GOOD.id, second.id]);
    writeFileSync(file, '{broken');
    r = await s.call('GET', '/models');
    assert.deepEqual(r.json.builds, []);
  } finally {
    await s.close();
  }
});

test('a manifest path or label never appears in error responses or logs', async () => {
  const file = manifest([{ ...GOOD, label: 'SECRET-LABEL-XYZ' }]);
  const s = await boot({
    env: { GEV_COVERAGE_BUILDS_FILE: file },
    fetchImpl: async () => {
      throw new Error(`boom ${file} SECRET-LABEL-XYZ`);
    },
  });
  try {
    for (const suffix of [`/${GOOD.id}/model.json`, '/cm_s5_aaaaaaaaaa/model.json']) {
      const r = await s.call('GET', suffix);
      assert.ok(r.status >= 400);
      assert.ok(!r.text.includes(file));
      assert.ok(!r.text.includes('SECRET-LABEL-XYZ'));
    }
    assert.ok(!JSON.stringify(s.logs).includes(file));
    assert.ok(!JSON.stringify(s.logs).includes('SECRET-LABEL-XYZ'));
  } finally {
    await s.close();
  }
});

// ---- splat cameras manifest (gev-splat-cameras/1) ----
const SPLAT = {
  layer: 'odm-sp-t2-w9o00-10k',
  model: 'box9_t2_w9o00',
  label: 'Ranch box9 t2_W9O00 tile (auto-discovered parent straight)',
  photos: 486,
};
const HYPHEN_MODEL = 'box9_shopmap-bv1hb-t1-house-best';
function splatManifestFile(layers, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cov-splats-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'splat-cameras.json');
  writeFileSync(
    file,
    JSON.stringify({ schema: 'gev-splat-cameras/1', updated: 'x', layers, ...extra }),
  );
  return file;
}

test('splat cameras constants are exported as contracted', () => {
  assert.equal(COVERAGE_SPLATS_ENV, 'GEV_SPLAT_CAMERAS_FILE');
  assert.equal(COVERAGE_SPLATS_MAX_BYTES, 1024 * 1024);
  assert.equal(COVERAGE_SPLATS_MAX, 2000);
  assert.ok(SPLAT_CAMERA_MODEL_ID.test(SPLAT.model));
  assert.ok(SPLAT_CAMERA_MODEL_ID.test(HYPHEN_MODEL));
  assert.ok(!SPLAT_CAMERA_MODEL_ID.test('A_upper'));
  assert.ok(!SPLAT_CAMERA_MODEL_ID.test('../x'));
  assert.ok(!SPLAT_CAMERA_MODEL_ID.test(`${'a'.repeat(42)}`));
  assert.ok(SPLAT_LAYER_ID.test(SPLAT.layer));
  assert.ok(!SPLAT_LAYER_ID.test('sp-t2-w9o00'));
  assert.ok(!SPLAT_LAYER_ID.test('odm-'));
  assert.ok(!SPLAT_LAYER_ID.test(`${'odm-'}${'a'.repeat(102)}`));
});

test('readSplatCameras: valid, missing, oversize, bad JSON, wrong schema', () => {
  assert.deepEqual(readSplatCameras(splatManifestFile([SPLAT])), [SPLAT]);
  assert.deepEqual(
    readSplatCameras(path.join(tmpdir(), 'no-such-splat-cameras-file')),
    [],
  );
  assert.deepEqual(readSplatCameras(undefined), []);
  assert.deepEqual(readSplatCameras(rawFile('{nope')), []);
  assert.deepEqual(
    readSplatCameras(splatManifestFile([SPLAT], { schema: 'gev-splat-cameras/2' })),
    [],
  );
  assert.deepEqual(readSplatCameras(splatManifestFile({ not: 'array' })), []);
  const big = rawFile(
    JSON.stringify({
      schema: 'gev-splat-cameras/1',
      layers: [SPLAT],
      pad: 'x'.repeat(COVERAGE_SPLATS_MAX_BYTES),
    }),
  );
  assert.deepEqual(readSplatCameras(big), []);
});

test('readSplatCameras drops invalid rows, keeps the first duplicate layer, caps at 2000', () => {
  const bad = [
    { layer: 'sp-t2-w9o00', model: SPLAT.model },
    { layer: 'odm-', model: SPLAT.model },
    { layer: `${SPLAT.layer} `, model: SPLAT.model },
    { layer: SPLAT.layer, model: 'A_upper' },
    { layer: SPLAT.layer, model: '../x' },
    { layer: SPLAT.layer, model: `${'a'.repeat(42)}` },
    { layer: SPLAT.layer, model: SPLAT.model, label: '' },
    { layer: SPLAT.layer, model: SPLAT.model, label: 'x'.repeat(161) },
    { layer: SPLAT.layer, model: SPLAT.model, label: 'a\nb' },
    { layer: SPLAT.layer, model: SPLAT.model, label: 'a\u0000b' },
    { layer: SPLAT.layer, model: SPLAT.model, photos: -1 },
    { layer: SPLAT.layer, model: SPLAT.model, photos: 1.5 },
    { layer: SPLAT.layer, model: SPLAT.model, photos: '486' },
    { layer: SPLAT.layer, model: SPLAT.model, photos: 10_000_001 },
    null,
    'str',
    [],
  ];
  for (const row of bad)
    assert.deepEqual(readSplatCameras(splatManifestFile([row])), [], JSON.stringify(row));
  const ok2 = { ...SPLAT, layer: 'odm-sp-t2-w9o00-5k', model: HYPHEN_MODEL };
  assert.deepEqual(readSplatCameras(splatManifestFile([...bad, SPLAT, ok2])), [
    SPLAT,
    ok2,
  ]);
  assert.equal(
    readSplatCameras(splatManifestFile([SPLAT, { ...SPLAT, model: HYPHEN_MODEL }]))[0]
      .model,
    SPLAT.model,
  );
  assert.equal(
    readSplatCameras(splatManifestFile([{ ...SPLAT, photos: 0 }])).length,
    1,
  );
  assert.equal(
    readSplatCameras(splatManifestFile([{ ...SPLAT, label: 'x'.repeat(160) }])).length,
    1,
  );
  const many = Array.from({ length: 2001 }, (_, i) => ({
    ...SPLAT,
    layer: `odm-sp-${i}-10k`,
  }));
  const got = readSplatCameras(splatManifestFile(many));
  assert.equal(got.length, 2000);
  assert.equal(got[1999].layer, 'odm-sp-1999-10k');
});

test('models route: splats listed beside models and builds; nothing when unlisted', async () => {
  const none = await boot({ readBuilds: () => [], readSplats: () => [] });
  const some = await boot({ readBuilds: () => [GOOD], readSplats: () => [SPLAT] });
  try {
    const r0 = await none.call('GET', '/models');
    assert.deepEqual(r0.json, { source: 'static', models: COVERAGE_MODELS, builds: [] });
    for (const suffix of ['', '/']) {
      const bare = await none.call('GET', suffix);
      assert.equal(bare.json.splats, undefined, suffix);
    }
    const r1 = await some.call('GET', '/models');
    assert.equal(r1.json.source, 'static');
    assert.deepEqual(r1.json.models, COVERAGE_MODELS);
    assert.deepEqual(r1.json.builds.map((b) => b.id), [GOOD.id]);
    assert.deepEqual(r1.json.splats, [SPLAT]);
    const r2 = await some.call('GET', '');
    assert.deepEqual(r2.json.splats, [SPLAT]);
    assert.equal(some.calls.length, 0);
  } finally {
    await none.close();
    await some.close();
  }
});

test('a listed splat model proxies; an unlisted or malformed one stays 404', async () => {
  const s = await boot({
    readBuilds: () => [GOOD],
    readSplats: () => [SPLAT, { ...SPLAT, layer: 'odm-sp-b', model: HYPHEN_MODEL }],
    fetchImpl: async () => jsonResponse({ id: SPLAT.model }),
  });
  try {
    for (const model of [SPLAT.model, HYPHEN_MODEL]) {
      const r = await s.call('GET', `/${model}/model.json`);
      assert.equal(r.status, 200, model);
      assert.equal(s.calls.at(-1).url, `${UPSTREAM}/${model}/model.json`);
    }
    const before = s.calls.length;
    for (const id of [
      'box9_t2_w9o00x',
      'box9_other_map',
      'A_upper',
      'odm-sp-t2-w9o00-10k',
      'cm_s5_ffffffffff',
      `${SPLAT.model}y`,
    ]) {
      const bad = await s.call('GET', `/${id}/model.json`);
      assert.equal(bad.status, 404, id);
    }
    assert.equal(s.calls.length, before, 'unlisted ids never reach upstream');
  } finally {
    await s.close();
  }
  // The static ids and listed builds keep working through the same gate.
  const builds = new Set([GOOD.id]);
  const splats = new Set([SPLAT.model]);
  assert.equal(matchCoverageRoute(['s4_today', 'cells.json']).kind, 'json');
  assert.equal(matchCoverageRoute([GOOD.id, 'model.json'], {}, builds).kind, 'json');
  assert.equal(
    matchCoverageRoute([SPLAT.model, 'model.json'], {}, builds, splats).kind,
    'json',
  );
  assert.equal(
    matchCoverageRoute([SPLAT.model, 'thumbs', 'a.jpg'], {}, builds, splats).kind,
    'thumb',
  );
  assert.equal(matchCoverageRoute([SPLAT.model, 'model.json'], {}, builds), null);
  assert.equal(
    matchCoverageRoute(['box9_other_map', 'model.json'], {}, builds, splats),
    null,
  );
  assert.equal(
    matchCoverageRoute([SPLAT.model, 'index.json'], {}, builds, splats),
    null,
  );
});

test('the splat env var picks the manifest; the cache re-reads when it changes', async () => {
  const file = splatManifestFile([SPLAT]);
  const s = await boot({ env: { GEV_SPLAT_CAMERAS_FILE: file } });
  try {
    let r = await s.call('GET', '/models');
    assert.deepEqual(r.json.splats.map((x) => x.layer), [SPLAT.layer]);
    const second = { ...SPLAT, layer: 'odm-sp-b-10k', model: HYPHEN_MODEL };
    writeFileSync(
      file,
      JSON.stringify({ schema: 'gev-splat-cameras/1', layers: [SPLAT, second] }),
    );
    r = await s.call('GET', '/models');
    assert.deepEqual(r.json.splats.map((x) => x.layer), [SPLAT.layer, second.layer]);
    writeFileSync(file, '{broken');
    r = await s.call('GET', '/models');
    assert.equal(r.json.splats, undefined);
  } finally {
    await s.close();
  }
});

test('a splat manifest path or label never appears in responses or logs', async () => {
  const file = splatManifestFile([{ ...SPLAT, label: 'SPLAT-SECRET-LABEL' }]);
  const s = await boot({
    env: { GEV_SPLAT_CAMERAS_FILE: file },
    fetchImpl: async () => {
      throw new Error(`boom ${file} SPLAT-SECRET-LABEL`);
    },
  });
  try {
    for (const suffix of [`/${SPLAT.model}/model.json`, '/box9_other_map/model.json']) {
      const r = await s.call('GET', suffix);
      assert.ok(r.status >= 400, suffix);
      assert.ok(!r.text.includes(file));
      assert.ok(!r.text.includes('SPLAT-SECRET-LABEL'));
    }
    const listing = await s.call('GET', '/models');
    assert.ok(!listing.text.includes(file));
    assert.ok(!JSON.stringify(s.logs).includes(file));
    assert.ok(!JSON.stringify(s.logs).includes('SPLAT-SECRET-LABEL'));
  } finally {
    await s.close();
  }
});

// ---- ranch maps (optional `ranch_maps` block of the splat manifest) ----
const RANCH_CURRENT = {
  version: 'ranch-grow-1126-044413-b9a88a',
  current: true,
  photos: 7543,
  parent: 'adjusted_h3weak',
  published: '2026-11-26T04:44:13-06:00',
  capture_first: '2026-11-01',
  capture_last: '2026-11-15',
  capture_days: 12,
  build: 'cm_s5_0123456789',
};
const RANCH_OLD = {
  version: 'adjusted_h3weak',
  current: false,
  photos: 7539,
  parent: 'adjusted_hb351',
  published: '2026-11-24T18:02:00-06:00',
  capture_first: '2026-11-01',
  capture_last: '2026-11-14',
  capture_days: 11,
  build: null,
};
function ranchManifestFile(block, extra = {}) {
  return splatManifestFile([SPLAT], { ranch_maps: block, ...extra });
}

test('ranch map constants are exported as contracted', () => {
  assert.equal(COVERAGE_RANCH_MAPS_MAX, 200);
  assert.ok(RANCH_VERSION_ID.test(RANCH_CURRENT.version));
  assert.ok(RANCH_VERSION_ID.test('adjusted-base-20261124'));
  for (const bad of ['', '.hidden', 'ranch grow', '../ranch', `${'a'.repeat(82)}`])
    assert.ok(!RANCH_VERSION_ID.test(bad), bad);
});

test('readRanchMaps: valid block; missing file, no block, bad schema or empty rows give null', () => {
  assert.deepEqual(
    readRanchMaps(ranchManifestFile({ current: RANCH_CURRENT.version, versions: [RANCH_CURRENT, RANCH_OLD] })),
    { current: RANCH_CURRENT.version, versions: [RANCH_CURRENT, RANCH_OLD] },
  );
  assert.equal(readRanchMaps(path.join(tmpdir(), 'no-such-ranch-maps')), null);
  assert.equal(readRanchMaps(undefined), null);
  assert.equal(readRanchMaps(rawFile('{nope')), null);
  // No ranch_maps key at all: the pre-ranch manifest.
  assert.equal(readRanchMaps(splatManifestFile([SPLAT])), null);
  assert.equal(
    readRanchMaps(splatManifestFile([SPLAT], { ranch_maps: null })),
    null,
  );
  assert.equal(
    readRanchMaps(splatManifestFile([SPLAT], { ranch_maps: { current: null, versions: {} } })),
    null,
  );
  assert.equal(
    readRanchMaps(splatManifestFile([SPLAT], { ranch_maps: { current: null, versions: [] } })),
    null,
  );
  assert.equal(
    readRanchMaps(
      splatManifestFile([SPLAT], {
        schema: 'gev-splat-cameras/2',
        ranch_maps: { current: null, versions: [RANCH_OLD] },
      }),
    ),
    null,
  );
  const big = rawFile(
    JSON.stringify({
      schema: 'gev-splat-cameras/1',
      layers: [SPLAT],
      ranch_maps: { current: null, versions: [RANCH_OLD] },
      pad: 'x'.repeat(COVERAGE_SPLATS_MAX_BYTES),
    }),
  );
  assert.equal(readRanchMaps(big), null);
});

test('readRanchMaps drops invalid rows on their own and caps at 200', () => {
  const bad = [
    { ...RANCH_OLD, version: 'ranch grow' },
    { ...RANCH_OLD, version: '.hidden' },
    { ...RANCH_OLD, version: `${'a'.repeat(82)}` },
    { ...RANCH_OLD, version: 7 },
    { ...RANCH_OLD, current: 'yes' },
    { ...RANCH_OLD, photos: -1 },
    { ...RANCH_OLD, photos: 1.5 },
    { ...RANCH_OLD, photos: 10_000_001 },
    { ...RANCH_OLD, capture_first: '2026-11-1' },
    { ...RANCH_OLD, capture_last: '2026/11/14' },
    { ...RANCH_OLD, capture_days: -1 },
    { ...RANCH_OLD, published: 'not a date' },
    { ...RANCH_OLD, published: `${'2026-11-24T18:02:00-06:00'}${'x'.repeat(40)}` },
    null,
    'str',
    [],
  ];
  for (const row of bad)
    assert.equal(
      readRanchMaps(ranchManifestFile({ current: null, versions: [row] })),
      null,
      JSON.stringify(row),
    );
  const got = readRanchMaps(
    ranchManifestFile({ current: RANCH_OLD.version, versions: [...bad, RANCH_OLD] }),
  );
  assert.deepEqual(got, { current: null, versions: [{ ...RANCH_OLD, current: false }] });
  assert.equal(got.current, null, 'the only row is not flagged current');

  // A bad build id or parent never becomes a proxy id; the version row stays.
  const loose = readRanchMaps(
    ranchManifestFile({
      current: RANCH_OLD.version,
      versions: [
        { ...RANCH_OLD, current: true, build: 'cm_s5_0123456789a' },
      ],
    }),
  );
  assert.deepEqual(loose, {
    current: RANCH_OLD.version,
    versions: [
      {
        ...RANCH_OLD,
        current: true,
        build: null,
        parent: 'adjusted_hb351',
      },
    ],
  });
  const badParent = readRanchMaps(
    ranchManifestFile({
      current: RANCH_OLD.version,
      versions: [{ ...RANCH_OLD, current: true, parent: 'a/b' }],
    }),
  );
  assert.equal(badParent.versions[0].parent, null);

  const many = Array.from({ length: 201 }, (_, i) => ({
    ...RANCH_OLD,
    version: `ranch-grow-${i}`,
  }));
  const capped = readRanchMaps(ranchManifestFile({ current: null, versions: many }));
  assert.equal(capped.versions.length, 200);
  assert.equal(capped.versions[199].version, 'ranch-grow-199');
});

test('readRanchMaps keeps only the first current row; a current mismatch means null', () => {
  const first = { ...RANCH_CURRENT };
  const second = { ...RANCH_OLD, current: true };
  const two = readRanchMaps(
    ranchManifestFile({ current: first.version, versions: [first, second] }),
  );
  assert.equal(two.current, first.version);
  assert.deepEqual(two.versions.map((v) => v.current), [true, false]);

  // current names a version that is not flagged current, or names nothing listed.
  for (const current of ['adjusted_hb351', 'ranch-gone', null]) {
    const got = readRanchMaps(
      ranchManifestFile({ current, versions: [RANCH_CURRENT, RANCH_OLD] }),
    );
    assert.equal(got.current, null, String(current));
    assert.deepEqual(got.versions.map((v) => v.current), [false, false]);
  }
  // Duplicate version names keep the first row.
  const dup = readRanchMaps(
    ranchManifestFile({
      current: RANCH_CURRENT.version,
      versions: [RANCH_CURRENT, { ...RANCH_CURRENT, photos: 1 }],
    }),
  );
  assert.deepEqual(dup.versions, [RANCH_CURRENT]);
});

test('readRanchMaps does not read unavailable_versions: the builds manifest owns it', () => {
  const block = {
    current: RANCH_CURRENT.version,
    versions: [RANCH_CURRENT, RANCH_OLD],
    unavailable_versions: {
      [RANCH_OLD.version]: 'COLMAP build failed',
      'not-listed': 'never shown',
    },
  };
  // The splat manifest's own copy is ignored so a stale duplicate can never
  // win over the builds manifest the models route reads.
  assert.deepEqual(readRanchMaps(ranchManifestFile(block)), {
    current: RANCH_CURRENT.version,
    versions: [RANCH_CURRENT, RANCH_OLD],
  });
});

test('readCoverageUnavailable reads sanitized reasons only from the builds manifest', () => {
  const got = readCoverageUnavailable(
    manifest([GOOD], {
      unavailable_versions: {
        [RANCH_OLD.version]: '  COLMAP\tbuild\r\nfailed  ',
        [RANCH_CURRENT.version]: 7,
        'bad id': 'refused',
        'not-listed': 'still returned here; the join filters it',
        ['y'.repeat(82)]: 'too long a version',
        'null-reason': null,
      },
    }),
  );
  assert.deepEqual(got, {
    [RANCH_OLD.version]: 'COLMAP build failed',
    'not-listed': 'still returned here; the join filters it',
  });

  // Missing/malformed file, schema or map is an empty map: no reasons.
  assert.deepEqual(readCoverageUnavailable(path.join(tmpdir(), 'no-such-cov-file')), {});
  assert.deepEqual(readCoverageUnavailable(undefined), {});
  assert.deepEqual(readCoverageUnavailable(rawFile('{nope')), {});
  assert.deepEqual(readCoverageUnavailable(manifest([GOOD], { schema: 'other/1' })), {});
  for (const unavailable of [null, [], 'x', 4]) {
    assert.deepEqual(
      readCoverageUnavailable(manifest([GOOD], { unavailable_versions: unavailable })),
      {},
      JSON.stringify(unavailable),
    );
  }

  // Long reasons are capped exactly like the server's tooltip copy.
  const long = readCoverageUnavailable(
    manifest([GOOD], { unavailable_versions: { [RANCH_OLD.version]: 'z'.repeat(500) } }),
  )[RANCH_OLD.version];
  assert.equal(long.length, COVERAGE_RANCH_REASON_MAX);
  assert.ok(long.endsWith('…'));
});

test('sanitizeRanchReason collapses control characters and caps the tooltip', () => {
  assert.equal(sanitizeRanchReason(' a\n\tb '), 'a b');
  assert.equal(sanitizeRanchReason('   '), null);
  assert.equal(sanitizeRanchReason(''), null);
  assert.equal(sanitizeRanchReason(7), null);
  assert.equal(sanitizeRanchReason(null), null);
  const long = sanitizeRanchReason('y'.repeat(500));
  assert.equal(long.length, COVERAGE_RANCH_REASON_MAX);
  assert.ok(long.endsWith('…'));
});

test('coverage asset caps are 64 MiB for cells and photos only', () => {
  assert.equal(COVERAGE_ASSET_LIMITS['cells.json'], 64 * 1024 * 1024);
  assert.equal(COVERAGE_ASSET_LIMITS['photos.json'], 64 * 1024 * 1024);
  assert.equal(COVERAGE_ASSET_LIMITS['model.json'], 2 * 1024 * 1024);
  assert.equal(COVERAGE_ASSET_LIMITS['points.bin'], 64 * 1024 * 1024);
  assert.equal(COVERAGE_ASSET_LIMITS.thumbs, 8 * 1024 * 1024);
  assert.equal(COVERAGE_ASSET_LIMITS.keepsets, 4 * 1024 * 1024);
  for (const name of ['cells.json', 'photos.json'])
    assert.equal(
      matchCoverageRoute(['s4_today', name]).maxBytes,
      64 * 1024 * 1024,
      name,
    );
  // A handler override is still honoured and is never turned off.
  assert.equal(
    matchCoverageRoute(['s4_today', 'cells.json'], { 'cells.json': 10 })
      .maxBytes,
    10,
  );
});

test('models route joins builds-manifest reasons into ranchMaps, never into splats', async () => {
  const block = { current: RANCH_CURRENT.version, versions: [RANCH_CURRENT, RANCH_OLD] };
  const s = await boot({
    readRanchMaps: () => block,
    readUnavailableVersions: () => ({
      [RANCH_OLD.version]: '  COLMAP\tbuild\r\nfailed  ',
      [RANCH_CURRENT.version]: 7,
      'not-listed': 'never shown',
      'bad id': 'refused',
    }),
    readSplats: () => [SPLAT],
  });
  const empty = await boot({
    readRanchMaps: () => block,
    readUnavailableVersions: () => ({}),
    readSplats: () => [SPLAT],
  });
  const broken = await boot({
    readRanchMaps: () => block,
    readUnavailableVersions: () => {
      throw new Error('SECRET-REASON-PATH');
    },
  });
  try {
    const r = await s.call('GET', '/models');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.ranchMaps, {
      ...block,
      unavailable_versions: { [RANCH_OLD.version]: 'COLMAP build failed' },
    });
    assert.deepEqual(r.json.splats, [
      { layer: SPLAT.layer, model: SPLAT.model, label: SPLAT.label, photos: SPLAT.photos },
    ]);
    assert.equal('unavailable_versions' in r.json.splats[0], false);

    // Nothing to say keeps the exact pre-tooltip block, even with a map reader.
    const none = await empty.call('GET', '/models');
    assert.deepEqual(none.json.ranchMaps, block);
    assert.equal('unavailable_versions' in none.json.ranchMaps, false);

    // A throwing reader is no reasons, never a failed listing.
    const bad = await broken.call('GET', '/models');
    assert.equal(bad.status, 200);
    assert.deepEqual(bad.json.ranchMaps, block);
    assert.ok(!bad.text.includes('SECRET-REASON-PATH'));
  } finally {
    await s.close();
    await empty.close();
    await broken.close();
  }
});

test('the builds manifest file feeds ranchMaps reasons and re-reads on change', async () => {
  const file = manifest([GOOD], {
    unavailable_versions: {
      [RANCH_OLD.version]: '  Overlay\tcopy to the NAS failed  ',
      'not-listed': 'never shown',
    },
  });
  const maps = ranchManifestFile({
    current: RANCH_CURRENT.version,
    versions: [RANCH_CURRENT, RANCH_OLD],
  });
  const s = await boot({
    env: { GEV_COVERAGE_BUILDS_FILE: file, GEV_SPLAT_CAMERAS_FILE: maps },
  });
  try {
    let r = await s.call('GET', '/models');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.builds.map((b) => b.id), [GOOD.id]);
    assert.deepEqual(r.json.ranchMaps, {
      current: RANCH_CURRENT.version,
      versions: [RANCH_CURRENT, RANCH_OLD],
      unavailable_versions: { [RANCH_OLD.version]: 'Overlay copy to the NAS failed' },
    });
    // The splat listing is exactly the pre-bridge rows: no reason leaks in.
    assert.deepEqual(r.json.splats, [
      { layer: SPLAT.layer, model: SPLAT.model, label: SPLAT.label, photos: SPLAT.photos },
    ]);
    assert.equal('unavailable_versions' in r.json.splats[0], false);

    // A republished manifest with new wording replaces the old reason.
    writeFileSync(
      file,
      JSON.stringify({
        schema: 'gev-coverage-builds/1',
        builds: [GOOD],
        unavailable_versions: { [RANCH_OLD.version]: 'Second reason' },
      }),
    );
    r = await s.call('GET', '/models');
    assert.deepEqual(r.json.ranchMaps.unavailable_versions, {
      [RANCH_OLD.version]: 'Second reason',
    });

    // A broken manifest removes the reasons along with the builds.
    writeFileSync(file, '{broken');
    r = await s.call('GET', '/models');
    assert.deepEqual(r.json.builds, []);
    assert.deepEqual(r.json.ranchMaps, {
      current: RANCH_CURRENT.version,
      versions: [RANCH_CURRENT, RANCH_OLD],
    });
  } finally {
    await s.close();
  }
});

test('models route lists ranchMaps only when a valid block exists', async () => {
  const block = { current: RANCH_CURRENT.version, versions: [RANCH_CURRENT, RANCH_OLD] };
  const none = await boot({ readRanchMaps: () => null });
  const some = await boot({ readRanchMaps: () => block });
  const broken = await boot({
    readRanchMaps: () => {
      throw new Error('SECRET-RANCH-PATH');
    },
  });
  try {
    const r0 = await none.call('GET', '/models');
    assert.equal(r0.json.ranchMaps, undefined);
    for (const suffix of ['', '/']) {
      const bare = await none.call('GET', suffix);
      assert.equal(bare.json.ranchMaps, undefined, suffix);
    }
    const r1 = await some.call('GET', '/models');
    assert.deepEqual(r1.json.ranchMaps, block);
    assert.deepEqual(r1.json.builds, []);
    assert.equal(r1.json.splats, undefined);
    const bare = await some.call('GET', '');
    assert.deepEqual(bare.json.ranchMaps, block);
    assert.equal(some.calls.length, 0, 'listing never touches upstream');
    // A reader that throws reads as "no ranch maps", never as a failure.
    const r2 = await broken.call('GET', '/models');
    assert.equal(r2.status, 200);
    assert.equal(r2.json.ranchMaps, undefined);
    assert.ok(!r2.text.includes('SECRET-RANCH-PATH'));
  } finally {
    await none.close();
    await some.close();
    await broken.close();
  }
});

test('a ranchMaps build id is not proxied unless the builds manifest lists it', async () => {
  const block = { current: RANCH_CURRENT.version, versions: [RANCH_CURRENT] };
  const s = await boot({
    readBuilds: () => [],
    readRanchMaps: () => block,
    fetchImpl: async () => jsonResponse({ id: RANCH_CURRENT.build }),
  });
  try {
    const r = await s.call('GET', `/${RANCH_CURRENT.build}/model.json`);
    assert.equal(r.status, 404);
    assert.equal(s.calls.length, 0);
    assert.equal(
      matchCoverageRoute([RANCH_CURRENT.build, 'model.json'], {}, new Set(), new Set()),
      null,
    );
  } finally {
    await s.close();
  }
  // Once the builds manifest lists one of these ids, only that one proxies.
  const unlisted = 'cm_s5_abcdef0123';
  const listedBlock = {
    current: RANCH_CURRENT.version,
    versions: [
      RANCH_CURRENT,
      { ...RANCH_OLD, build: unlisted },
    ],
  };
  const listed = await boot({
    readBuilds: () => [GOOD],
    readRanchMaps: () => listedBlock,
    fetchImpl: async () => jsonResponse({ id: GOOD.id }),
  });
  try {
    const ok = await listed.call('GET', `/${GOOD.id}/model.json`);
    assert.equal(ok.status, 200);
    const other = await listed.call('GET', `/${unlisted}/model.json`);
    assert.equal(other.status, 404, 'a different ranch build is still unlisted');
  } finally {
    await listed.close();
  }
});

test('the splat env var serves ranchMaps; the cache re-reads on a manifest change', async () => {
  const file = ranchManifestFile({
    current: RANCH_CURRENT.version,
    versions: [RANCH_CURRENT, RANCH_OLD],
  });
  const s = await boot({ env: { GEV_SPLAT_CAMERAS_FILE: file } });
  try {
    let r = await s.call('GET', '/models');
    assert.equal(r.json.ranchMaps.current, RANCH_CURRENT.version);
    assert.deepEqual(r.json.ranchMaps.versions.map((v) => v.version), [
      RANCH_CURRENT.version,
      RANCH_OLD.version,
    ]);
    writeFileSync(
      file,
      JSON.stringify({
        schema: 'gev-splat-cameras/1',
        layers: [SPLAT],
        ranch_maps: { current: RANCH_OLD.version, versions: [{ ...RANCH_OLD, current: true }] },
      }),
    );
    r = await s.call('GET', '/models');
    assert.deepEqual(r.json.ranchMaps, {
      current: RANCH_OLD.version,
      versions: [{ ...RANCH_OLD, current: true }],
    });
    writeFileSync(file, JSON.stringify({ schema: 'gev-splat-cameras/1', layers: [SPLAT] }));
    r = await s.call('GET', '/models');
    assert.equal(r.json.ranchMaps, undefined);
  } finally {
    await s.close();
  }
});

test('a ranch maps path or version never appears in failures or logs', async () => {
  const file = ranchManifestFile({
    current: 'RANCH-SECRET-VERSION',
    versions: [{ ...RANCH_CURRENT, version: 'RANCH-SECRET-VERSION' }],
  });
  const s = await boot({
    env: { GEV_SPLAT_CAMERAS_FILE: file },
    fetchImpl: async () => {
      throw new Error(`boom ${file} RANCH-SECRET-VERSION`);
    },
  });
  try {
    const r = await s.call('GET', `/${RANCH_CURRENT.build}/model.json`);
    assert.ok(r.status >= 400);
    assert.ok(!r.text.includes(file));
    assert.ok(!r.text.includes('RANCH-SECRET-VERSION'));
    const listing = await s.call('GET', '/models');
    assert.ok(!listing.text.includes(file));
    assert.ok(!JSON.stringify(s.logs).includes(file));
    assert.ok(!JSON.stringify(s.logs).includes('RANCH-SECRET-VERSION'));
  } finally {
    await s.close();
  }
});

// ---- NAS source: GEV_COVERAGE_SOURCE = nas (default) ----
const NAS_PHOTOS = {
  photos: [
    { name: 'a.jpg', placed: true },
    { name: 'b.jpg', placed: true },
    { name: 'c.jpg', placed: false },
  ],
};

function nasRoot() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cov-nas-root-'));
  tmpDirs.push(dir);
  return dir;
}

/** An overlay folder: data files, thumbs/, keepsets/ and the publish stamp. */
function nasOverlay(root, rel, { stamp = true, model = '{"label":"nas"}' } = {}) {
  const dir = path.join(root, ...rel.split('/'));
  mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
  mkdirSync(path.join(dir, 'keepsets'), { recursive: true });
  writeFileSync(path.join(dir, 'model.json'), model);
  writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(NAS_PHOTOS));
  writeFileSync(path.join(dir, 'cells.json'), '{"cells":[]}');
  writeFileSync(path.join(dir, 'points.bin'), Buffer.from([0, 1, 2, 3]));
  writeFileSync(path.join(dir, 'thumbs', 'a.jpg'), Buffer.from('nasjpeg'));
  if (stamp)
    writeFileSync(
      path.join(dir, 'cov-publish.json'),
      JSON.stringify({ schema: 'gev-cov-publish/1' }),
    );
  return dir;
}

function nasSet(dir, file, doc) {
  writeFileSync(path.join(dir, 'keepsets', `${file}.json`), JSON.stringify(doc));
  writeFileSync(
    path.join(dir, 'keepsets', `${file}.train_exclude.txt`),
    `${(doc.discard ?? []).join('\n')}\n`,
  );
}

test('the handler source defaults to nas from the environment alone', async () => {
  const root = nasRoot();
  nasOverlay(root, '_coverage/s4_today');
  const handler = createCoverageHandler({
    env: {
      GEV_TRUSTED_PROXIES: '127.0.0.1',
      GEV_COVERAGE_NAS_ROOT: root,
      GEV_COVERAGE_BUILDS_FILE: path.join(tmpdir(), 'no-such-coverage-builds.json'),
    },
    readToken: () => {
      throw new Error('the credential is not read in nas mode');
    },
    fetchImpl: async () => {
      throw new Error('nothing is fetched in nas mode');
    },
    logger: { error: () => {} },
  });
  const answer = await direct(
    handler,
    '/api/byrdit/coverage/s4_today/model.json',
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.text, '{"label":"nas"}');
});

test('nas mode serves every kind off the mount, with no credential and no fetch', async () => {
  const root = nasRoot();
  const dir = nasOverlay(root, '_coverage/s4_today');
  nasSet(dir, 'k1', {
    name: 'Keep one',
    file: 'k1',
    saved_at: '2026-11-20T10:00:00-0600',
    discard: ['a.jpg'],
    kept: 1,
    note: '',
  });
  let reads = 0;
  const s = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: root },
    readToken: () => {
      reads += 1;
      return TOKEN;
    },
  });
  try {
    const cases = [
      ['/s4_today/model.json', 'application/json; charset=utf-8', '{"label":"nas"}'],
      [
        '/s4_today/photos.json',
        'application/json; charset=utf-8',
        JSON.stringify(NAS_PHOTOS),
      ],
      ['/s4_today/cells.json', 'application/json; charset=utf-8', '{"cells":[]}'],
      ['/s4_today/keepsets/k1.json', 'application/json; charset=utf-8', null],
      [
        '/s4_today/keepsets/k1.train_exclude.txt',
        'text/plain; charset=utf-8',
        'a.jpg\n',
      ],
      ['/s4_today/thumbs/a.jpg', 'image/jpeg', 'nasjpeg'],
    ];
    for (const [suffix, type, text] of cases) {
      const r = await s.call('GET', suffix);
      assert.equal(r.status, 200, suffix);
      assert.equal(r.headers['content-type'], type, suffix);
      assert.equal(r.headers['x-content-type-options'], 'nosniff', suffix);
      assert.equal(r.headers['cache-control'], 'private, no-store', suffix);
      assert.equal(r.headers.location, undefined, suffix);
      if (text !== null) assert.equal(r.text, text, suffix);
      assert.ok(!r.text.includes(TOKEN), suffix);
    }
    const bin = await s.call('GET', '/s4_today/points.bin');
    assert.equal(bin.status, 200);
    assert.equal(bin.headers['content-type'], 'application/octet-stream');
    assert.deepEqual([...bin.buffer], [0, 1, 2, 3]);

    const list = await s.call('GET', '/s4_today/keepsets.json');
    assert.equal(list.status, 200);
    assert.equal(list.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(list.json, [
      {
        file: 'k1',
        name: 'Keep one',
        saved_at: '2026-11-20T10:00:00-0600',
        discarded: 1,
        kept: 1,
        note: '',
      },
    ]);

    assert.equal(reads, 0, 'the credential file is never read on the NAS path');
    assert.equal(s.calls.length, 0, 'nothing leaves the host');
    assert.ok(
      s.logs.every((args) => args.every((arg) => !String(arg).includes(TOKEN))),
    );
    assert.ok(
      s.logs.some((args) =>
        args.some(
          (arg) => String(arg) === 'coverage nas: s4_today from _coverage/s4_today',
        ),
      ),
      JSON.stringify(s.logs),
    );
    assert.ok(!JSON.stringify(s.logs).includes(root), 'no absolute path is logged');
  } finally {
    await s.close();
  }
});

test('nas mode serves compact cells/photos only to an opted-in client', async () => {
  const root = nasRoot();
  const dir = nasOverlay(root, '_coverage/s4_today');
  const cells = { cells: [{ id: 'a' }, { id: 'b' }] };
  const photos = { photos: [{ name: 'a.jpg', placed: true }] };
  const cellsEnv = {
    schema: 'gev-cov-compact/1',
    kind: 'cells',
    n: 2,
    k: { encoding: 'delta-varint-b64', n: 2, data: 'AAQ=' },
    photos: { encoding: 'zzd-varint-b64', n: 2, count: 2, data: 'AQIBAg==' },
  };
  const photosEnv = {
    schema: 'gev-cov-compact/1',
    kind: 'photos',
    doc: { model: 's4_today' },
    n: 1,
    columns: ['name', 'placed'],
    values: [['a.jpg'], [true]],
  };
  writeFileSync(path.join(dir, 'cells.json'), JSON.stringify(cells));
  writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(photos));
  writeFileSync(path.join(dir, 'cells.compact.json'), JSON.stringify(cellsEnv));
  writeFileSync(path.join(dir, 'photos.compact.json'), JSON.stringify(photosEnv));
  const old = new Date(Date.now() - 60_000);
  utimesSync(path.join(dir, 'cells.json'), old, old);
  utimesSync(path.join(dir, 'photos.json'), old, old);
  const s = await boot({ env: { GEV_COVERAGE_NAS_ROOT: root } });
  try {
    // No opt-in header: the untouched raw documents, exactly as before.
    const c = await s.call('GET', '/s4_today/cells.json');
    assert.equal(c.status, 200);
    assert.deepEqual(c.json, cells);
    const p = await s.call('GET', '/s4_today/photos.json');
    assert.equal(p.status, 200);
    assert.deepEqual(p.json, photos);

    // Opt-in: the compact envelope, same route and content type.
    const opted = await s.call('GET', '/s4_today/cells.json', {
      headers: { 'x-gev-cov-compact': '1' },
    });
    assert.equal(opted.status, 200);
    assert.equal(opted.headers['content-type'], 'application/json; charset=utf-8');
    assert.deepEqual(opted.json, cellsEnv);
    assert.equal(s.calls.length, 0, 'the sidecar is read locally');

    // Auth is unchanged: no identity is refused before any filesystem work.
    const anon = await s.call('GET', '/s4_today/cells.json', {
      user: undefined,
      headers: { 'x-gev-cov-compact': '1' },
    });
    assert.equal(anon.status, 401);
    assert.deepEqual(anon.json, { error: 'no-identity' });
    assert.ok(!anon.text.includes(TOKEN));
  } finally {
    await s.close();
  }
});

test('a builds row nas value picks the ranch folder; an invalid one falls back', async () => {
  const root = nasRoot();
  const rel = `ranch_site/ranch-grow-1127-235038-a04b91/cov/${GOOD.id}`;
  nasOverlay(root, rel, { model: '{"label":"ranch"}' });
  nasOverlay(root, `_coverage/${GOOD.id}`, { model: '{"label":"flat"}' });
  const s = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: root },
    readBuilds: () => [{ ...GOOD, nas: rel }],
  });
  const invalid = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: root },
    // Names another overlay: refused, so the fixed _coverage folder serves.
    readBuilds: () => [{ ...GOOD, nas: '_coverage/cm_s5_ffffffffff' }],
  });
  try {
    const r = await s.call('GET', `/${GOOD.id}/model.json`);
    assert.equal(r.status, 200);
    assert.equal(r.text, '{"label":"ranch"}');
    const flat = await invalid.call('GET', `/${GOOD.id}/model.json`);
    assert.equal(flat.status, 200);
    assert.equal(flat.text, '{"label":"flat"}');

    // The nas value is never listed to the browser.
    const listed = await s.call('GET', '/models');
    assert.equal(listed.json.builds[0].id, GOOD.id);
    assert.equal('nas' in listed.json.builds[0], false);
    assert.ok(!listed.text.includes('ranch_site'));
    assert.equal(s.calls.length + invalid.calls.length, 0);
  } finally {
    await s.close();
    await invalid.close();
  }
});

test('an overlay without the publish stamp is nas-missing, not half a model', async () => {
  const root = nasRoot();
  nasOverlay(root, '_coverage/s6_shop800', { stamp: false });
  const s = await boot({ env: { GEV_COVERAGE_NAS_ROOT: root } });
  try {
    const r = await s.call('GET', '/s6_shop800/model.json');
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, {
      error: 'nas-missing',
      message: 'Map data is not on the NAS yet',
    });
    assert.equal(s.calls.length, 0, 'nas mode never falls back to the proxy');
  } finally {
    await s.close();
  }
});

test('a missing NAS root is nas-unreachable 503 and is logged as a nas code', async () => {
  const root = path.join(nasRoot(), 'no-such-root');
  const s = await boot({ env: { GEV_COVERAGE_NAS_ROOT: root } });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, {
      error: 'nas-unreachable',
      message: 'Map storage is not reachable',
    });
    assert.equal(s.calls.length, 0);
    assert.ok(!r.text.includes(root));
    assert.ok(
      s.logs.some((args) => args.includes('coverage nas: nas-unreachable')),
      JSON.stringify(s.logs),
    );
    assert.ok(!JSON.stringify(s.logs).includes(root));
  } finally {
    await s.close();
  }
});

test('a hung NAS mount is 503 within the deadline and never fetches', async () => {
  const reader = createNasReader({
    root: '/mnt/never',
    timeoutMs: 20,
    fsImpl: { realpath: () => new Promise(() => {}) },
    logger: { info() {}, error() {} },
  });
  const s = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: '/mnt/never' },
    nasReader: reader,
  });
  try {
    const started = Date.now();
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'nas-unreachable');
    assert.ok(Date.now() - started < 5000, 'the request is bounded, not hung');
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('a symlink out of the overlay is not an asset', async () => {
  const root = nasRoot();
  const dir = nasOverlay(root, '_coverage/s4_today');
  const secret = path.join(root, 'outside-secret.txt');
  writeFileSync(secret, 'SECRET-OUTSIDE-CONTENT');
  symlinkSync(secret, path.join(dir, 'thumbs', 'escape.jpg'));
  const s = await boot({ env: { GEV_COVERAGE_NAS_ROOT: root } });
  try {
    const r = await s.call('GET', '/s4_today/thumbs/escape.jpg');
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'not-found');
    assert.ok(!r.text.includes('SECRET-OUTSIDE-CONTENT'));
  } finally {
    await s.close();
  }
});

test('an overlay file over its cap is nas-too-large 502', async () => {
  const root = nasRoot();
  nasOverlay(root, '_coverage/s4_today');
  const s = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: root },
    limits: { 'model.json': 4 },
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 502);
    assert.deepEqual(r.json, {
      error: 'nas-too-large',
      message: 'The map data file is too large',
    });
    assert.ok(
      s.logs.some((args) => args.includes('coverage nas: nas-too-large')),
      JSON.stringify(s.logs),
    );
  } finally {
    await s.close();
  }
});

test('keep set POST: the owner saves 201, a repeat takes -2, others are refused', async () => {
  const root = nasRoot();
  const dir = nasOverlay(root, '_coverage/s4_today');
  const s = await boot({ env: { GEV_COVERAGE_NAS_ROOT: root } });
  const owner = { headers: { 'x-requested-with': 'gev' }, user: 'byrdit' };
  try {
    const first = await s.call('POST', '/s4_today/keepsets', {
      ...owner,
      body: { name: 'Keep Set', discard: ['b.jpg'], note: 'note' },
    });
    assert.equal(first.status, 201);
    assert.deepEqual(first.json, {
      ok: true,
      file: 'Keep-Set',
      kept: 1,
      discarded: 1,
    });
    const saved = JSON.parse(
      readFileSync(path.join(dir, 'keepsets', 'Keep-Set.json'), 'utf8'),
    );
    assert.equal(saved.name, 'Keep Set');
    assert.equal(saved.model, 's4_today');
    assert.equal(saved.photos, 2);
    assert.equal(saved.kept, 1);
    assert.deepEqual(saved.discard, ['b.jpg']);
    assert.equal(saved.note, 'note');
    assert.equal(
      readFileSync(
        path.join(dir, 'keepsets', 'Keep-Set.train_exclude.txt'),
        'utf8',
      ),
      'b.jpg\n',
    );

    const twice = await s.call('POST', '/s4_today/keepsets', {
      ...owner,
      body: { name: 'Keep Set', discard: [] },
    });
    assert.equal(twice.status, 201);
    assert.equal(twice.json.file, 'Keep-Set-2');
    assert.equal(existsSync(path.join(dir, 'keepsets', 'Keep-Set-2.json')), true);
    assert.equal(
      readFileSync(path.join(dir, 'keepsets', 'Keep-Set.json'), 'utf8'),
      JSON.stringify(saved, null, 1),
      'the first set is untouched',
    );

    // Someone other than the owner, and bodies the server cannot accept.
    const foreign = await s.call('POST', '/s4_today/keepsets', {
      body: { name: 'Nope', discard: [] },
      headers: { 'x-requested-with': 'gev' },
    });
    assert.equal(foreign.status, 403);
    assert.deepEqual(foreign.json, {
      error: 'owner-only',
      message: 'Only the owner can save keep sets',
    });
    assert.equal(existsSync(path.join(dir, 'keepsets', 'Nope.json')), false);

    for (const body of [
      { name: 'Keep', discard: ['missing.jpg'] },
      { name: 'x!', discard: [] },
      { name: 'Keep', discard: 'a.jpg' },
      { note: 'no name' },
    ]) {
      const bad = await s.call('POST', '/s4_today/keepsets', { ...owner, body });
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.deepEqual(bad.json, {
        error: 'bad-keepset',
        message: 'The keep set is invalid',
      });
    }
    assert.equal(s.calls.length, 0, 'the NAS path never fetches');
  } finally {
    await s.close();
  }
});

test('the keepsets list is newest first and skips the sets it cannot read', async () => {
  const root = nasRoot();
  const dir = nasOverlay(root, '_coverage/s4_today');
  nasSet(dir, 'old', {
    name: 'Old',
    file: 'old',
    saved_at: '2026-11-01T10:00:00-0600',
    discard: [],
    kept: 2,
    note: '',
  });
  nasSet(dir, 'new', {
    name: 'New',
    file: 'new',
    saved_at: '2026-11-28T10:00:00-0600',
    discard: ['a.jpg'],
    kept: 1,
    note: 'n',
  });
  writeFileSync(path.join(dir, 'keepsets', 'broken.json'), '{nope');
  const s = await boot({ env: { GEV_COVERAGE_NAS_ROOT: root } });
  try {
    const r = await s.call('GET', '/s4_today/keepsets.json');
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.json.map((row) => row.file),
      ['new', 'old'],
    );
    assert.equal(r.json[0].discarded, 1);
    assert.equal(r.json[1].note, '');
  } finally {
    await s.close();
  }
});

test('an unlisted model id is still 404 and touches neither the NAS nor the proxy', async () => {
  const root = nasRoot();
  nasOverlay(root, '_coverage/not_listed');
  const s = await boot({ env: { GEV_COVERAGE_NAS_ROOT: root } });
  try {
    for (const suffix of [
      '/not_listed/model.json',
      '/cm_s5_aaaaaaaaaa/model.json',
      '/evil/model.json',
    ]) {
      const r = await s.call('GET', suffix);
      assert.equal(r.status, 404, suffix);
      assert.equal(r.json.error, 'not-found', suffix);
    }
    assert.equal(s.calls.length, 0);
  } finally {
    await s.close();
  }
});

test('nas-then-proxy falls back once per request and serves the proxy body', async () => {
  const root = nasRoot();
  nasOverlay(root, '_coverage/s6_shop800', { stamp: false });
  const s = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: root },
    source: 'nas-then-proxy',
    fetchImpl: async () => jsonResponse({ from: 'proxy' }),
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { from: 'proxy' });
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0].url, `${UPSTREAM}/s4_today/model.json`);
    const fallbacks = () =>
      s.logs.filter((args) =>
        args.some((arg) =>
          String(arg).startsWith('coverage nas: nas-missing, proxy fallback'),
        ),
      );
    assert.equal(fallbacks().length, 1, JSON.stringify(s.logs));
    // An unpublished overlay is a fallback too: one line each, never two.
    const second = await s.call('GET', '/s6_shop800/model.json');
    assert.equal(second.status, 200);
    assert.equal(fallbacks().length, 2);
    assert.equal(s.calls.length, 2);
  } finally {
    await s.close();
  }
  // A reachable NAS that has the overlay is used and the proxy is not asked.
  const full = nasRoot();
  nasOverlay(full, '_coverage/s4_today');
  const direct = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: full },
    source: 'nas-then-proxy',
    fetchImpl: async () => jsonResponse({ from: 'proxy' }),
  });
  try {
    const r = await direct.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 200);
    assert.equal(r.text, '{"label":"nas"}');
    assert.equal(direct.calls.length, 0);
    assert.ok(!JSON.stringify(direct.logs).includes('proxy fallback'));
  } finally {
    await direct.close();
  }
});

test('proxy mode ignores the NAS even when the overlay is there', async () => {
  const root = nasRoot();
  nasOverlay(root, '_coverage/s4_today');
  const s = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: root },
    source: 'proxy',
    fetchImpl: async () => jsonResponse({ from: 'proxy' }),
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { from: 'proxy' });
    assert.equal(s.calls.length, 1);
    assert.ok(!JSON.stringify(s.logs).includes('coverage nas:'));
  } finally {
    await s.close();
  }
});

test('nas-then-proxy falls back only for nas-missing and nas-unreachable', async () => {
  // An unreachable NAS is the second fallback case: the mount is gone, so the
  // old proxy still answers.
  const gone = path.join(nasRoot(), 'no-such-root');
  const down = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: gone },
    source: 'nas-then-proxy',
    fetchImpl: async () => jsonResponse({ from: 'proxy' }),
  });
  try {
    const r = await down.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { from: 'proxy' });
    assert.equal(down.calls.length, 1);
    assert.ok(
      down.logs.some((args) =>
        args.some(
          (arg) => String(arg) === 'coverage nas: nas-unreachable, proxy fallback',
        ),
      ),
      JSON.stringify(down.logs),
    );
  } finally {
    await down.close();
  }

  // Any other NAS failure is the answer: it is neither retried nor proxied.
  const root = nasRoot();
  nasOverlay(root, '_coverage/s4_today');
  const big = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: root },
    source: 'nas-then-proxy',
    limits: { 'model.json': 4 },
    fetchImpl: async () => jsonResponse({ from: 'proxy' }),
  });
  try {
    const r = await big.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 502);
    assert.equal(r.json.error, 'nas-too-large');
    assert.equal(big.calls.length, 0, 'nas-too-large never falls back');
  } finally {
    await big.close();
  }
});

test('nas-then-proxy never falls back for a keep set save', async () => {
  const root = nasRoot();
  // The overlay is not on the NAS (no stamp): a GET would fall back, a POST
  // must not (its body may already be read, and S3 refuses saves from S4).
  nasOverlay(root, '_coverage/s4_today', { stamp: false });
  const s = await boot({
    env: { GEV_COVERAGE_NAS_ROOT: root },
    source: 'nas-then-proxy',
    fetchImpl: async () => jsonResponse({ ok: true }, 201),
  });
  try {
    const r = await s.call('POST', '/s4_today/keepsets', {
      headers: { 'x-requested-with': 'gev' },
      user: 'byrdit',
      body: { name: 'Keep', discard: [] },
    });
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'nas-missing');
    assert.equal(s.calls.length, 0, 'a save is never proxied');
  } finally {
    await s.close();
  }
});

test('the origin is an alias in the code; the private settings file names the real one, or nothing is served', async () => {
  assert.equal(COVERAGE_ORIGIN_ENV, 'GEV_COVERAGE_ORIGIN');
  // unset, empty, malformed, with a path, credentials, query or another scheme: no origin at all
  for (const env of [
    {},
    { GEV_COVERAGE_ORIGIN: '' },
    { GEV_COVERAGE_ORIGIN: 'not a url' },
    { GEV_COVERAGE_ORIGIN: 'http://u:p@203.0.113.9:1' },
    { GEV_COVERAGE_ORIGIN: 'http://203.0.113.9:1/x' },
    { GEV_COVERAGE_ORIGIN: 'http://203.0.113.9:1/?a=b' },
    { GEV_COVERAGE_ORIGIN: 'ftp://203.0.113.9:1' },
  ])
    assert.equal(coverageOrigin(env), null, JSON.stringify(env));
  assert.equal(
    coverageOrigin({ GEV_COVERAGE_ORIGIN: ' http://203.0.113.9:1/ ' }),
    'http://203.0.113.9:1',
  );
  // the handler really calls the configured origin, and only it
  const s = await boot({
    env: { GEV_COVERAGE_ORIGIN: 'http://203.0.113.9:8791' },
    fetchImpl: async () => jsonResponse({ ok: true }),
  });
  try {
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 200);
    assert.equal(s.calls[0].url, `http://203.0.113.9:8791/${TOKEN}/cov/s4_today/model.json`);
  } finally {
    await s.close();
  }
});

test('an unset origin fails closed: 503, no credential read, no request, one fixed log line', async () => {
  let reads = 0;
  const s = await boot({
    env: { GEV_COVERAGE_ORIGIN: undefined },
    readToken: () => {
      reads += 1;
      return TOKEN;
    },
  });
  try {
    // The local listing needs no origin and still answers.
    const models = await s.call('GET', '/models');
    assert.equal(models.status, 200);
    const r = await s.call('GET', '/s4_today/model.json');
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'coverage-unavailable');
    assert.equal(s.calls.length, 0, 'nothing is fetched');
    assert.equal(reads, 0, 'the credential is not touched');
    assert.deepEqual(s.logs, [['coverage origin: not configured']]);
    assert.ok(!r.text.includes('203.0.113'));
  } finally {
    await s.close();
  }
});

test('a malformed origin fails closed: 503 and no request, value never logged', async () => {
  for (const value of ['not a url', 'ftp://203.0.113.9:1']) {
    const s = await boot({ env: { GEV_COVERAGE_ORIGIN: value } });
    try {
      const r = await s.call('GET', '/s4_today/model.json');
      assert.equal(r.status, 503, value);
      assert.equal(r.json.error, 'coverage-unavailable', value);
      assert.equal(s.calls.length, 0, value);
      assert.equal(s.logs.length, 1, value);
      assert.equal(s.logs[0][0], 'coverage origin: not configured', value);
      assert.ok(!JSON.stringify(s.logs).includes(value), 'the setting is never logged');
      assert.ok(!r.text.includes(value));
    } finally {
      await s.close();
    }
  }
});
