// Byrd-IT saved trips: identity, storage layout, validation, permissions,
// CSRF, limits, path handling and the on-disk contract. Real HTTP over
// loopback, a temp data root, and the example trip file's shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MAX_NAME,
  MAX_TRIP_BYTES,
  TRIPS_DIR_ENV,
  TripError,
  createStore,
  defaultRoot,
} from '../../server/byrdit/trips/store.js';
import {
  API_PREFIX,
  createTripsHandler,
} from '../../server/byrdit/trips/api.js';

const GEOJSON = JSON.stringify({
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Launch', kind: 'launch', color: '#39d0ff' },
      geometry: { type: 'Point', coordinates: [-88.98, 30.42] },
    },
  ],
});

const USERS = ['alice', 'bob', 'byrdit'];

async function boot({ trusted = '127.0.0.1', store, env = {}, users = USERS } = {}) {
  const root = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'gevtrips-'));
  // The names a trip may be shared with: names only, never passwords.
  if (users) writeFileSync(path.join(root, 'users.json'), JSON.stringify(users));
  const created = store ?? createStore({ root });
  const handler = createTripsHandler({
    store: created,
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
  const call = (method, p, { user, body, headers = {}, skipCsrf = false } = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const h = skipCsrf ? { ...headers } : { 'x-requested-with': 'gev', ...headers };
      if (user !== undefined) h['x-gev-user'] = user;
      if (data) h['content-type'] = 'application/json';
      const req = http.request(
        { host: '127.0.0.1', port, method, path: `${API_PREFIX}${p}`, headers: h },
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
    store: created,
    port,
    call,
    close: async () => {
      await new Promise((r) => server.close(r));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const trip = (over = {}) => ({
  name: 'Orange Beach Dec 1',
  format: 'geojson',
  content: GEOJSON,
  ...over,
});

test('no login header: the caller is local and may list, but owns only what it saved', async () => {
  const s = await boot();
  try {
    const me = await s.call('GET', '/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.json, { trips: true, user: 'local', admin: false });
    const made = await s.call('POST', '', { body: trip() });
    assert.equal(made.status, 201);
    assert.equal(made.json.trip.owner, 'local');
    assert.deepEqual((await s.call('GET', '')).json.trips.map((t) => t.id), [
      made.json.trip.id,
    ]);
  } finally {
    await s.close();
  }
});

test('a header from an UNTRUSTED peer is ignored, never believed', async () => {
  const s = await boot({ trusted: '10.9.9.9' });
  try {
    const me = await s.call('GET', '/me', { user: 'byrdit' });
    assert.equal(me.json.user, 'local');
    const made = await s.call('POST', '', { user: 'byrdit', body: trip() });
    assert.equal(made.status, 201);
    assert.equal(made.json.trip.owner, 'local', 'not the name it claimed');
  } finally {
    await s.close();
  }
});

test('a trusted proxy login owns what it saves', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', { user: 'alice', body: trip() });
    assert.equal(made.status, 201);
    assert.equal(made.json.trip.owner, 'alice');
    assert.equal((await s.call('GET', '/me', { user: 'alice' })).json.user, 'alice');
  } finally {
    await s.close();
  }
});

test('create writes one directory per trip: meta.json and the file bytes', async () => {
  const s = await boot();
  try {
    const r = await s.call('POST', '', { user: 'alice', body: trip() });
    const record = r.json.trip;
    assert.match(record.id, /^tr_[0-9a-f]{16}$/);
    assert.deepEqual(Object.keys(record).sort(), [
      'bytes',
      'created',
      'format',
      'id',
      'name',
      'onAtLoad',
      'owner',
      'sharedWith',
      'updated',
    ]);
    assert.deepEqual(record.sharedWith, [], 'not shared with anyone yet');
    assert.equal(record.name, 'Orange Beach Dec 1');
    assert.equal(record.format, 'geojson');
    assert.equal(record.bytes, Buffer.byteLength(GEOJSON));
    assert.equal(record.onAtLoad, false);
    const dir = path.join(s.root, record.id);
    assert.deepEqual(readdirSync(dir).sort(), ['content', 'meta.json']);
    assert.equal(readFileSync(path.join(dir, 'content'), 'utf8'), GEOJSON);
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')), record);
  } finally {
    await s.close();
  }
});

test('a name is trimmed and must be 1..120 characters', async () => {
  const s = await boot();
  try {
    const trimmed = await s.call('POST', '', { body: trip({ name: '  Run A  ' }) });
    assert.equal(trimmed.json.trip.name, 'Run A');
    assert.equal((await s.call('POST', '', { body: trip({ name: '   ' }) })).status, 400);
    assert.equal((await s.call('POST', '', { body: trip({ name: undefined }) })).status, 400);
    const long = 'x'.repeat(MAX_NAME + 1);
    const refused = await s.call('POST', '', { body: trip({ name: long }) });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, 'bad-name');
    const exact = 'y'.repeat(MAX_NAME);
    assert.equal((await s.call('POST', '', { body: trip({ name: exact }) })).status, 201);
    assert.equal(
      (await s.call('POST', '', { body: trip({ name: 'a\u0000b' }) })).status,
      400,
    );
  } finally {
    await s.close();
  }
});

test('unknown or missing formats are refused', async () => {
  const s = await boot();
  try {
    for (const format of ['shp', 'GEOJSON', '', undefined, 7]) {
      const r = await s.call('POST', '', { body: trip({ format }) });
      assert.equal(r.status, 400, `format ${String(format)}`);
      assert.equal(r.json.error, 'bad-format');
    }
    assert.deepEqual(readdirSync(s.root), ['users.json'], 'no trip written');
  } finally {
    await s.close();
  }
});

test('GeoJSON must parse; KMZ must be base64; empty content is refused', async () => {
  const s = await boot();
  try {
    const bad = await s.call('POST', '', { body: trip({ content: '{oops' }) });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'bad-content');
    assert.equal(
      (await s.call('POST', '', { body: trip({ content: '[]' }) })).status,
      400,
    );
    assert.equal((await s.call('POST', '', { body: trip({ content: '' }) })).status, 400);
    assert.equal(
      (await s.call('POST', '', { body: trip({ format: 'kmz', content: 'not base64!' }) }))
        .status,
      400,
    );
    // A valid KMZ round trip: bytes in, the same bytes back as base64.
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
    const kmz = await s.call('POST', '', {
      body: trip({ name: 'zip', format: 'kmz', content: bytes.toString('base64') }),
    });
    assert.equal(kmz.status, 201);
    assert.equal(kmz.json.trip.bytes, bytes.length);
    const back = await s.call('GET', `/${kmz.json.trip.id}`);
    assert.equal(back.json.content, bytes.toString('base64'));
  } finally {
    await s.close();
  }
});

test('5 MB per trip, refused before anything is written', async () => {
  const s = await boot();
  try {
    const huge = 'x'.repeat(MAX_TRIP_BYTES + 1);
    const r = await s.call('POST', '', {
      body: trip({ format: 'kml', content: huge }),
    });
    assert.equal(r.status, 413);
    assert.equal(r.json.error, 'too-large');
    assert.deepEqual(readdirSync(s.root), ['users.json'], 'no trip written');
    // Exactly the limit is stored.
    const atLimit = 'y'.repeat(MAX_TRIP_BYTES);
    const ok = await s.call('POST', '', {
      body: trip({ name: 'limit', format: 'kml', content: atLimit }),
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.trip.bytes, MAX_TRIP_BYTES);
  } finally {
    await s.close();
  }
});

test('500 trips total: the 501st is refused', async () => {
  const root = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'gevtrips-'));
  const store = createStore({ root, limits: { maxTrips: 2 } });
  const s = await boot({ store });
  try {
    assert.equal((await s.call('POST', '', { body: trip({ name: 'a' }) })).status, 201);
    assert.equal((await s.call('POST', '', { body: trip({ name: 'b' }) })).status, 201);
    const third = await s.call('POST', '', { body: trip({ name: 'c' }) });
    assert.equal(third.status, 409);
    assert.equal(third.json.error, 'too-many');
  } finally {
    await s.close();
  }
});

test('another user neither lists nor opens an unshared trip: 404, as if absent', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', { user: 'alice', body: trip() });
    const id = made.json.trip.id;
    assert.deepEqual((await s.call('GET', '', { user: 'bob' })).json.trips, []);
    const opened = await s.call('GET', `/${id}`, { user: 'bob' });
    assert.equal(opened.status, 404);
    assert.equal(opened.json.error, 'not-found');
    assert.equal(opened.json.content, undefined);
    assert.equal((await s.call('GET', `/${id}`, { user: 'alice' })).status, 200);
    // 'local' is another owner too: it sees only 'local' trips.
    assert.deepEqual((await s.call('GET', '')).json.trips, []);
    assert.equal((await s.call('GET', `/${id}`)).status, 404);
  } finally {
    await s.close();
  }
});

