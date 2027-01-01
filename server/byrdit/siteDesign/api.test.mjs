// Byrd-IT site design API: the flag, the mounts, identity, CSRF, per-user
// isolation, the size cap, config reads and the buildings proxy.
//
// Requests go through a real http server so identity is decided by the real
// socket peer and the real header, exactly as in production. Every design is
// synthetic; every upstream is a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../planLibrary/store.js';
import { createConfigReader } from './config.js';
import {
  API_PREFIX,
  MAX_DESIGN_BYTES,
  createSiteDesignHandler,
  designMeta,
  designWording,
} from './api.js';
import { BuildingsError } from './buildings.js';
import {
  PLUGIN_NAME,
  SITE_DESIGN_META_NAME,
  siteDesignEnabled,
  siteDesignPlugins,
} from './index.js';

const DESIGN = {
  schema: 1,
  kind: 'gev-site-design',
  name: 'Depot',
  units: 'ft',
  anchor: { lon: -97.7, lat: 30.3 },
  buildings: [],
  cameras: [],
  view: { coverage: true, bands: true, volumes: true, names: true },
};

const baseEnv = (extra = {}) => ({
  GEV_TRUSTED_PROXIES: '127.0.0.1',
  ...extra,
});

async function boot({
  store,
  env = baseEnv(),
  config,
  buildings,
  settingsOverride,
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gev-site-design-api-'));
  const overrideDir = path.join(
    dir,
    settingsOverride ? 'override' : 'no-override',
  );
  if (settingsOverride) {
    await fs.mkdir(overrideDir, { recursive: true });
    await fs.writeFile(
      path.join(overrideDir, 'settings.json'),
      JSON.stringify(settingsOverride),
    );
  }
  const settings = store ?? createStore({ root: path.join(dir, 'designs') });
  const reader =
    config ??
    createConfigReader({
      overrideDir,
      log: () => {},
    });
  const handler = createSiteDesignHandler({
    store: settings,
    config: reader,
    buildings: buildings ?? {
      pull: async (request) => ({
        version: 'fake-version',
        truncated: false,
        buildings: [],
        request,
      }),
    },
    env,
    log: () => {},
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
    const headers = { ...(options.headers ?? {}) };
    if (options.user !== undefined) headers['x-gev-user'] = options.user;
    if (options.csrf !== false && method !== 'GET')
      headers['x-requested-with'] = 'gev';
    if (options.origin !== undefined) headers.origin = options.origin;
    let payload = options.body;
    if (payload !== undefined && typeof payload !== 'string') {
      payload = JSON.stringify(payload);
      headers['content-type'] = 'application/json';
    }
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: `${API_PREFIX}${suffix}`,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              /* not every answer is JSON */
            }
            resolve({
              status: res.statusCode,
              headers: res.headers,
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
    dir,
    handler,
    port,
    server,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

/** Drive the middleware directly, for targets the http client will not send. */
function direct(handler, url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve) => {
    const answer = { nexted: 0 };
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(name, value) {
        this.headers[String(name).toLowerCase()] = value;
      },
      end(text) {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        answer.res = {
          status: this.statusCode,
          headers: this.headers,
          text: text ?? '',
          json,
        };
        resolve(answer);
      },
    };
    handler(
      { method, url, headers, socket: { remoteAddress: '127.0.0.1' } },
      res,
      () => {
        answer.nexted += 1;
        resolve(answer);
      },
    );
  });
}

test('flag: off means no plugin at all, on means dev and preview mounts', async (t) => {
  assert.equal(siteDesignEnabled({}), false);
  assert.equal(siteDesignEnabled({ GEV_BYRDIT_SITE_DESIGN: '0' }), false);
  assert.equal(siteDesignEnabled({ GEV_BYRDIT_SITE_DESIGN: 'true' }), false);
  assert.equal(siteDesignEnabled({ GEV_BYRDIT_SITE_DESIGN: ' 1' }), true);
  assert.deepEqual(siteDesignPlugins({ env: {} }), []);
  assert.deepEqual(
    siteDesignPlugins({ env: { GEV_BYRDIT_SITE_DESIGN: '0' } }),
    [],
  );

  const flagRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gev-sd-flag-'));
  t.after(() => fs.rm(flagRoot, { recursive: true, force: true }));
  const [plugin, ...rest] = siteDesignPlugins({
    env: { GEV_BYRDIT_SITE_DESIGN: '1' },
    store: createStore({
      root: flagRoot,
    }),
  });
  assert.equal(rest.length, 0);
  assert.equal(plugin.name, PLUGIN_NAME);
  assert.equal(typeof plugin.configureServer, 'function');
  assert.equal(typeof plugin.configurePreviewServer, 'function');
  const mounted = [];
  const server = { middlewares: { use: (fn) => mounted.push(fn) } };
  plugin.configureServer(server);
  plugin.configurePreviewServer(server);
  assert.equal(mounted.length, 2);
  assert.equal(mounted[0], mounted[1]);
  const tags = plugin.transformIndexHtml();
  assert.deepEqual(tags, [
    {
      tag: 'meta',
      attrs: { name: SITE_DESIGN_META_NAME, content: '1' },
      injectTo: 'head',
    },
  ]);
});

test('identity: no identity is 401 for designs, {library:false} for /me', async () => {
  const app = await boot();
  try {
    assert.deepEqual((await app.call('GET', '/me')).json, { library: false });
    const list = await app.call('GET', '/designs');
    assert.equal(list.status, 401);
    assert.deepEqual(list.json, { error: 'no-identity' });
    assert.equal(
      (
        await app.call('POST', '/designs', {
          body: { name: 'x', design: DESIGN },
        })
      ).status,
      401,
    );
    assert.equal(
      (await app.call('GET', '/designs/p_0123456789abcdef')).status,
      401,
    );
    // A pull needs an identity too: an anonymous client must not be able to
    // hold one of the two pull slots (and the CPU) forever.
    const pull = await app.call(
      'GET',
      '/buildings?west=-97.7005&south=30.2995&east=-97.6995&north=30.3005',
    );
    assert.equal(pull.status, 401);
    assert.deepEqual(pull.json, { error: 'no-identity' });
    // /config is the one route that answers an anonymous caller.
    assert.equal((await app.call('GET', '/config')).status, 200);
  } finally {
    await app.close();
  }
});

test('identity: a peer outside GEV_TRUSTED_PROXIES has no library, header or not', async () => {
  const app = await boot({ env: {} });
  try {
    assert.deepEqual((await app.call('GET', '/me', { user: 'Alice' })).json, {
      library: false,
    });
    assert.equal(
      (await app.call('GET', '/designs', { user: 'Alice' })).status,
      401,
    );
  } finally {
    await app.close();
  }
});

test('identity: a malformed user name is refused, never repaired', async () => {
  const app = await boot();
  try {
    for (const user of ['byrdit/../x', 'a b', '', 'x'.repeat(64)]) {
      const me = await app.call('GET', '/me', { user });
      assert.deepEqual(me.json, { library: false }, user);
    }
  } finally {
    await app.close();
  }
});

test('config: settings, cameras and warnings come back without identity', async () => {
  const app = await boot();
  try {
    const answer = await app.call('GET', '/config');
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.equal(answer.json.settings.units, 'ft');
    assert.ok(answer.json.cameras.models.length >= 10);
    assert.deepEqual(answer.json.warnings, []);
  } finally {
    await app.close();
  }
});

test('designs: CSRF proof is required for every write', async () => {
  const app = await boot();
  try {
    const csrf = await app.call('POST', '/designs', {
      user: 'Alice',
      csrf: false,
      body: { name: 'Depot', design: DESIGN },
    });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.json.error, 'csrf');
    const foreign = await app.call('POST', '/designs', {
      user: 'Alice',
      origin: 'https://evil.example',
      body: { name: 'Depot', design: DESIGN },
    });
    assert.equal(foreign.status, 403);
    // A browser-sent Origin must be this very server: scheme aside, the host
    // (with its port) has to match the Host header.
    const sameOrigin = await app.call('POST', '/designs', {
      user: 'Alice',
      origin: `http://127.0.0.1:${app.port}`,
      body: { name: 'Depot', design: DESIGN },
    });
    assert.equal(sameOrigin.status, 201, sameOrigin.text);
  } finally {
    await app.close();
  }
});

test('designs: create, list, open, save, trash — meta is five fields, always', async () => {
  const app = await boot();
  try {
    const created = await app.call('POST', '/designs', {
      user: 'Alice',
      body: { name: 'Depot', design: DESIGN },
    });
    assert.equal(created.status, 201, created.text);
    const meta = created.json.meta;
    assert.deepEqual(Object.keys(meta).sort(), [
      'createdAt',
      'id',
      'name',
      'updatedAt',
      'version',
    ]);
    assert.equal(meta.name, 'Depot');
    assert.equal(meta.version, 1);
    assert.match(meta.id, /^p_[0-9a-f]{16}$/);

    const list = await app.call('GET', '/designs', { user: 'Alice' });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.designs, [meta]);

    const opened = await app.call('GET', `/designs/${meta.id}`, {
      user: 'Alice',
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.meta.id, meta.id);
    assert.equal(opened.json.design.kind, 'gev-site-design');
    assert.equal(opened.json.design.anchor.lon, -97.7);

    const saved = await app.call('PUT', `/designs/${meta.id}`, {
      user: 'Alice',
      body: { name: 'Depot 2', design: { ...DESIGN, name: 'Depot 2' } },
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json.meta.version, 2);
    assert.equal(saved.json.meta.name, 'Depot 2');

    const renamed = await app.call('PUT', `/designs/${meta.id}`, {
      user: 'Alice',
      body: { design: DESIGN },
    });
    assert.equal(
      renamed.json.meta.name,
      'Depot 2',
      'a name is left alone when not given',
    );

    const removed = await app.call('DELETE', `/designs/${meta.id}`, {
      user: 'Alice',
    });
    assert.equal(removed.status, 200);
    assert.equal(
      (await app.call('GET', '/designs', { user: 'Alice' })).json.designs
        .length,
      0,
    );
    // Trashed: gone from reads, refused for writes.
    assert.equal(
      (await app.call('GET', `/designs/${meta.id}`, { user: 'Alice' })).status,
      404,
    );
    const put = await app.call('PUT', `/designs/${meta.id}`, {
      user: 'Alice',
      body: { design: DESIGN },
    });
    assert.equal(put.status, 409);
    assert.match(put.json.message, /design/i);
    assert.equal(put.json.message.toLowerCase().includes('plan'), false);
    assert.equal(
      (await app.call('DELETE', `/designs/${meta.id}`, { user: 'Alice' }))
        .status,
      404,
    );
  } finally {
    await app.close();
  }
});

test('designs: one user never sees another user’s designs', async () => {
  const app = await boot();
  try {
    const created = await app.call('POST', '/designs', {
      user: 'Alice',
      body: { name: 'Alice site', design: DESIGN },
    });
    const id = created.json.meta.id;
    assert.equal(
      (await app.call('GET', '/designs', { user: 'Bob' })).json.designs.length,
      0,
    );
    assert.equal(
      (await app.call('GET', `/designs/${id}`, { user: 'Bob' })).status,
      404,
    );
    // Admin is not a way in here: a customer's site is the customer's.
    const admin = await app.call('GET', `/designs/${id}?owner=alice`, {
      user: 'byrdit',
    });
    assert.equal(admin.status, 404);
    const bobPut = await app.call('PUT', `/designs/${id}`, {
      user: 'Bob',
      body: { design: DESIGN },
    });
    assert.equal(bobPut.status, 404);
    assert.equal(
      (await app.call('GET', `/designs/${id}`, { user: 'Alice' })).status,
      200,
    );
  } finally {
    await app.close();
  }
});

test('designs: an id that is not one of ours is 404, never a path', async () => {
  const app = await boot();
  try {
    for (const id of [
      '..%2F..%2Fetc',
      '../../etc/passwd',
      'p_0123456789ABCDEF',
      'p_short',
      '%00',
      'counter.json',
    ]) {
      const answer = await app.call('GET', `/designs/${id}`, { user: 'Alice' });
      assert.equal(answer.status, 404, id);
      assert.equal(answer.json.error, 'not-found');
      assert.equal(answer.text.includes('etc'), false);
      assert.equal(answer.text.includes('counter'), false);
    }
  } finally {
    await app.close();
  }
});

test('designs: a bad document is 400, an empty name is 400, both in design words', async () => {
  const app = await boot();
  try {
    const bad = await app.call('POST', '/designs', {
      user: 'Alice',
      body: { name: 'Depot', design: { schema: 0 } },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'bad-design');

    const newer = await app.call('POST', '/designs', {
      user: 'Alice',
      body: { name: 'Depot', design: { schema: 99 } },
    });
    assert.equal(newer.status, 400);
    assert.equal(newer.json.error, 'newer-schema');

    const unnamed = await app.call('POST', '/designs', {
      user: 'Alice',
      body: { name: '', design: DESIGN },
    });
    assert.equal(unnamed.status, 400);
    assert.equal(unnamed.json.error, 'name-required');
    assert.equal(unnamed.json.message, 'A design needs a name');
  } finally {
    await app.close();
  }
});

test('designs: the body cap is 1 MiB', async () => {
  const app = await boot();
  try {
    const huge = { ...DESIGN, name: 'x'.repeat(MAX_DESIGN_BYTES + 1024) };
    const answer = await app.call('POST', '/designs', {
      user: 'Alice',
      body: { name: 'Depot', design: huge },
    });
    assert.equal(answer.status, 413);
    assert.equal(answer.json.error, 'too-large');
    // Nothing was written on the way out.
    assert.equal(
      (await app.call('GET', '/designs', { user: 'Alice' })).json.designs
        .length,
      0,
    );
  } finally {
    await app.close();
  }
});

test('designs: a body that is not JSON is refused as such', async () => {
  const app = await boot();
  try {
    const answer = await app.call('POST', '/designs', {
      user: 'Alice',
      body: '{nope',
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(answer.status, 400);
    assert.equal(answer.json.error, 'bad-json');
  } finally {
    await app.close();
  }
});

test('buildings: box errors are 400, an unreachable layer is 503 with no URL', async () => {
  const seen = [];
  const app = await boot({
    buildings: {
      pull: async (request) => {
        seen.push(request);
        if (request.west === -97.9) {
          throw new BuildingsError(
            'buildings-unavailable',
            'The buildings layer is not answering',
            503,
          );
        }
        return { version: 'v1', truncated: false, buildings: [] };
      },
    },
  });
  try {
    const bad = await app.call('GET', '/buildings?west=-97.7&south=30.3', {
      user: 'Alice',
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'bad-box');

    const large = await app.call(
      'GET',
      '/buildings?west=-98&south=30.3&east=-97.9&north=30.4',
      { user: 'Alice' },
    );
    assert.equal(large.status, 400);
    // The box is refused before anything is pulled.
    assert.equal(seen.length, 0);

    const down = await app.call(
      'GET',
      '/buildings?west=-97.9&south=30.3&east=-97.899&north=30.301',
      { user: 'Alice' },
    );
    assert.equal(down.status, 503);
    assert.equal(down.json.error, 'buildings-unavailable');
    assert.equal(down.text.includes('secret'), false);
    assert.equal(down.text.includes('token'), false);

    const ok = await app.call(
      'GET',
      '/buildings?west=-97.7005&south=30.2995&east=-97.6995&north=30.3005',
      { user: 'Alice' },
    );
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.version, 'v1');
    assert.equal(ok.json.buildings.length, 0);
    // The settings' own cap is what the puller is given.
    assert.equal(seen[seen.length - 1].maxBuildings, 200);
  } finally {
    await app.close();
  }
});

test('errors: a thrown handler error is 500 with no internals', async () => {
  const app = await boot({
    buildings: {
      pull: async () => {
        throw new Error('EACCES /srv/private/buildings.glb');
      },
    },
  });
  try {
    const answer = await app.call(
      'GET',
      '/buildings?west=-97.7005&south=30.2995&east=-97.6995&north=30.3005',
      { user: 'Alice' },
    );
    assert.equal(answer.status, 500);
    assert.equal(answer.json.error, 'internal');
    assert.equal(answer.text.includes('/srv'), false);
  } finally {
    await app.close();
  }
});

test('routing: other paths fall through, a malformed target of ours is 400', async () => {
  const app = await boot();
  try {
    // Another feature's URL and a broken escape that is not ours both pass on.
    for (const url of ['/api/byrdit/plans/me', '/elsewhere/%zz']) {
      const answer = await direct(app.handler, url);
      assert.equal(answer.nexted, 1, url);
    }
    // A target we cannot even parse, but that is unmistakably ours, is 400.
    const broken = await direct(
      app.handler,
      '/api/byrdit/site-design/designs/%zz',
    );
    assert.equal(broken.res.status, 400);
    assert.equal(broken.res.json.error, 'bad-target');
    assert.equal(broken.nexted, 0);
  } finally {
    await app.close();
  }
});

test('meta and wording: the store’s plan language is reworded, nothing else changes', () => {
  assert.equal(designWording('No such plan'), 'No such design');
  assert.equal(
    designWording('Too many plans: delete some first'),
    'Too many designs: delete some first',
  );
  assert.equal(
    designWording('Restore the plan before saving'),
    'Restore the design before saving',
  );
  assert.deepEqual(
    designMeta({
      id: 'p_0123456789abcdef',
      name: 'x',
      version: 2,
      createdAt: 1,
      updatedAt: 2,
      missionNo: 7,
      status: 'planned',
    }),
    {
      id: 'p_0123456789abcdef',
      name: 'x',
      version: 2,
      createdAt: 1,
      updatedAt: 2,
    },
  );
});

test('HEAD: a GET is also a HEAD, with the same status and headers and no body', async () => {
  const app = await boot();
  try {
    for (const [path_, user] of [
      ['/config', undefined],
      ['/me', undefined],
      ['/designs', 'Alice'],
    ]) {
      const get = await app.call('GET', path_, { user });
      const head = await app.call('HEAD', path_, { user });
      assert.equal(head.status, get.status, `status of ${path_}`);
      assert.equal(head.text, '', `body of ${path_}`);
      assert.equal(
        head.headers['content-type'],
        get.headers['content-type'],
        `content-type of ${path_}`,
      );
      assert.equal(head.headers['content-length'], String(get.text.length));
    }
    const pull = await app.call(
      'HEAD',
      '/buildings?west=-97.7005&south=30.2995&east=-97.6995&north=30.3005',
      { user: 'Alice' },
    );
    assert.equal(pull.status, 405, 'a HEAD never pulls');
  } finally {
    await app.close();
  }
});

test('buildings: pulls over server.maxConcurrentPulls are 429 busy, and recover', async () => {
  let started = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const app = await boot({
    buildings: {
      pull: async () => {
        started += 1;
        await gate;
        return { version: 'v1', truncated: false, buildings: [] };
      },
    },
  });
  const small =
    '/buildings?west=-97.7005&south=30.2995&east=-97.6995&north=30.3005';
  try {
    const first = app.call('GET', small, { user: 'Alice' });
    const second = app.call('GET', small, { user: 'Alice' });
    // Both are inside the puller before the third arrives.
    for (let i = 0; i < 400 && started < 2; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(started, 2);
    const third = await app.call('GET', small, { user: 'Alice' });
    assert.equal(third.status, 429);
    assert.equal(third.json.error, 'busy');
    // Nothing about the edge is in the refusal.
    assert.equal(/https?:|[0-9]{1,3}\.[0-9]{1,3}\./.test(third.text), false);
    release();
    for (const answer of await Promise.all([first, second]))
      assert.equal(answer.status, 200);
    // The count is back to zero: the next pull is served, not refused.
    assert.equal((await app.call('GET', small, { user: 'Alice' })).status, 200);
  } finally {
    release();
    await app.close();
  }
});

test('buildings: the concurrency cap is server.maxConcurrentPulls, read per request', async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let entered;
  const inside = new Promise((resolve) => (entered = resolve));
  const app = await boot({
    settingsOverride: { server: { maxConcurrentPulls: 1 } },
    buildings: {
      pull: async () => {
        entered();
        await held;
        return { version: 'v1', truncated: false, buildings: [] };
      },
    },
  });
  const small =
    '/buildings?west=-97.7005&south=30.2995&east=-97.6995&north=30.3005';
  try {
    const first = app.call('GET', small, { user: 'Alice' });
    await inside;
    assert.equal((await app.call('GET', small, { user: 'Alice' })).status, 429);
    // The method is checked before the busy check: a HEAD sent while the only
    // slot is taken is still the documented 405, not a 429 about a pull it
    // would never have made.
    assert.equal(
      (await app.call('HEAD', small, { user: 'Alice' })).status,
      405,
    );
    release();
    assert.equal((await first).status, 200);
  } finally {
    release();
    await app.close();
  }
});

test('buildings: one pull limit, the smaller of pull.maxBuildings and server.maxPullBuildings', async () => {
  const seen = [];
  const app = await boot({
    settingsOverride: {
      pull: { maxBuildings: 40 },
      server: { maxPullBuildings: 25 },
    },
    buildings: {
      pull: async (request) => {
        seen.push(request);
        return { version: 'v1', truncated: false, buildings: [] };
      },
    },
  });
  const small =
    '/buildings?west=-97.7005&south=30.2995&east=-97.6995&north=30.3005';
  try {
    assert.equal((await app.call('GET', small, { user: 'Alice' })).status, 200);
    assert.equal(seen[0].maxBuildings, 25);
  } finally {
    await app.close();
  }
  // And the other way round: neither setting is the dead one.
  const flipped = await boot({
    settingsOverride: {
      pull: { maxBuildings: 30 },
      server: { maxPullBuildings: 90 },
    },
    buildings: {
      pull: async (request) => {
        seen.push(request);
        return { version: 'v1', truncated: false, buildings: [] };
      },
    },
  });
  try {
    assert.equal(
      (await flipped.call('GET', small, { user: 'Alice' })).status,
      200,
    );
    assert.equal(seen[seen.length - 1].maxBuildings, 30);
  } finally {
    await flipped.close();
  }
});

test('body: a stalled request body is dropped with 408 after server.bodyTimeoutMs', async () => {
  const app = await boot({
    settingsOverride: { server: { bodyTimeoutMs: 500 } },
  });
  try {
    const status = await new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: app.port,
          method: 'POST',
          path: `${API_PREFIX}/designs`,
          headers: {
            'x-gev-user': 'Alice',
            'x-requested-with': 'gev',
            'content-type': 'application/json',
            // Declared but never sent: the handler has to give up on its own.
            'content-length': '64',
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on('error', reject);
      // Headers go out, the body never does, and the timeout is the only way
      // this request can end.
      request.flushHeaders?.();
    });
    assert.equal(status, 408);
  } finally {
    await app.close();
  }
});

test('body: the size cap is server.maxDesignBytes, read per request', async () => {
  const app = await boot({
    settingsOverride: { server: { maxDesignBytes: 2048 } },
  });
  try {
    const config = await app.call('GET', '/config');
    assert.equal(config.json.settings.server.maxDesignBytes, 2048);
    // Well under 1 MiB, well over the 2 KiB override.
    const tooBig = { ...DESIGN, name: 'x'.repeat(4096) };
    const answer = await app.call('POST', '/designs', {
      user: 'Alice',
      body: { name: 'Depot', design: tooBig },
    });
    assert.equal(answer.status, 413);
    assert.equal(answer.json.error, 'too-large');
    // A design that fits still saves.
    const ok = await app.call('POST', '/designs', {
      user: 'Alice',
      body: { name: 'Depot', design: DESIGN },
    });
    assert.equal(ok.status, 201);
  } finally {
    await app.close();
  }
});
