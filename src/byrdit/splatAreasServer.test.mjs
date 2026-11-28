// Byrd-IT splat build areas: identity, storage layout, validation, permissions,
// CSRF, limits and the on-disk contract. Real HTTP over loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  AREAS_DIR_ENV,
  createStore,
  defaultRoot,
} from '../../server/byrdit/splatAreas/store.js';
import { createSplatAreasHandler } from '../../server/byrdit/splatAreas/api.js';

const PREFIX = '/api/byrdit/splat-areas';
const ACRE_M2 = 4046.8564224;
const DEG = Math.PI / 180;

/** A box given SW, SE, NE, NW, the order the UI sends. */
function box(west, south, east, north) {
  return {
    kind: 'box',
    ring: [
      { lon: west, lat: south },
      { lon: east, lat: south },
      { lon: east, lat: north },
      { lon: west, lat: north },
    ],
  };
}

// An independent copy of the measurement so the stored acres are not trusted
// just because the store computed them.
function metersPerDegree(latDeg) {
  const phi = latDeg * DEG;
  return {
    lat:
      111132.92 -
      559.82 * Math.cos(2 * phi) +
      1.175 * Math.cos(4 * phi) -
      0.0023 * Math.cos(6 * phi),
    lon:
      111412.84 * Math.cos(phi) -
      93.5 * Math.cos(3 * phi) +
      0.118 * Math.cos(5 * phi),
  };
}

// Re-wrapping longitudes can leave a trailing float digit; compare with a
// tolerance rather than demanding bit-identical decimals.
function assertBbox(actual, expected) {
  for (const key of ['west', 'south', 'east', 'north']) {
    assert.ok(
      Math.abs(actual[key] - expected[key]) < 1e-9,
      `${key}: ${actual[key]} ~ ${expected[key]}`,
    );
  }
}

function expectedAcres(ring) {
  const wrap = (lon) => {
    const wrapped = ((lon % 360) + 360) % 360;
    return wrapped > 180 ? wrapped - 360 : wrapped;
  };
  const lon0 = ring[0].lon;
  const unwrapped = ring.map((p) => lon0 + wrap(p.lon - lon0));
  const meanLat = ring.reduce((s, p) => s + p.lat, 0) / ring.length;
  const meanLon = unwrapped.reduce((s, lon) => s + lon, 0) / unwrapped.length;
  const m = metersPerDegree(meanLat);
  const xy = ring.map((p, i) => ({
    x: (unwrapped[i] - meanLon) * m.lon,
    y: (p.lat - meanLat) * m.lat,
  }));
  let twice = 0;
  for (let i = 0; i < xy.length; i += 1) {
    const a = xy[i];
    const b = xy[(i + 1) % xy.length];
    twice += a.x * b.y - b.x * a.y;
  }
  return Math.round((Math.abs(twice) / 2 / ACRE_M2) * 100) / 100;
}