test('a shared trip is listed as shared, opens, and stays view only', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: trip({ sharedWith: ['bob'] }),
    });
    const id = made.json.trip.id;
    assert.deepEqual(made.json.trip.sharedWith, ['bob']);
    const listed = (await s.call('GET', '', { user: 'bob' })).json.trips;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, id);
    assert.equal(listed[0].owner, 'alice');
    assert.equal(listed[0].shared, true, 'marked as someone else\'s');
    assert.equal(
      (await s.call('GET', '', { user: 'alice' })).json.trips[0].shared,
      undefined,
      'the owner\'s own row is not marked',
    );
    const opened = await s.call('GET', `/${id}`, { user: 'bob' });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.content, GEOJSON);
    // View only: no rename, no replace, no new share list, no delete.
    assert.equal(
      (await s.call('PUT', `/${id}`, { user: 'bob', body: { name: 'mine' } })).status,
      403,
    );
    assert.equal(
      (await s.call('PUT', `/${id}`, { user: 'bob', body: { sharedWith: ['bob'] } })).status,
      403,
    );
    assert.equal((await s.call('DELETE', `/${id}`, { user: 'bob' })).status, 403);
    assert.equal((await s.call('GET', `/${id}`, { user: 'alice' })).json.trip.name, 'Orange Beach Dec 1');
    // A third user still sees nothing.
    assert.equal((await s.call('GET', `/${id}`, { user: 'carol' })).status, 404);
  } finally {
    await s.close();
  }
});

