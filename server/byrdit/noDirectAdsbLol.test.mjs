import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_DIRECT_ADSBLOL_FLAG,
  directAdsbLolBlocked,
} from './noDirectAdsbLol.js';
import { adsbLolProxy } from '../providers/aircraft/adsb-lol.js';
import { gnssIntegrityProxy } from '../providers/gnssIntegrity.js';

/** t_c3225889: GEV_NO_DIRECT_ADSBLOL=1, the app never calls api.adsb.lol. */

test('flag parsing: exactly "1"', () => {
  assert.equal(directAdsbLolBlocked({}), false);
  assert.equal(directAdsbLolBlocked({ [NO_DIRECT_ADSBLOL_FLAG]: '0' }), false);
  assert.equal(
    directAdsbLolBlocked({ [NO_DIRECT_ADSBLOL_FLAG]: 'true' }),
    false,
  );
  assert.equal(directAdsbLolBlocked({ [NO_DIRECT_ADSBLOL_FLAG]: ' 1 ' }), true);
});

async function withFlag(value, fn) {
  const prev = process.env[NO_DIRECT_ADSBLOL_FLAG];
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...args) => {
    calls.push(String(args[0]));
    throw new Error('network must not be touched');
  };
  if (value === undefined) delete process.env[NO_DIRECT_ADSBLOL_FLAG];
  else process.env[NO_DIRECT_ADSBLOL_FLAG] = value;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
    if (prev === undefined) delete process.env[NO_DIRECT_ADSBLOL_FLAG];
    else process.env[NO_DIRECT_ADSBLOL_FLAG] = prev;
  }
}

function mount() {
  let handler;
  const plugin = adsbLolProxy();
  plugin.configureServer({
    middlewares: { use: (_route, h) => (handler = h) },
  });
  return handler;
}

async function call(handler) {
  let done;
  const finished = new Promise((r) => (done = r));
  const res = {
    status: 0,
    headers: {},
    body: '',
    writeHead(s, h) {
      this.status = s;
      this.headers = h;
    },
    end(b) {
      this.body = b;
      done();
    },
  };
  await handler({ url: '/', method: 'GET', headers: {} }, res, () => done());
  await finished;
  return res;
}

test('/api/military proxy: 503 and zero fetches with the flag', async () => {
  await withFlag('1', async (calls) => {
    const res = await call(mount());
    assert.equal(res.status, 503);
    assert.equal(res.headers['X-Feed-Reason'], 'direct_adsblol_disabled');
    assert.equal(calls.length, 0);
  });
});

test('/api/military proxy: without the flag it still reaches for the upstream', async () => {
  await withFlag(undefined, async (calls) => {
    await call(mount());
    assert.deepEqual(calls, ['https://api.adsb.lol/v2/mil']);
  });
});

test('GNSS integrity proxy: no fetch with the flag, a fetch without it', async () => {
  const fetchCalls = [];
  const proxy = () =>
    gnssIntegrityProxy({
      fetchImpl: async (url) => {
        fetchCalls.push(String(url));
        throw new Error('stub');
      },
    });
  const url = '/?lat=31.5&lon=-97.1';
  async function ask() {
    let handler;
    proxy().configureServer({ middlewares: { use: (_r, h) => (handler = h) } });
    let done;
    const finished = new Promise((r) => (done = r));
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) {
        this.headers[k] = v;
      },
      writeHead(s, h) {
        this.statusCode = s;
        Object.assign(this.headers, h);
      },
      end() {
        done();
      },
    };
    await handler(
      {
        url,
        method: 'GET',
        headers: {},
        socket: { remoteAddress: '127.0.0.1' },
      },
      res,
      () => done(),
    );
    await Promise.race([finished, new Promise((r) => setTimeout(r, 500))]);
    return res;
  }
  await withFlag('1', async () => {
    await ask();
    assert.equal(fetchCalls.length, 0);
  });
  await withFlag(undefined, async () => {
    await ask();
    assert.equal(fetchCalls.length, 1);
  });
});

async function openSkyRegional(t, flag) {
  const keep = {};
  for (const [k, v] of Object.entries({
    OPENSKY_CLIENT_ID: undefined,
    OPENSKY_CLIENT_SECRET: undefined,
    OPENSKY_AUTH_MODE: 'anon',
    OPENSKY_USERNAME: undefined,
    OPENSKY_PASSWORD: undefined,
    [NO_DIRECT_ADSBLOL_FLAG]: flag,
  })) {
    keep[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(keep)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    if (String(url).includes('/states/'))
      return new Response('', { status: 503 });
    throw new Error(`Unexpected URL: ${url}`);
  });
  const fresh = await import(
    `../providers/aircraft/opensky.js?noDirect=${Math.random()}`
  );
  let handler;
  fresh.openSkyProxy().configureServer({
    middlewares: {
      use: (route, h) => route === '/api/flights' && (handler = h),
    },
  });
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    writeHead(s, h = {}) {
      this.statusCode = s;
      for (const [k, v] of Object.entries(h)) this.setHeader(k, v);
    },
    end(b) {
      this.body = b;
    },
  };
  await handler({ url: '/?lat=30&lon=-97', method: 'GET', headers: {} }, res);
  assert.ok(calls.length > 0, 'the OpenSky states call was attempted');
  return calls;
}

test('OpenSky regional point fallback: no adsb.lol call with the flag', async (t) => {
  const calls = await openSkyRegional(t, '1');
  assert.equal(
    calls.some((u) => u.includes('adsb.lol')),
    false,
    'never api.adsb.lol',
  );
});

test('OpenSky regional point fallback: without the flag it still asks adsb.lol (control)', async (t) => {
  const calls = await openSkyRegional(t, undefined);
  assert.equal(
    calls.filter((u) => u.startsWith('https://api.adsb.lol/v2/lat/')).length,
    1,
  );
});