async function boot({ trusted = '127.0.0.1', now, env = {} } = {}) {
  const root = mkdtempSync(
    path.join(process.env.TMPDIR ?? tmpdir(), 'gevsplat-'),
  );
  const store = createStore({ root, now });
  const handler = createSplatAreasHandler({
    store,
    env: { GEV_TRUSTED_PROXIES: trusted, ...env },
  });
  const server = http.createServer((req, res) =>
    handler(req, res, () => {
      res.statusCode = 404;
      res.end('next');
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, p, { user, body, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const h = { 'x-requested-with': 'gev', ...headers };
      if (user !== undefined) h['x-gev-user'] = user;
      if (data) h['content-type'] = 'application/json';
      const req = http.request(
        { host: '127.0.0.1', port, method, path: `${PREFIX}${p}`, headers: h },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode, json, text });
          });
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  return {
    root,
    store,
    call,
    port,
    handler,
    close: async () => {
      await new Promise((r) => server.close(r));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const AREA_FIELDS = [
  'schema',
  'id',
  'name',
  'note',
  'created_at',
  'updated_at',
  'author',
  'updated_by',
  'shape',
  'acres',
  'bbox',
];

test('no identity: /me says no areas, everything else is 401', async () => {
  const s = await boot();
  try {
    const me = await s.call('GET', '/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.json, { areas: false });
    assert.equal((await s.call('GET', '')).status, 401);
    assert.equal(
      (
        await s.call('POST', '', {
          body: { name: 'x', shape: box(0, 0, 1, 1) },
        })
      ).status,
      401,
    );
    assert.equal((await s.call('GET', '/sa_0000000000000000')).status, 401);
    // Nothing was read or written.
    assert.deepEqual(s.store.list(), []);
    assert.equal(existsSync(s.root), true, 'the temp root itself exists');
    assert.deepEqual(readdirSync(s.root), [], 'but the store wrote nothing');
  } finally {
    await s.close();
  }
});

test('header from an UNTRUSTED peer is ignored', async () => {
  const s = await boot({ trusted: '10.9.9.9' });
  try {
    assert.equal((await s.call('GET', '', { user: 'byrdit' })).status, 401);
    assert.equal(
      (await s.call('GET', '/me', { user: 'byrdit' })).json.areas,
      false,
    );
    const made = await s.call('POST', '', {
      user: 'byrdit',
      body: { name: 'x', shape: box(-95, 32.6, -94.99, 32.61) },
    });
    assert.equal(made.status, 401);
    assert.deepEqual(readdirSync(s.root), []);
  } finally {
    await s.close();
  }
});

test('create box: exact file and fields, acres and bbox', async () => {
  const s = await boot();
  try {
    const shape = box(-94.95, 32.6, -94.94, 32.61);
    const r = await s.call('POST', '', {
      user: 'alice',
      body: { name: '  East pasture  ', note: '  a note  ', shape },
    });
    assert.equal(r.status, 201);
    const area = r.json.area;
    assert.match(area.id, /^sa_[0-9a-f]{16}$/);
    assert.equal(area.name, 'East pasture');
    assert.equal(area.note, 'a note');
    assert.equal(area.author, 'alice');
    assert.equal(area.updated_by, 'alice');
    assert.equal(area.schema, 'gev-splat-area/1');

    const file = path.join(s.root, `${area.id}.json`);
    assert.ok(existsSync(file), 'one JSON file per area, named by id');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(doc), AREA_FIELDS);
    assert.deepEqual(doc, area);
    assert.deepEqual(doc.shape, shape);

    // 0.01 deg x 0.01 deg near lat 32.6 is about 1.04e6 m2, roughly 257 acres.
    const expected = expectedAcres(shape.ring);
    assert.ok(
      Math.abs(doc.acres - expected) / expected < 0.01,
      `acres ${doc.acres} within 1% of ${expected}`,
    );
    assert.ok(doc.acres > 200 && doc.acres < 320, `acres ${doc.acres}`);
    assertBbox(doc.bbox, {
      west: -94.95,
      south: 32.6,
      east: -94.94,
      north: 32.61,
    });
    assert.ok(doc.created_at);
    assert.ok(doc.updated_at);
    assert.equal(new Date(doc.created_at).toISOString(), doc.created_at);
    assert.deepEqual(readdirSync(s.root), [`${area.id}.json`], 'no temp files');
  } finally {
    await s.close();
  }
});

test('create polygon: exact fields, acres and bbox', async () => {
  const s = await boot();
  try {
    const shape = {
      kind: 'polygon',
      ring: [
        { lon: -94.951, lat: 32.599 },
        { lon: -94.948, lat: 32.599 },
        { lon: -94.949, lat: 32.602 },
      ],
    };
    const r = await s.call('POST', '', {
      user: 'alice',
      body: { name: 'Triangle', shape },
    });
    assert.equal(r.status, 201);
    const doc = JSON.parse(
      readFileSync(path.join(s.root, `${r.json.area.id}.json`), 'utf8'),
    );
    assert.deepEqual(Object.keys(doc), AREA_FIELDS);
    assert.equal(doc.shape.kind, 'polygon');
    assert.deepEqual(doc.shape.ring, shape.ring);
    const expected = expectedAcres(shape.ring);
    assert.ok(
      Math.abs(doc.acres - expected) / expected < 0.01,
      `acres ${doc.acres} within 1% of ${expected}`,
    );
    assertBbox(doc.bbox, {
      west: -94.951,
      south: 32.599,
      east: -94.948,
      north: 32.602,
    });
  } finally {
    await s.close();
  }
});

test('client-sent id, author, acres and created_at are ignored', async () => {
  const s = await boot();
  try {
    const r = await s.call('POST', '', {
      user: 'alice',
      body: {
        id: 'sa_ffffffffffffffff',
        author: 'mallory',
        acres: 99999,
        created_at: '1999-01-01T00:00:00.000Z',
        updated_by: 'mallory',
        name: 'mine',
        shape: box(-94.95, 32.6, -94.94, 32.61),
      },
    });
    assert.equal(r.status, 201);
    const area = r.json.area;
    assert.notEqual(area.id, 'sa_ffffffffffffffff');
    assert.equal(area.author, 'alice');
    assert.equal(area.updated_by, 'alice');
    assert.notEqual(area.acres, 99999);
    assert.notEqual(area.created_at, '1999-01-01T00:00:00.000Z');
  } finally {
    await s.close();
  }
});

test('list is newest updated_at first', async () => {
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  const s = await boot({ now: () => (clock += 1000) });
  try {
    const shape = box(-94.95, 32.6, -94.94, 32.61);
    for (const name of ['A', 'B', 'C']) {
      await s.call('POST', '', { user: 'alice', body: { name, shape } });
    }
    const r = await s.call('GET', '', { user: 'bob' });
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.json.areas.map((a) => a.name),
      ['C', 'B', 'A'],
    );
  } finally {
    await s.close();
  }
});

test('get returns the stored area', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: { name: 'A', shape: box(-94.95, 32.6, -94.94, 32.61) },
    });
    const id = made.json.area.id;
    const got = await s.call('GET', `/${id}`, { user: 'bob' });
    assert.equal(got.status, 200);
    assert.deepEqual(got.json.area, made.json.area);
    const missing = await s.call('GET', '/sa_0000000000000000', {
      user: 'bob',
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'not-found');
  } finally {
    await s.close();
  }
});