test('only the owner changes the share list, and only to names in users.json', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', { user: 'alice', body: trip() });
    const id = made.json.trip.id;
    const share = await s.call('PUT', `/${id}`, {
      user: 'alice',
      body: { sharedWith: ['bob'] },
    });
    assert.equal(share.status, 200);
    assert.deepEqual(share.json.trip.sharedWith, ['bob']);
    // A name that is not in users.json, a malformed name, and 'local' are
    // refused; nothing is ever repaired.
    for (const name of ['mallory', 'bob/../x', 'Bob!', 'local']) {
      const r = await s.call('PUT', `/${id}`, {
        user: 'alice',
        body: { sharedWith: [name] },
      });
      assert.equal(r.status, 400, name);
      assert.equal(r.json.error, 'bad-share');
    }
    assert.equal(
      (await s.call('PUT', `/${id}`, { user: 'alice', body: { sharedWith: 'bob' } })).status,
      400,
    );
    // The list is unchanged by a refused share.
    assert.deepEqual((await s.call('GET', `/${id}`, { user: 'alice' })).json.trip.sharedWith, ['bob']);
    // Un-sharing is the empty list.
    assert.deepEqual(
      (
        await s.call('PUT', `/${id}`, { user: 'alice', body: { sharedWith: [] } })
      ).json.trip.sharedWith,
      [],
    );
    assert.deepEqual((await s.call('GET', '', { user: 'bob' })).json.trips, []);
  } finally {
    await s.close();
  }
});

test('a trip saved without a login cannot be shared', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', { body: trip({ sharedWith: ['bob'] }) });
    assert.equal(made.status, 400);
    assert.equal(made.json.error, 'no-share');
    const local = await s.call('POST', '', { body: trip() });
    assert.equal(local.json.trip.sharedWith.length, 0);
    assert.deepEqual((await s.call('GET', '/users')).json.users, [], 'no names offered');
  } finally {
    await s.close();
  }
});

test('a recipient saves a linked copy: a new trip, the original untouched', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: trip({ sharedWith: ['bob'], meta: { crew: 2 } }),
    });
    const id = made.json.trip.id;
    const before = readFileSync(path.join(s.root, id, 'content'), 'utf8');
    const beforeMeta = readFileSync(path.join(s.root, id, 'meta.json'), 'utf8');
    const copied = await s.call('POST', `/${id}/copy`, { user: 'bob', body: {} });
    assert.equal(copied.status, 201);
    const copy = copied.json.trip;
    assert.notEqual(copy.id, id);
    assert.equal(copy.owner, 'bob');
    assert.equal(copy.name, 'Orange Beach Dec 1');
    assert.deepEqual(copy.copiedFrom, {
      tripId: id,
      owner: 'alice',
      name: 'Orange Beach Dec 1',
    });
    assert.equal(copy.sharedWith.length, 0);
    assert.equal(copy.bytes, made.json.trip.bytes);
    // The original is byte-identical, content and record.
    assert.equal(readFileSync(path.join(s.root, id, 'content'), 'utf8'), before);
    assert.equal(readFileSync(path.join(s.root, id, 'meta.json'), 'utf8'), beforeMeta);
    // The copy is the recipient's to change, and can be shared back.
    assert.equal(
      (await s.call('PUT', `/${copy.id}`, { user: 'bob', body: { sharedWith: ['alice'] } })).status,
      200,
    );
    assert.equal(
      (await s.call('GET', '', { user: 'alice' })).json.trips.some((entry) => entry.id === copy.id),
      true,
    );
    // A copy of a copy keeps pointing at the first original.
    const again = await s.call('POST', `/${copy.id}/copy`, { user: 'alice', body: {} });
    assert.deepEqual(again.json.trip.copiedFrom, {
      tripId: id,
      owner: 'alice',
      name: 'Orange Beach Dec 1',
    });
    // Nobody may copy what they cannot open.
    assert.equal(
      (await s.call('POST', `/${id}/copy`, { user: 'carol', body: {} })).status,
      404,
    );
  } finally {
    await s.close();
  }
});

test('the admin reads across owners and writes nothing', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', { user: 'alice', body: trip() });
    const id = made.json.trip.id;
    // Default listing is still own + shared: the admin owns nothing here.
    assert.deepEqual((await s.call('GET', '', { user: 'byrdit' })).json.trips, []);
    const all = await s.call('GET', '/?scope=all', { user: 'byrdit' });
    assert.equal(all.status, 200);
    assert.deepEqual(all.json.trips.map((entry) => entry.id), [id]);
    assert.equal((await s.call('GET', `/${id}`, { user: 'byrdit' })).status, 200);
    // Read only: no rename, no share change, no delete, and no copy either
    // (a copy is a write).
    assert.equal(
      (await s.call('PUT', `/${id}`, { user: 'byrdit', body: { name: 'x' } })).status,
      403,
    );
    assert.equal((await s.call('DELETE', `/${id}`, { user: 'byrdit' })).status, 403);
    assert.equal(
      (await s.call('POST', `/${id}/copy`, { user: 'byrdit', body: {} })).status,
      403,
      'a copy is a write',
    );
    // Not an admin: no cross-owner list.
    assert.equal((await s.call('GET', '/?scope=all', { user: 'bob' })).status, 403);
    assert.equal((await s.call('GET', '/?scope=all', { user: 'alice' })).status, 403);
  } finally {
    await s.close();
  }
});

test('the share picker reads names only, from users.json', async () => {
  const s = await boot({ users: ['alice', 'bob', 'Bad Name', 'bob', 7] });
  try {
    const users = (await s.call('GET', '/users', { user: 'alice' })).json.users;
    assert.deepEqual(users, ['alice', 'bob'], 'valid names, deduplicated, sorted');
  } finally {
    await s.close();
  }
});

test('a missing users.json offers no names and refuses every share', async () => {
  const s = await boot({ users: null });
  try {
    assert.deepEqual((await s.call('GET', '/users', { user: 'alice' })).json.users, []);
    const r = await s.call('POST', '', { user: 'alice', body: trip({ sharedWith: ['bob'] }) });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'bad-share');
    // Unshared trips still work.
    assert.equal((await s.call('POST', '', { user: 'alice', body: trip() })).status, 201);
  } finally {
    await s.close();
  }
});

test('delete is a soft delete: the directory moves under trash/, kept', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', { user: 'alice', body: trip() });
    const id = made.json.trip.id;
    const before = readFileSync(path.join(s.root, id, 'content'), 'utf8');
    const del = await s.call('DELETE', `/${id}`, { user: 'alice' });
    assert.equal(del.status, 200);
    assert.deepEqual(del.json, { deleted: true, id });
    assert.equal(existsSync(path.join(s.root, id)), false, 'gone from the live list');
    const trashed = path.join(s.root, 'trash', id);
    assert.equal(readFileSync(path.join(trashed, 'content'), 'utf8'), before);
    const meta = JSON.parse(readFileSync(path.join(trashed, 'meta.json'), 'utf8'));
    assert.equal(meta.deletedBy, 'alice');
    assert.ok(Number.isFinite(meta.deletedAt));
    assert.equal((await s.call('GET', '')).json.trips.length, 0);
    assert.equal((await s.call('GET', `/${id}`)).status, 404);
  } finally {
    await s.close();
  }
});