test('PATCH rename/note and a shape change recomputes acres and bbox', async () => {
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  const s = await boot({ now: () => (clock += 1000) });
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: {
        name: 'Small',
        note: 'before',
        shape: box(-94.95, 32.6, -94.949, 32.601),
      },
    });
    const id = made.json.area.id;
    const smallAcres = made.json.area.acres;

    const ren = await s.call('PATCH', `/${id}`, {
      user: 'alice',
      body: { name: 'Bigger', note: 'after' },
    });
    assert.equal(ren.status, 200);
    assert.equal(ren.json.area.name, 'Bigger');
    assert.equal(ren.json.area.note, 'after');
    assert.equal(ren.json.area.updated_by, 'alice');
    assert.ok(ren.json.area.updated_at > ren.json.area.created_at);
    assert.equal(ren.json.area.acres, smallAcres, 'no shape, no remeasure');

    const bigger = box(-94.95, 32.6, -94.93, 32.62);
    const resized = await s.call('PATCH', `/${id}`, {
      user: 'alice',
      body: { shape: bigger },
    });
    assert.equal(resized.status, 200);
    assert.ok(resized.json.area.acres > smallAcres * 10);
    assert.equal(resized.json.area.acres, expectedAcres(bigger.ring));
    assertBbox(resized.json.area.bbox, {
      west: -94.95,
      south: 32.6,
      east: -94.93,
      north: 32.62,
    });

    // A reshape keeps the size limits of a new area, and a refused one
    // leaves the file as it was.
    const tooBig = await s.call('PATCH', `/${id}`, {
      user: 'alice',
      body: { shape: box(-96, 32, -94, 34) },
    });
    assert.equal(tooBig.status, 400);
    assert.equal(tooBig.json.error, 'too-large');
    const tooSmall = await s.call('PATCH', `/${id}`, {
      user: 'alice',
      body: { shape: box(-94.95, 32.6, -94.94999, 32.60001) },
    });
    assert.equal(tooSmall.status, 400);
    assert.equal(tooSmall.json.error, 'too-small');
    const kept = await s.call('GET', `/${id}`, { user: 'alice' });
    assert.equal(kept.json.area.acres, expectedAcres(bigger.ring));

    // Nothing to change is refused; so is blanking the name.
    const empty = await s.call('PATCH', `/${id}`, { user: 'alice', body: {} });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, 'nothing-to-change');
    const blank = await s.call('PATCH', `/${id}`, {
      user: 'alice',
      body: { name: '   ' },
    });
    assert.equal(blank.status, 400);
    assert.equal(blank.json.error, 'name-required');
  } finally {
    await s.close();
  }
});