test('path traversal attempts never leave the data root', async () => {
  const s = await boot();
  try {
    const attempts = [
      '/../../etc/passwd',
      '/..%2f..%2fmeta.json',
      '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/tr_0000000000000000/../../../etc/passwd',
      `/..${path.sep}..${path.sep}etc`,
      '/tr_0000000000000000%2f..',
    ];
    for (const p of attempts) {
      const r = await s.call('GET', p);
      assert.ok(
        r.status === 404 || r.status === 400,
        `${p} answered ${r.status}`,
      );
      assert.equal(r.json?.content, undefined);
    }
    // A traversal-shaped DELETE cannot remove anything outside the store.
    const made = await s.call('POST', '', { body: trip() });
    const id = made.json.trip.id;
    for (const p of ['/../trash', '/..%2f..', `/${id}%2f..`]) {
      const r = await s.call('DELETE', p);
      assert.ok(r.status === 404 || r.status === 400, `${p} answered ${r.status}`);
    }
    assert.equal((await s.call('GET', '')).json.trips.length, 1, 'still there');
    // Ids are server-generated: a client-supplied id is never used.
    const forced = await s.call('POST', '', {
      body: trip({ id: 'tr_aaaaaaaaaaaaaaaa', owner: 'byrdit' }),
    });
    assert.notEqual(forced.json.trip.id, 'tr_aaaaaaaaaaaaaaaa');
    assert.notEqual(forced.json.trip.owner, 'byrdit');
  } finally {
    await s.close();
  }
});

test('a write needs the CSRF proof and a same-origin Origin', async () => {
  const s = await boot();
  try {
    assert.equal((await s.call('POST', '', { body: trip(), skipCsrf: true })).status, 403);
    assert.equal(
      (
        await s.call('POST', '', {
          body: trip(),
          headers: { origin: 'https://evil.example' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await s.call('POST', '', {
          body: trip(),
          headers: { origin: `http://127.0.0.1:${s.port}` },
        })
      ).status,
      201,
    );
  } finally {
    await s.close();
  }
});

test('update replaces content, keeps the rest, and re-checks the size', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: trip({ meta: { start: '07:30', crew: 2 }, onAtLoad: true }),
    });
    const id = made.json.trip.id;
    assert.deepEqual(made.json.trip.meta, { start: '07:30', crew: 2 });
    assert.equal(made.json.trip.onAtLoad, true);
    const kml = '<kml><Document/></kml>';
    const put = await s.call('PUT', `/${id}`, {
      user: 'alice',
      body: { format: 'kml', content: kml, name: 'As KML' },
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.trip.format, 'kml');
    assert.equal(put.json.trip.name, 'As KML');
    assert.equal(put.json.trip.bytes, Buffer.byteLength(kml));
    assert.deepEqual(put.json.trip.meta, { start: '07:30', crew: 2 });
    assert.equal(put.json.trip.onAtLoad, true);
    assert.equal((await s.call('GET', `/${id}`, { user: 'alice' })).json.content, kml);
    // A format with no content would only relabel the bytes.
    assert.equal(
      (await s.call('PUT', `/${id}`, { user: 'alice', body: { format: 'gpx' } })).status,
      400,
    );
    // The cap applies to a replacement too.
    assert.equal(
      (
        await s.call('PUT', `/${id}`, {
          user: 'alice',
          body: { format: 'kml', content: 'z'.repeat(MAX_TRIP_BYTES + 1) },
        })
      ).status,
      413,
    );
    assert.equal(
      (await s.call('GET', `/${id}`, { user: 'alice' })).json.content,
      kml,
      'unchanged',
    );
  } finally {
    await s.close();
  }
});

test('the planner meta is bounded and must be an object', async () => {
  const s = await boot();
  try {
    assert.equal(
      (await s.call('POST', '', { body: trip({ meta: [1, 2] }) })).status,
      400,
    );
    assert.equal(
      (await s.call('POST', '', { body: trip({ meta: 'text' }) })).status,
      400,
    );
    const big = { pad: 'x'.repeat(17 * 1024) };
    const r = await s.call('POST', '', { body: trip({ meta: big }) });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'bad-meta');
    // Removing it on update.
    const made = await s.call('POST', '', { body: trip({ meta: { a: 1 } }) });
    const put = await s.call('PUT', `/${made.json.trip.id}`, {
      body: { meta: null },
    });
    assert.equal(put.status, 200);
    assert.equal('meta' in put.json.trip, false);
  } finally {
    await s.close();
  }
});

test('routes this API does not own fall through; unknown routes 404', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', { body: trip() });
    const id = made.json.trip.id;
    assert.equal((await s.call('GET', `/${id}/extra`)).status, 404);
    assert.equal((await s.call('PATCH', `/${id}`, { body: {} })).status, 405);
    assert.equal((await s.call('PUT', '')).status, 405);
    assert.equal((await s.call('GET', '/tr_zzzz')).status, 404);
    // A target this API does not own reaches next(), not this handler.
    const other = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: s.port, method: 'GET', path: '/api/byrdit/other' },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(other.status, 404);
    assert.equal(other.body, 'next');
  } finally {
    await s.close();
  }
});

test('a body that is not JSON is refused with bad-json', async () => {
  const s = await boot();
  const post = (text) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: s.port,
          method: 'POST',
          path: API_PREFIX,
          headers: {
            'x-requested-with': 'gev',
            'content-type': 'application/json',
          },
        },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on('error', reject);
      req.end(text);
    });
  try {
    const bad = await post('{not json');
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body).error, 'bad-json');
    const array = await post('[]');
    assert.equal(array.status, 400);
    assert.deepEqual(readdirSync(s.root), ['users.json'], 'no trip written');
  } finally {
    await s.close();
  }
});

test('the store re-checks ids and names on its own', () => {
  const root = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'gevtrips-'));
  try {
    const store = createStore({ root });
    assert.throws(
      () => store.get('alice', '../../etc/passwd'),
      (e) => e instanceof TripError,
    );
    assert.throws(
      () => store.get('alice', 'tr_0000000000000000/..'),
      (e) => e instanceof TripError,
    );
    assert.throws(() => store.create('../evil', trip()), (e) => e instanceof TripError);
    const made = store.create('alice', trip());
    // Not visible to bob at all, so it reads as absent.
    assert.throws(
      () => store.update('bob', made.id, { name: 'x' }),
      (e) => e.status === 404,
    );
    assert.throws(() => store.remove('bob', made.id), (e) => e.status === 404);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('defaultRoot honours GEV_TRIPS_DIR when absolute, else ~/gev-data/trips', () => {
  assert.equal(defaultRoot({}), path.join(process.env.HOME ?? '', 'gev-data', 'trips'));
  assert.equal(defaultRoot({ [TRIPS_DIR_ENV]: '/srv/trips' }), '/srv/trips');
  assert.equal(defaultRoot({ [TRIPS_DIR_ENV]: 'relative/dir' }), path.join(process.env.HOME ?? '', 'gev-data', 'trips'));
});

test('the list is newest-updated first and skips an unreadable trip', async () => {
  const s = await boot();
  try {
    const first = await s.call('POST', '', { body: trip({ name: 'one' }) });
    await new Promise((r) => setTimeout(r, 5));
    const second = await s.call('POST', '', { body: trip({ name: 'two' }) });
    let listed = (await s.call('GET', '')).json.trips;
    assert.deepEqual(listed.map((t) => t.name), ['two', 'one']);
    await s.call('PUT', `/${first.json.trip.id}`, { body: { name: 'one again' } });
    listed = (await s.call('GET', '')).json.trips;
    assert.deepEqual(listed.map((t) => t.name), ['one again', 'two']);
    // A hand-broken directory is skipped, not fatal.
    const broken = path.join(s.root, 'tr_bbbbbbbbbbbbbbbb');
    mkdirSync(broken, { recursive: true });
    writeFileSync(path.join(broken, 'meta.json'), '{oops');
    assert.equal((await s.call('GET', '')).json.trips.length, 2);
    assert.equal(second.status, 201);
  } finally {
    await s.close();
  }
});

// --- trusted QA viewers: read every owner, change nothing -------------------

/** A QA viewers file in the scratch area: <dir>/qa-viewers.json. */
function viewersFile(text) {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'gevqa-'));
  const file = path.join(dir, 'qa-viewers.json');
  if (text !== undefined) writeFileSync(file, text);
  return { dir, file };
}

const QA_ENV = (file) => ({ GEV_QA_VIEWERS_FILE: file });