test('only the author or the admin may PATCH or DELETE', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: { name: 'A', shape: box(-94.95, 32.6, -94.94, 32.61) },
    });
    const id = made.json.area.id;

    const bobPatch = await s.call('PATCH', `/${id}`, {
      user: 'bob',
      body: { name: 'hacked' },
    });
    assert.equal(bobPatch.status, 403);
    assert.equal(bobPatch.json.error, 'forbidden');
    const bobDelete = await s.call('DELETE', `/${id}`, { user: 'bob' });
    assert.equal(bobDelete.status, 403);

    const adminPatch = await s.call('PATCH', `/${id}`, {
      user: 'byrdit',
      body: { name: 'renamed by admin' },
    });
    assert.equal(adminPatch.status, 200);
    assert.equal(adminPatch.json.area.name, 'renamed by admin');
    assert.equal(adminPatch.json.area.author, 'alice');
    assert.equal(adminPatch.json.area.updated_by, 'byrdit');

    const adminDelete = await s.call('DELETE', `/${id}`, { user: 'byrdit' });
    assert.equal(adminDelete.status, 200);
    assert.equal(adminDelete.json.deleted, true);
  } finally {
    await s.close();
  }
});

test('DELETE moves the file to deleted/ and it leaves the list', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: { name: 'A', shape: box(-94.95, 32.6, -94.94, 32.61) },
    });
    const id = made.json.area.id;
    const del = await s.call('DELETE', `/${id}`, { user: 'alice' });
    assert.equal(del.status, 200);
    assert.deepEqual(del.json, { deleted: true, id });

    assert.equal(existsSync(path.join(s.root, `${id}.json`)), false);
    const moved = path.join(s.root, 'deleted', `${id}.json`);
    assert.ok(existsSync(moved), 'the file is kept under deleted/');
    const doc = JSON.parse(readFileSync(moved, 'utf8'));
    assert.equal(doc.id, id);
    assert.ok(doc.deleted_at);
    assert.equal(doc.deleted_by, 'alice');

    assert.deepEqual(
      (await s.call('GET', '', { user: 'alice' })).json.areas,
      [],
    );
    assert.equal(
      (await s.call('GET', `/${id}`, { user: 'alice' })).status,
      404,
    );
  } finally {
    await s.close();
  }
});