test("a trusted QA viewer lists and opens every owner's trips, and changes nothing", async () => {
  const qa = viewersFile(JSON.stringify(['qa1']));
  const s = await boot({ env: QA_ENV(qa.file) });
  try {
    const made = await s.call('POST', '', {
      user: 'alice',
      body: trip({ sharedWith: ['bob'], meta: { crew: 2 } }),
    });
    const id = made.json.trip.id;
    const contentBefore = readFileSync(path.join(s.root, id, 'content'), 'utf8');
    const metaBefore = readFileSync(path.join(s.root, id, 'meta.json'), 'utf8');

    // /me names the viewer, and only then.
    assert.deepEqual((await s.call('GET', '/me', { user: 'qa1' })).json, {
      trips: true,
      user: 'qa1',
      admin: false,
      qa: true,
    });

    // List: everyone's trips, unmarked (QA is a reviewer, not a sharee).
    const listed = await s.call('GET', '', { user: 'qa1' });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.trips.map((t) => t.id), [id]);
    assert.equal(listed.json.trips[0].owner, 'alice');
    assert.equal(listed.json.trips[0].shared, undefined);
    // Detail: the record and the file bytes exactly as saved.
    const opened = await s.call('GET', `/${id}`, { user: 'qa1' });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.content, contentBefore);
    assert.equal(opened.json.trip.owner, 'alice');
    assert.deepEqual(opened.json.trip.meta, { crew: 2 });
    // ?scope=all is a read too, for the QA viewer as for the admin.
    assert.equal((await s.call('GET', '/?scope=all', { user: 'qa1' })).status, 200);

    // Every write fails: rename, replace, share list, delete, copy.
    const rename = await s.call('PUT', `/${id}`, {
      user: 'qa1',
      body: { name: 'mine' },
    });
    assert.equal(rename.status, 403);
    assert.equal(rename.json.error, 'forbidden');
    assert.equal(
      (
        await s.call('PUT', `/${id}`, {
          user: 'qa1',
          body: { content: GEOJSON, format: 'geojson' },
        })
      ).status,
      403,
    );
    assert.equal(
      (await s.call('PUT', `/${id}`, { user: 'qa1', body: { sharedWith: ['bob'] } }))
        .status,
      403,
    );
    assert.equal((await s.call('DELETE', `/${id}`, { user: 'qa1' })).status, 403);
    assert.equal(
      (await s.call('POST', `/${id}/copy`, { user: 'qa1', body: {} })).status,
      403,
      'a copy is a write',
    );
    // The item on disk is byte-identical, and the owner still owns it.
    assert.equal(
      readFileSync(path.join(s.root, id, 'meta.json'), 'utf8'),
      metaBefore,
    );
    assert.equal(readFileSync(path.join(s.root, id, 'content'), 'utf8'), contentBefore);
    assert.equal(
      (await s.call('GET', `/${id}`, { user: 'alice' })).json.trip.name,
      'Orange Beach Dec 1',
    );
    // Normal access is untouched: bob's share still works, carol still sees nothing.
    const bobRow = (await s.call('GET', '', { user: 'bob' })).json.trips;
    assert.equal(bobRow.length, 1);
    assert.equal(bobRow[0].shared, true);
    assert.equal((await s.call('GET', `/${id}`, { user: 'carol' })).status, 404);
    assert.deepEqual((await s.call('GET', '', { user: 'carol' })).json.trips, []);
  } finally {
    await s.close();
    rmSync(qa.dir, { recursive: true, force: true });
  }
});

test('a QA viewer sees trips saved after it was granted (future items too)', async () => {
  const qa = viewersFile(JSON.stringify(['qa1']));
  const s = await boot({ env: QA_ENV(qa.file) });
  try {
    assert.deepEqual((await s.call('GET', '', { user: 'qa1' })).json.trips, []);
    const later = await s.call('POST', '', {
      user: 'alice',
      body: trip({ name: 'later' }),
    });
    const listed = (await s.call('GET', '', { user: 'qa1' })).json.trips;
    assert.deepEqual(listed.map((t) => t.name), ['later']);
    assert.equal(
      (await s.call('GET', `/${later.json.trip.id}`, { user: 'qa1' })).status,
      200,
    );
  } finally {
    await s.close();
    rmSync(qa.dir, { recursive: true, force: true });
  }
});

test('the QA viewers file fails closed when missing, relative or malformed', async () => {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), 'gevqa-'));
  const file = path.join(dir, 'qa-viewers.json');
  const bodies = {
    'empty file': '',
    'not JSON': '{oops',
    'not an array': '"qa1"',
    'an object': JSON.stringify({ qa1: true }),
    'a malformed entry': JSON.stringify(['qa1', 'bad name']),
    'a non-string entry': JSON.stringify(['qa1', 7]),
  };
  const cases = [
    ['unconfigured', undefined],
    ['missing file', QA_ENV(path.join(dir, 'nope.json'))],
    ['relative path', QA_ENV('qa-viewers.json')],
    ...Object.keys(bodies).map((label) => [label, QA_ENV(file)]),
  ];
  try {
    for (const [label, env] of cases) {
      rmSync(file, { force: true });
      if (label in bodies) writeFileSync(file, bodies[label]);
      const s = await boot({ env: env ?? {} });
      try {
        const made = await s.call('POST', '', { user: 'alice', body: trip() });
        const id = made.json.trip.id;
        assert.deepEqual(
          (await s.call('GET', '', { user: 'qa1' })).json.trips,
          [],
          `${label}: no cross-owner list`,
        );
        const opened = await s.call('GET', `/${id}`, { user: 'qa1' });
        assert.equal(opened.status, 404, `${label}: 404, as if absent`);
        assert.equal(opened.json.content, undefined);
        assert.equal((await s.call('GET', '/me', { user: 'qa1' })).json.qa, undefined);
        assert.equal((await s.call('GET', '/?scope=all', { user: 'qa1' })).status, 403);
        // The owner is unaffected.
        assert.equal((await s.call('GET', `/${id}`, { user: 'alice' })).status, 200);
      } finally {
        await s.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('revoking a QA name takes effect on the very next request', async () => {
  const qa = viewersFile(JSON.stringify(['qa1', 'qa2']));
  const s = await boot({ env: QA_ENV(qa.file) });
  try {
    const id = (await s.call('POST', '', { user: 'alice', body: trip() })).json.trip.id;
    assert.equal((await s.call('GET', `/${id}`, { user: 'qa1' })).status, 200);
    // qa2 stays; qa1 is removed from the live file.
    writeFileSync(qa.file, JSON.stringify(['qa2']));
    assert.equal((await s.call('GET', `/${id}`, { user: 'qa1' })).status, 404);
    assert.deepEqual((await s.call('GET', '', { user: 'qa1' })).json.trips, []);
    assert.equal(
      (await s.call('GET', `/${id}`, { user: 'qa2' })).status,
      200,
      'the other name still reads',
    );
    // Revoking everyone is the empty list.
    writeFileSync(qa.file, '[]');
    assert.equal((await s.call('GET', `/${id}`, { user: 'qa2' })).status, 404);
  } finally {
    await s.close();
    rmSync(qa.dir, { recursive: true, force: true });
  }
});

test('QA names never reach the share picker; a QA viewer keeps its own normal access', async () => {
  const qa = viewersFile(JSON.stringify(['qa1']));
  const s = await boot({ env: QA_ENV(qa.file), users: ['alice', 'bob'] });
  try {
    assert.deepEqual((await s.call('GET', '/users', { user: 'alice' })).json.users, [
      'alice',
      'bob',
    ]);
    assert.deepEqual((await s.call('GET', '/users', { user: 'qa1' })).json.users, [
      'alice',
      'bob',
    ]);
    // A QA viewer is still an ordinary owner of its own trips.
    const own = await s.call('POST', '', {
      user: 'qa1',
      body: trip({ name: 'qa own' }),
    });
    assert.equal(own.status, 201);
    assert.equal(own.json.trip.owner, 'qa1');
    assert.equal(
      (await s.call('PUT', `/${own.json.trip.id}`, { user: 'qa1', body: { name: 'renamed' } }))
        .status,
      200,
    );
    // And a QA name cannot be added to someone's share list: the file that
    // grants QA reads never becomes a share picker source.
    const other = await s.call('POST', '', { user: 'alice', body: trip() });
    assert.equal(
      (
        await s.call('PUT', `/${other.json.trip.id}`, {
          user: 'alice',
          body: { sharedWith: ['qa1'] },
        })
      ).status,
      400,
      'not a login in users.json',
    );
  } finally {
    await s.close();
    rmSync(qa.dir, { recursive: true, force: true });
  }
});