test('bad ids and path traversal write nothing outside the root', async () => {
  const s = await boot();
  const texts = [];
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: { name: 'A', shape: box(-94.95, 32.6, -94.94, 32.61) },
    });
    const id = made.json.area.id;
    const attempts = [
      ['GET', '/../x'],
      ['GET', '/sa_..'],
      ['GET', '/%2e%2e'],
      ['GET', '/sa_0000000000000000%2F..'],
      ['GET', '/sa_000000000000000000'],
      ['PATCH', '/../x', { name: 'x' }],
      ['PATCH', '/sa_..', { name: 'x' }],
      ['DELETE', '/../x'],
      ['DELETE', '/sa_..'],
      ['DELETE', '/sa_0000000000000000%2F..'],
    ];
    for (const [method, p, body] of attempts) {
      const r = await s.call(method, p, { user: 'alice', body });
      assert.ok([400, 404].includes(r.status), `${method} ${p} -> ${r.status}`);
      texts.push(r.text);
    }
    assert.deepEqual(
      readdirSync(s.root).filter((n) => n.endsWith('.json')),
      [`${id}.json`],
      'only the one real area file exists',
    );
    assert.equal(existsSync(path.join(s.root, 'x.json')), false);
    assert.equal(existsSync(path.join(path.dirname(s.root), 'x.json')), false);
    for (const text of texts) {
      assert.ok(!text.includes(s.root), `no root path leaked: ${text}`);
    }
  } finally {
    await s.close();
  }
});

test('CSRF: writes need X-Requested-With and a same-origin Origin', async () => {
  const s = await boot();
  const texts = [];
  try {
    const body = { name: 'x', shape: box(-94.95, 32.6, -94.94, 32.61) };
    const missing = await s.call('POST', '', {
      user: 'alice',
      body,
      headers: { 'x-requested-with': '' },
    });
    assert.equal(missing.status, 403);
    assert.equal(missing.json.error, 'csrf');
    texts.push(missing.text);
    const foreign = await s.call('POST', '', {
      user: 'alice',
      body,
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(foreign.status, 403);
    texts.push(foreign.text);
    const wrongPort = await s.call('POST', '', {
      user: 'alice',
      body,
      headers: { origin: `http://127.0.0.1:${s.port + 1}` },
    });
    assert.equal(wrongPort.status, 403);
    texts.push(wrongPort.text);
    const same = await s.call('POST', '', {
      user: 'alice',
      body,
      headers: { origin: `http://127.0.0.1:${s.port}` },
    });
    assert.equal(same.status, 201, 'the same origin is accepted');
    // PATCH and DELETE are guarded too.
    const id = same.json.area.id;
    const patch = await s.call('PATCH', `/${id}`, {
      user: 'alice',
      body: { name: 'y' },
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(patch.status, 403);
    texts.push(patch.text);
    const del = await s.call('DELETE', `/${id}`, {
      user: 'alice',
      headers: { 'x-requested-with': '' },
    });
    assert.equal(del.status, 403);
    texts.push(del.text);
    for (const text of texts) {
      assert.ok(!text.includes(s.root), `no root path leaked: ${text}`);
    }
  } finally {
    await s.close();
  }
});

test('validation errors are 400 with clear codes', async () => {
  const s = await boot();
  const texts = [];
  try {
    const good = box(-94.95, 32.6, -94.94, 32.61);
    const cases = [
      [{ name: '', shape: good }, 'name-required'],
      [{ name: '   ', shape: good }, 'name-required'],
      [{ name: 'x' }, 'bad-shape'],
      [{ name: 'x', shape: { kind: 'circle', ring: good.ring } }, 'bad-shape'],
      [
        {
          name: 'x',
          shape: {
            kind: 'polygon',
            ring: [
              { lon: 0, lat: 0 },
              { lon: 1, lat: 0 },
            ],
          },
        },
        'bad-shape',
      ],
      [
        {
          name: 'x',
          shape: {
            kind: 'polygon',
            ring: [
              { lon: 200, lat: 0 },
              { lon: 1, lat: 0 },
              { lon: 0, lat: 1 },
            ],
          },
        },
        'bad-shape',
      ],
      [
        {
          name: 'x',
          shape: {
            kind: 'box',
            ring: [...good.ring, { lon: -94.949, lat: 32.6 }],
          },
        },
        'bad-shape',
      ],
      [
        {
          name: 'x',
          shape: box(0, -45, 179, 45),
        },
        'too-large',
      ],
      [
        {
          name: 'x',
          shape: {
            kind: 'polygon',
            ring: [
              { lon: 0, lat: 0 },
              { lon: 0.001, lat: 0 },
              { lon: 0.002, lat: 0 },
            ],
          },
        },
        'too-small',
      ],
    ];
    for (const [body, code] of cases) {
      const r = await s.call('POST', '', { user: 'alice', body });
      assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${r.status}`);
      assert.equal(r.json.error, code, JSON.stringify(body));
      texts.push(r.text);
    }
    assert.deepEqual(s.store.list(), [], 'no invalid area was written');
    for (const text of texts) {
      assert.ok(!text.includes(s.root), `no root path leaked: ${text}`);
    }

    // NaN cannot survive JSON, so it is checked at the store boundary.
    assert.throws(
      () =>
        s.store.create('alice', {
          name: 'x',
          shape: {
            kind: 'polygon',
            ring: [
              { lon: NaN, lat: 0 },
              { lon: 1, lat: 0 },
              { lon: 0, lat: 1 },
            ],
          },
        }),
      (error) => error.code === 'bad-shape' && error.status === 400,
    );
  } finally {
    await s.close();
  }
});

test('body over 256 KiB is 413', async () => {
  const s = await boot();
  try {
    const r = await s.call('POST', '', {
      user: 'alice',
      body: {
        name: 'big',
        shape: box(-94.95, 32.6, -94.94, 32.61),
        blob: 'x'.repeat(300 * 1024),
      },
    });
    assert.equal(r.status, 413);
    assert.equal(r.json.error, 'too-large');
    assert.ok(!r.text.includes(s.root));
    assert.deepEqual(s.store.list(), []);
  } finally {
    await s.close();
  }
});

test('defaultRoot honours only an absolute GEV_SPLAT_AREAS_DIR', () => {
  const fallback = path.join(homedir(), 'gev-data', 'splat-areas');
  assert.equal(defaultRoot({}), fallback);
  assert.equal(defaultRoot({ [AREAS_DIR_ENV]: 'relative/dir' }), fallback);
  assert.equal(defaultRoot({ [AREAS_DIR_ENV]: '' }), fallback);
  const absolute = path.join(tmpdir(), 'gev-splat-areas-test');
  assert.equal(defaultRoot({ [AREAS_DIR_ENV]: absolute }), absolute);
});

test('atomic writes leave no temp files; stale temps and garbage are handled', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: { name: 'A', shape: box(-94.95, 32.6, -94.94, 32.61) },
    });
    const id = made.json.area.id;
    assert.ok(!readdirSync(s.root).some((n) => n.endsWith('.tmp')));

    // A temp file from a crashed write, older than an hour, is swept on list.
    const stale = path.join(s.root, 'sa_0000000000000000.json.1.abcd.tmp');
    writeFileSync(stale, 'partial');
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(stale, old, old);
    // A recent one may belong to a write still running: it stays.
    const fresh = path.join(s.root, 'sa_0000000000000001.json.1.efgh.tmp');
    writeFileSync(fresh, 'partial');
    // Unparseable and wrong-schema JSON files are skipped silently.
    writeFileSync(path.join(s.root, 'sa_1111111111111111.json'), 'not json{');
    writeFileSync(
      path.join(s.root, 'sa_2222222222222222.json'),
      JSON.stringify({ schema: 'other/1', id: 'sa_2222222222222222' }),
    );
    // Right schema and id, but no area fields: also skipped.
    writeFileSync(
      path.join(s.root, 'sa_3333333333333333.json'),
      JSON.stringify({ schema: 'gev-splat-area/1', id: 'sa_3333333333333333' }),
    );

    const list = await s.call('GET', '', { user: 'alice' });
    assert.equal(list.status, 200);
    assert.deepEqual(
      list.json.areas.map((a) => a.id),
      [id],
    );
    assert.equal(existsSync(stale), false, 'stale temp file removed');
    assert.equal(existsSync(fresh), true, 'recent temp file kept');
    assert.ok(existsSync(path.join(s.root, 'sa_1111111111111111.json')));
    // Reading one of those files directly is a plain 404, not a 500.
    for (const bad of ['sa_1111111111111111', 'sa_2222222222222222']) {
      const one = await s.call('GET', `/${bad}`, { user: 'alice' });
      assert.equal(one.status, 404);
      assert.equal(one.json.error, 'not-found');
    }
  } finally {
    await s.close();
  }
});

test('malformed request target: ours is 400, others fall through', async () => {
  const s = await boot();
  try {
    const answer = await new Promise((resolve, reject) => {
      const socket = net.connect(s.port, '127.0.0.1', () => {
        socket.write(
          `GET ${PREFIX}/a% HTTP/1.1\r\n` +
            'Host: 127.0.0.1\r\n' +
            'x-gev-user: amy\r\n' +
            'x-requested-with: gev\r\n' +
            'Connection: close\r\n\r\n',
        );
      });
      let text = '';
      socket.on('data', (c) => (text += c));
      socket.on('end', () => resolve(text));
      socket.on('error', reject);
    });
    assert.equal(Number(answer.split(' ')[1]), 400);
    assert.match(answer, /bad-target/);

    // Unrelated malformed paths are not ours: the middleware calls next().
    const out = await new Promise((resolve) => {
      const res = { statusCode: 0 };
      res.setHeader = () => {};
      res.end = (text) =>
        resolve({ code: res.statusCode, body: JSON.parse(text) });
      s.handler({ method: 'GET', url: '/other%', headers: {} }, res, () =>
        resolve(null),
      );
    });
    assert.equal(out, null);
  } finally {
    await s.close();
  }
});

test('unknown routes and methods answer JSON 404/405', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: { name: 'A', shape: box(-94.95, 32.6, -94.94, 32.61) },
    });
    const id = made.json.area.id;
    assert.equal(
      (await s.call('PUT', '', { user: 'alice', body: {} })).status,
      405,
    );
    assert.equal(
      (await s.call('POST', `/${id}`, { user: 'alice', body: {} })).status,
      405,
    );
    assert.equal(
      (await s.call('GET', `/${id}/extra`, { user: 'alice' })).status,
      404,
    );
  } finally {
    await s.close();
  }
});

test('a new area never writes over an existing one with the same id', () => {
  const root = mkdtempSync(
    path.join(process.env.TMPDIR ?? tmpdir(), 'gevsplat-'),
  );
  try {
    const ids = [
      'sa_aaaaaaaaaaaaaaaa',
      'sa_aaaaaaaaaaaaaaaa',
      'sa_bbbbbbbbbbbbbbbb',
    ];
    const store = createStore({ root, newId: () => ids.shift() });
    const one = store.create('alice', {
      name: 'One',
      shape: box(-94.95, 32.6, -94.94, 32.61),
    });
    const two = store.create('alice', {
      name: 'Two',
      shape: box(-94.95, 32.6, -94.94, 32.61),
    });
    assert.equal(one.id, 'sa_aaaaaaaaaaaaaaaa');
    assert.equal(two.id, 'sa_bbbbbbbbbbbbbbbb');
    assert.equal(store.get(one.id).name, 'One');
    // An id still kept under deleted/ is not handed out again either.
    store.remove('alice', two.id);
    const reuse = ['sa_bbbbbbbbbbbbbbbb', 'sa_cccccccccccccccc'];
    const three = createStore({ root, newId: () => reuse.shift() }).create(
      'alice',
      { name: 'Three', shape: box(-94.95, 32.6, -94.94, 32.61) },
    );
    assert.equal(three.id, 'sa_cccccccccccccccc');
    store.remove('alice', three.id);
    // An id source that never finds a free id fails without writing.
    const stuck = createStore({ root, newId: () => 'sa_aaaaaaaaaaaaaaaa' });
    assert.throws(
      () =>
        stuck.create('alice', {
          name: 'X',
          shape: box(-94.95, 32.6, -94.94, 32.61),
        }),
      { code: 'internal' },
    );
    assert.equal(store.list().length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
