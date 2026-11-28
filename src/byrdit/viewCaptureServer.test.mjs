// Byrd-IT view captures: identity, owner gate, CSRF, the on-disk contract
// (image.jpg, meta.json, state.queued LAST), status transitions driven by the
// relay, the context sanitiser, rate limits and secret leakage. Real HTTP over
// loopback, temp roots, an injected clock — nothing sleeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  CAPTURE_DIR_ENV,
  MAX_IMAGE_BYTES,
  MAX_NOTE,
  QUEUE_TIMEOUT_MS,
  SENDING_TIMEOUT_MS,
  createStore,
  defaultRoot,
  isCaptureId,
  newCaptureId,
  jpegSize,
  sanitizeCaptureContext,
  sanitizeCaptureNote,
  sanitizeCaptureRegion,
} from '../../server/byrdit/viewCapture/store.js';
import {
  createViewCaptureHandler,
  viewCapturePlugins,
} from '../../server/byrdit/viewCapture/api.js';

const PREFIX = '/api/byrdit/captures';
const HEARTBEAT = '.relay-heartbeat';

// A minimal but genuine JPEG (SOI + JFIF APP0 + EOI). The server checks the
// magic bytes and the size, never the rest of the file.
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0', 'latin1'),
  Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.from([0xff, 0xd9]),
]);
const IMAGE = `data:image/jpeg;base64,${JPEG.toString('base64')}`;

const CONTEXT = {
  schema: 'gev-capture/1',
  captured_at: '2026-11-26T17:34:00.000Z',
  page: {
    share_url: 'https://godseyeview.byrd-it.com/?lat=32.5951&lon=-95.0954',
    locale: 'en-US',
    viewport: { w: 1440, h: 900 },
    dpr: 2,
    layout: 'desktop',
  },
  camera: {
    lat: 32.5951,
    lon: -95.0954,
    height_m: 412,
    heading_deg: 245,
    pitch_deg: -38,
  },
  basemap: { id: 'usgs-imagery', label: 'USGS imagery' },
  layers_on: [{ id: 'civil-flights', label: 'Flights' }],
  overlays_on: [{ id: 'radar-tiles', label: 'Radar' }],
  shown: [{ source: 'map-picker', title: 'Map', text: 'USGS imagery, 2024' }],
};

function tempRoot(name = 'gevcapture-') {
  return mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), name));
}

function makeCapture(root, id, files = {}) {
  const dir = path.join(root, id);
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function metaText(id, extra = {}) {
  const ms = Date.now();
  return JSON.stringify({
    schema: 'gev-capture/1',
    id,
    created_at: new Date(ms).toISOString(),
    created_ms: ms,
    user: 'byrdit',
    note: '',
    context: null,
    image: 'image.jpg',
    image_bytes: JPEG.length,
    ...extra,
  });
}

async function boot({
  trusted = '127.0.0.1',
  env = {},
  now,
  storeOptions = {},
  root,
  heartbeat = 'fresh',
} = {}) {
  const base = root ?? tempRoot();
  const clock = now ?? (() => Date.now());
  if (heartbeat === 'fresh') {
    writeFileSync(path.join(base, HEARTBEAT), '');
  } else if (heartbeat === 'stale') {
    writeFileSync(path.join(base, HEARTBEAT), '');
    const old = new Date(clock() - 45_000);
    utimesSync(path.join(base, HEARTBEAT), old, old);
  }
  const store = createStore({ root: base, now: clock, ...storeOptions });
  const handler = createViewCaptureHandler({
    store,
    env: { GEV_TRUSTED_PROXIES: trusted, ...env },
  });
  const server = http.createServer((req, res) =>
    handler(req, res, () => {
      res.statusCode = 404;
      res.end('next');
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = (method, p, { user = 'byrdit', body, raw, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const data = raw !== undefined ? raw : body === undefined ? null : JSON.stringify(body);
      const h = { 'x-requested-with': 'gev', ...headers };
      if (user) h['x-gev-user'] = user;
      if (data) h['content-type'] = 'application/json';
      const req = http.request(
        { host: '127.0.0.1', port, method, path: `${PREFIX}${p}`, headers: h },
        (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => {
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              // A non-JSON answer is a failure of the contract, kept as text.
            }
            resolve({ status: res.statusCode, json, text });
          });
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  return {
    root: base,
    port,
    store,
    handler,
    call,
    now: clock,
    /** The relay checked in now (its systemd timer runs every 5 s). */
    beat() {
      writeFileSync(path.join(base, HEARTBEAT), '');
      const when = new Date(clock());
      utimesSync(path.join(base, HEARTBEAT), when, when);
    },
    /** Make a file look `msAgo` milliseconds old, in the store's clock frame. */
    age(file, msAgo) {
      const when = new Date(clock() - msAgo);
      utimesSync(file, when, when);
    },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test('/me: sign-in without identity, owner-only, owner with live and stale relay', async () => {
  const s = await boot();
  try {
    const anonymous = await s.call('GET', '/me', { user: null });
    assert.equal(anonymous.status, 200);
    assert.deepEqual(anonymous.json, { capture: false, reason: 'sign-in' });

    const signedIn = await s.call('GET', '/me', { user: 'alice' });
    assert.equal(signedIn.status, 200);
    assert.deepEqual(signedIn.json, { capture: false, reason: 'owner-only' });

    const owner = await s.call('GET', '/me');
    assert.equal(owner.status, 200);
    assert.deepEqual(Object.keys(owner.json), ['capture', 'relay']);
    assert.equal(owner.json.capture, true);
    assert.equal(owner.json.relay.alive, true);
    assert.equal(typeof owner.json.relay.age_s, 'number');
    assert.ok(owner.json.relay.age_s < 30, `age ${owner.json.relay.age_s}`);

    // The relay stops checking in.
    s.age(path.join(s.root, HEARTBEAT), 45_000);
    const stale = await s.call('GET', '/me');
    assert.equal(stale.json.capture, true);
    assert.equal(stale.json.relay.alive, false);
    assert.equal(stale.json.relay.age_s, 45);

    // ... and never checked in at all.
    rmSync(path.join(s.root, HEARTBEAT));
    const missing = await s.call('GET', '/me');
    assert.deepEqual(missing.json, { capture: true, relay: { alive: false, age_s: null } });
  } finally {
    await s.close();
  }
});

test('no identity never creates the capture root', async () => {
  const parent = tempRoot();
  const root = path.join(parent, 'captures');
  const s = await boot({ root, heartbeat: 'none' });
  try {
    assert.deepEqual(
      (await s.call('GET', '/me', { user: null })).json,
      { capture: false, reason: 'sign-in' },
    );
    assert.equal((await s.call('POST', '', { user: null, body: { image: IMAGE } })).status, 401);
    assert.equal((await s.call('GET', '/20260101T120000Z-abcdef01', { user: null })).status, 401);
    // Even the owner's /me only stats the heartbeat, it never writes.
    const owner = await s.call('GET', '/me');
    assert.deepEqual(owner.json.relay, { alive: false, age_s: null });
    assert.equal(existsSync(root), false, 'the root was never created');
  } finally {
    await s.close();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('header from an UNTRUSTED peer is ignored', async () => {
  const s = await boot({ trusted: '10.9.9.9' });
  try {
    assert.equal((await s.call('GET', '/me')).json.capture, false);
    const post = await s.call('POST', '', {
      body: { image: IMAGE, note: 'x', context: CONTEXT },
    });
    assert.equal(post.status, 401);
    assert.equal(post.json.error, 'no-identity');
    assert.deepEqual(readdirSync(s.root), [HEARTBEAT]);
  } finally {
    await s.close();
  }
});

test('POST writes image.jpg, then meta.json, then state.queued last', async () => {
  let clock = Date.now();
  const s = await boot({ now: () => clock });
  try {
    const r = await s.call('POST', '', {
      body: { image: IMAGE, note: '  look at\nthis  ', context: CONTEXT },
    });
    assert.equal(r.status, 201);
    assert.deepEqual(Object.keys(r.json).sort(), ['id', 'state']);
    assert.equal(r.json.state, 'queued');
    assert.match(r.json.id, /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/);

    const dir = path.join(s.root, r.json.id);
    assert.deepEqual(readdirSync(dir).sort(), ['image.jpg', 'meta.json', 'state.queued']);
    assert.deepEqual(readFileSync(path.join(dir, 'image.jpg')), JPEG, 'the JPEG byte for byte');

    const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    assert.deepEqual(Object.keys(meta), [
      'schema',
      'id',
      'created_at',
      'created_ms',
      'user',
      'note',
      'context',
      'image',
      'image_bytes',
      'images',
    ]);
    assert.equal(meta.schema, 'gev-capture/1');
    assert.equal(meta.id, r.json.id);
    assert.equal(meta.created_at, new Date(clock).toISOString());
    assert.equal(meta.created_ms, clock);
    assert.equal(meta.user, 'byrdit');
    assert.equal(meta.note, 'look at this');
    assert.equal(meta.image, 'image.jpg');
    assert.equal(meta.image_bytes, JPEG.length);
    // t_640afb38: every stored image is listed; without a clean copy, one.
    assert.deepEqual(meta.images, [
      { file: 'image.jpg', role: 'selected', width: null, height: null, bytes: JPEG.length },
    ]);
    assert.equal(meta.context.region, undefined, 'no region sent: none stored');
    assert.deepEqual(meta.context.page, CONTEXT.page);
    assert.deepEqual(meta.context.camera, CONTEXT.camera);
    assert.equal(meta.context.shown[0].source, 'map-picker');

    assert.equal(
      readFileSync(path.join(dir, 'state.queued'), 'utf8'),
      String(clock),
      'its content is created_ms',
    );

    // Queued is the LAST file written: nothing that could be picked up appears
    // before the marker does.
    const mtime = (name) => statSync(path.join(dir, name), { bigint: true }).mtimeNs;
    assert.ok(mtime('image.jpg') <= mtime('meta.json'));
    assert.ok(mtime('meta.json') <= mtime('state.queued'));
    assert.ok(!readdirSync(dir).some((name) => name.endsWith('.tmp')));

    const status = await s.call('GET', `/${r.json.id}`);
    assert.equal(status.status, 200);
    assert.equal(status.json.state, 'queued');
    assert.equal(status.json.id, r.json.id);
    assert.equal(typeof status.json.age_s, 'number');
  } finally {
    await s.close();
  }
});

test('a client-sent id, user or image name is ignored', async () => {
  const s = await boot();
  try {
    const r = await s.call('POST', '', {
      body: {
        image: IMAGE,
        id: '20200101T000000Z-deadbeef',
        user: 'mallory',
        image_file: '/etc/passwd',
        created_ms: 1,
        note: 'mine',
      },
    });
    assert.equal(r.status, 201);
    assert.notEqual(r.json.id, '20200101T000000Z-deadbeef');
    const meta = JSON.parse(
      readFileSync(path.join(s.root, r.json.id, 'meta.json'), 'utf8'),
    );
    assert.equal(meta.user, 'byrdit');
    assert.equal(meta.image, 'image.jpg');
    assert.notEqual(meta.created_ms, 1);
  } finally {
    await s.close();
  }
});

test('POST refusals: identity, owner, CSRF, size, JSON, image, note, context', async () => {
  const s = await boot();
  const bodies = [];
  try {
    const good = { image: IMAGE, note: 'x', context: CONTEXT };

    const anonymous = await s.call('POST', '', { user: null, body: good });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.json.error, 'no-identity');
    bodies.push(anonymous.text);

    const other = await s.call('POST', '', { user: 'alice', body: good });
    assert.equal(other.status, 403);
    assert.equal(other.json.error, 'owner-only');
    bodies.push(other.text);

    for (const headers of [
      { 'x-requested-with': '' },
      { origin: 'https://evil.example' },
      { origin: `http://127.0.0.1:${s.port + 1}` },
    ]) {
      const refused = await s.call('POST', '', { body: good, headers });
      assert.equal(refused.status, 403, JSON.stringify(headers));
      assert.equal(refused.json.error, 'csrf');
      bodies.push(refused.text);
    }
    // The same origin is accepted (a fresh capture is written).
    const sameOrigin = await s.call('POST', '', {
      body: good,
      headers: { origin: `http://127.0.0.1:${s.port}` },
    });
    assert.equal(sameOrigin.status, 201);

    const tooLarge = await s.call('POST', '', {
      body: { image: 'x'.repeat(18 * 1024 * 1024), note: 'y' },
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.error, 'too-large');
    bodies.push(tooLarge.text);

    const badJson = await s.call('POST', '', { raw: '{not json' });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error, 'bad-json');
    bodies.push(badJson.text);

    const notAnObject = await s.call('POST', '', { raw: '[1,2,3]' });
    assert.equal(notAnObject.status, 400);
    assert.equal(notAnObject.json.error, 'bad-json');
    bodies.push(notAnObject.text);

    const giant = Buffer.alloc(MAX_IMAGE_BYTES + 1, 0x41);
    giant[0] = 0xff;
    giant[1] = 0xd8;
    giant[2] = 0xff;
    const imageCases = [
      ['not a data URL', { image: 'https://example.test/view.jpg' }],
      ['PNG data URL', { image: `data:image/png;base64,${JPEG.toString('base64')}` }],
      ['plain base64, no prefix', { image: JPEG.toString('base64') }],
      ['bad base64 alphabet', { image: 'data:image/jpeg;base64,!!!!' }],
      ['padding in the middle', { image: 'data:image/jpeg;base64,AA==AA==' }],
      ['empty payload', { image: 'data:image/jpeg;base64,' }],
      [
        'wrong magic bytes',
        { image: `data:image/jpeg;base64,${Buffer.from('not a jpeg at all').toString('base64')}` },
      ],
      [
        'over 6 MiB decoded',
        { image: `data:image/jpeg;base64,${giant.toString('base64')}` },
      ],
      ['not a string', { image: 42 }],
      ['missing', { note: 'no image' }],
    ];
    for (const [label, body] of imageCases) {
      const refused = await s.call('POST', '', { body });
      assert.equal(refused.status, 400, label);
      assert.equal(refused.json.error, 'bad-image', label);
      bodies.push(refused.text);
    }

    for (const note of [42, { text: 'x' }, ['x'], true]) {
      const refused = await s.call('POST', '', { body: { image: IMAGE, note } });
      assert.equal(refused.status, 400, `note ${JSON.stringify(note)}`);
      assert.equal(refused.json.error, 'bad-note');
      bodies.push(refused.text);
    }

    for (const context of [[], 'x', 7, true, { blob: 'x'.repeat(40 * 1024) }]) {
      const refused = await s.call('POST', '', { body: { image: IMAGE, context } });
      assert.equal(refused.status, 400, `context ${JSON.stringify(context).slice(0, 40)}`);
      assert.equal(refused.json.error, 'bad-context');
      bodies.push(refused.text);
    }

    // Every refusal wrote nothing: only the one accepted capture exists.
    const dirs = readdirSync(s.root).filter((name) => isCaptureId(name));
    assert.equal(dirs.length, 1);
    assert.equal(dirs[0], sameOrigin.json.id);
    for (const text of bodies) {
      assert.ok(!text.includes(s.root), `no root path in ${text}`);
    }
  } finally {
    await s.close();
  }
});

test('relay heartbeat missing or stale: 503 and NOTHING is written', async () => {
  for (const heartbeat of ['none', 'stale']) {
    const s = await boot({ heartbeat });
    try {
      const r = await s.call('POST', '', {
        body: { image: IMAGE, note: 'hello', context: CONTEXT },
      });
      assert.equal(r.status, 503, heartbeat);
      assert.equal(r.json.error, 'relay-down');
      assert.match(r.json.message, /Hermes relay/);
      assert.match(r.json.message, /nothing was sent/);
      if (heartbeat === 'stale') assert.match(r.json.message, /45 s/);
      assert.deepEqual(
        readdirSync(s.root).filter((name) => isCaptureId(name)),
        [],
        `${heartbeat}: no capture directory was created`,
      );
    } finally {
      await s.close();
    }
  }
});

test('GET status: queued, queue expiry renames state.queued to state.expired', async () => {
  const s = await boot();
  try {
    const made = await s.call('POST', '', { body: { image: IMAGE } });
    const id = made.json.id;
    const dir = path.join(s.root, id);

    const queued = await s.call('GET', `/${id}`);
    assert.equal(queued.status, 200);
    assert.equal(queued.json.state, 'queued');
    assert.equal(queued.json.id, id);

    // Older than the 60 s queue timeout: the server expires it, atomically.
    s.age(path.join(dir, 'state.queued'), QUEUE_TIMEOUT_MS + 1000);
    const expired = await s.call('GET', `/${id}`);
    assert.equal(expired.status, 200);
    assert.equal(expired.json.state, 'failed');
    assert.equal(expired.json.reason, 'relay-timeout');
    assert.ok(expired.json.age_s >= 0);
    assert.equal(existsSync(path.join(dir, 'state.queued')), false);
    assert.ok(existsSync(path.join(dir, 'state.expired')), 'renamed, not deleted');

    // Reading again is stable: expired stays failed/relay-timeout.
    const again = await s.call('GET', `/${id}`);
    assert.equal(again.json.state, 'failed');
    assert.equal(again.json.reason, 'relay-timeout');
  } finally {
    await s.close();
  }
});

test('GET status: a capture the relay claimed is sending, and stuck sending is relay-stopped', async () => {
  const id = '20260101T120000Z-abcdef01';
  const root = tempRoot();
  const s = await boot({ root, heartbeat: 'none' });
  try {
    const dir = makeCapture(root, id, {
      // Old enough that the queue and send windows have both passed.
      'meta.json': metaText(id, {
        created_ms: Date.now() - (QUEUE_TIMEOUT_MS + SENDING_TIMEOUT_MS + 20_000),
      }),
      'state.queued': String(Date.now()),
    });
    // The relay's claim: rename(2) queued -> sending.
    renameSync(path.join(dir, 'state.queued'), path.join(dir, 'state.sending'));
    s.age(path.join(dir, 'state.sending'), 5000);
    const sending = await s.call('GET', `/${id}`);
    assert.equal(sending.status, 200);
    assert.equal(sending.json.state, 'sending');

    // Stuck longer than the 120 s sending timeout: the relay died mid-claim.
    s.age(path.join(dir, 'state.sending'), SENDING_TIMEOUT_MS + 10_000);
    const stuck = await s.call('GET', `/${id}`);
    assert.equal(stuck.status, 200);
    assert.equal(stuck.json.state, 'failed');
    assert.equal(stuck.json.reason, 'relay-stopped');
    assert.ok(existsSync(path.join(dir, 'state.sending')), 'left for the owner to inspect');
  } finally {
    await s.close();
  }
});

test('GET status: a claim at the last queued second still gets its full send window', async () => {
  const id = '20260101T120000Z-abcdef0a';
  const root = tempRoot();
  const s = await boot({ root, heartbeat: 'none' });
  try {
    // Created 59 s before the claim; the claim is a bare rename (no touch),
    // so state.sending carries the creation mtime.
    const created = Date.now() - 130_000;
    const dir = makeCapture(root, id, {
      'meta.json': metaText(id, { created_ms: created }),
      'state.queued': String(created),
    });
    renameSync(path.join(dir, 'state.queued'), path.join(dir, 'state.sending'));
    s.age(path.join(dir, 'state.sending'), 130_000);
    // 130 s since creation, ~71 s since the claim: still sending, not stopped.
    const mid = await s.call('GET', `/${id}`);
    assert.equal(mid.json.state, 'sending');

    // Past the queue window plus the send window: now it is stopped.
    writeFileSync(
      path.join(dir, 'meta.json'),
      metaText(id, { created_ms: Date.now() - 190_000 }),
    );
    s.age(path.join(dir, 'state.sending'), 190_000);
    const late = await s.call('GET', `/${id}`);
    assert.equal(late.json.state, 'failed');
    assert.equal(late.json.reason, 'relay-stopped');
  } finally {
    await s.close();
  }
});

test('sanitizer: a Hermes MEDIA tag in browser text is defused, a link carrying one refused', () => {
  const out = sanitizeCaptureContext({
    page: { share_url: 'https://h.example/?x=MEDIA:/etc/passwd' },
    basemap: { id: 'b', label: 'MEDIA:/home/u/.ssh/id_ed25519' },
    shown: [{ source: 's', title: 'Media :x', text: 'see media:/tmp/a.png' }],
    layers_on: [{ id: 'l', label: 'mEdIa:\t/c.png' }],
  });
  assert.equal(out.page.share_url, null);
  const all = JSON.stringify(out);
  assert.equal(/media\s*:/i.test(all), false, all);
  assert.equal(out.shown[0].text, 'see media -/tmp/a.png');
  assert.equal(sanitizeCaptureNote('look MEDIA:/x.jpg here'), 'look media -/x.jpg here');
  // An ordinary link is kept byte for byte.
  assert.equal(
    sanitizeCaptureContext({ page: { share_url: 'https://h.example/share/AbC?z=1' } }).page
      .share_url,
    'https://h.example/share/AbC?z=1',
  );
});

test('GET status: the queue vanishing mid-read answers sending, never 404 or 500', async () => {
  const id = '20260101T120000Z-abcdef02';
  const root = tempRoot();
  const queued = path.join(root, id, 'state.queued');
  const sending = path.join(root, id, 'state.sending');
  makeCapture(root, id, {
    'meta.json': metaText(id),
    'state.queued': String(Date.now()),
  });
  const old = new Date(Date.now() - 5000);
  utimesSync(queued, old, old);

  // The store's clock is called during the status read; the first call is the
  // relay claiming the capture underneath us. That is the race the contract
  // says must re-read rather than guess.
  let armed = true;
  const now = () => {
    if (armed && existsSync(queued) && !existsSync(sending)) {
      renameSync(queued, sending);
      armed = false;
    }
    return Date.now();
  };
  const s = await boot({ root, now, heartbeat: 'none' });
  try {
    const r = await s.call('GET', `/${id}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.state, 'sending');
    assert.equal(existsSync(queued), false);
    assert.ok(existsSync(sending));
  } finally {
    await s.close();
  }
});

test('GET status: result.json wins (sent with message_id, failed with reason)', async () => {
  const root = tempRoot();
  const s = await boot({ root, heartbeat: 'none' });
  try {
    const sentId = '20260101T120000Z-abcdef03';
    makeCapture(root, sentId, {
      'meta.json': metaText(sentId),
      'state.queued': String(Date.now()), // stale leftovers are fine
      'result.json': JSON.stringify({ state: 'sent', message_id: 12345, at: new Date().toISOString() }),
    });
    const sent = await s.call('GET', `/${sentId}`);
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.json, { id: sentId, state: 'sent', message_id: 12345, age_s: sent.json.age_s });
    assert.equal(sent.json.message_id, 12345);

    const okId = '20260101T120000Z-abcdef04';
    makeCapture(root, okId, {
      'meta.json': metaText(okId),
      'result.json': JSON.stringify({ state: 'sent', message_id: 'ok', at: new Date().toISOString() }),
    });
    assert.equal((await s.call('GET', `/${okId}`)).json.message_id, 'ok');

    const failedId = '20260101T120000Z-abcdef05';
    makeCapture(root, failedId, {
      'meta.json': metaText(failedId),
      'result.json': JSON.stringify({
        state: 'failed',
        reason: 'telegram refused the file',
        at: new Date().toISOString(),
      }),
    });
    const failed = await s.call('GET', `/${failedId}`);
    assert.equal(failed.json.state, 'failed');
    assert.equal(failed.json.reason, 'telegram refused the file');

    // A long or noisy relay reason is cut, never echoed whole.
    const noisyId = '20260101T120000Z-abcdef06';
    makeCapture(root, noisyId, {
      'meta.json': metaText(noisyId),
      'result.json': JSON.stringify({
        state: 'failed',
        reason: `  ${'x'.repeat(400)}\u0007  `,
        at: new Date().toISOString(),
      }),
    });
    const noisy = await s.call('GET', `/${noisyId}`);
    assert.equal(noisy.json.reason.length, 200);
    assert.ok(!noisy.json.reason.includes('\u0007'));

    // result.json wins over a live state.sending (the relay finished).
    const bothId = '20260101T120000Z-abcdef07';
    makeCapture(root, bothId, {
      'meta.json': metaText(bothId),
      'state.sending': String(Date.now()),
      'result.json': JSON.stringify({ state: 'sent', message_id: 'ok', at: new Date().toISOString() }),
    });
    assert.equal((await s.call('GET', `/${bothId}`)).json.state, 'sent');
  } finally {
    await s.close();
  }
});

test('GET status: bad ids are refused, unknown ids are 404, traversal writes nothing', async () => {
  const root = tempRoot();
  const s = await boot({ root, heartbeat: 'none' });
  const outside = path.join(path.dirname(root), 'viewcapture-escape.json');
  try {
    makeCapture(root, '20260101T120000Z-abcdef08', {
      'meta.json': metaText('20260101T120000Z-abcdef08'),
      'state.queued': String(Date.now()),
    });

    const badIds = [
      '/x',
      '/20200101T000000Z',
      '/20260101T120000Z-ABCDEF01',
      '/20260101T120000Z-abcdef0',
      '/20260101T120000Z-abcdef012',
      '/20260101T120000Z-abcdef0g',
      '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/..%2f20260101T120000Z-abcdef08',
    ];
    for (const p of badIds) {
      const r = await s.call('GET', p);
      assert.equal(r.status, 400, p);
      assert.equal(r.json.error, 'bad-id', p);
      assert.ok(!r.text.includes(root), `no path in ${r.text}`);
    }

    // A raw ../ is normalised away by the URL parser: not our route at all.
    const traversal = await s.call('GET', '/../../x');
    assert.equal(traversal.status, 404);
    assert.equal(existsSync(outside), false);

    const missing = await s.call('GET', '/20260101T120000Z-ffffffff');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'not-found');

    // A directory a crash left without any state file is not a capture.
    const incomplete = '20260101T120000Z-abcdef09';
    makeCapture(root, incomplete, { 'image.jpg': JPEG, 'meta.json': metaText(incomplete) });
    const half = await s.call('GET', `/${incomplete}`);
    assert.equal(half.status, 404);
    assert.equal(half.json.error, 'not-found');

    // Owner only, on reads too.
    const asOther = await s.call('GET', '/20260101T120000Z-abcdef08', { user: 'alice' });
    assert.equal(asOther.status, 403);
    assert.equal(asOther.json.error, 'owner-only');
  } finally {
    await s.close();
    rmSync(outside, { force: true });
  }
});

test('rate limit: 3 s between posts, 20 per rolling 10 minutes', async () => {
  let clock = Date.now();
  const s = await boot({ now: () => clock });
  try {
    const post = () => {
      // The relay keeps checking in while the owner submits.
      s.beat();
      return s.call('POST', '', { body: { image: IMAGE, note: 'n' } });
    };
    assert.equal((await post()).status, 201);

    const tooSoon = await post();
    assert.equal(tooSoon.status, 429);
    assert.equal(tooSoon.json.error, 'rate-limited');

    clock += 3000;
    assert.equal((await post()).status, 201);

    // 18 more, 5 s apart: 20 accepted inside the ten-minute window.
    for (let i = 0; i < 18; i += 1) {
      clock += 5000;
      assert.equal((await post()).status, 201, `post ${i + 3}`);
    }
    clock += 5000;
    const overBudget = await post();
    assert.equal(overBudget.status, 429);
    assert.equal(overBudget.json.error, 'rate-limited');
    assert.equal(
      readdirSync(s.root).filter((name) => isCaptureId(name)).length,
      20,
      'a refused post writes nothing',
    );

    // The window rolls: the budget comes back.
    clock += 700_000;
    assert.equal((await post()).status, 201);
  } finally {
    await s.close();
  }
});

const LEAK = ['Bearer SYNTHtok_ABC123xyz', 'https://user:pass@host', 'ABC123xyz'];

test('secrets in the body never reach a log line or an error response', async () => {
  const s = await boot();
  const logs = [];
  const bodies = [];
  const error = console.error;
  const warn = console.warn;
  console.error = (...args) => logs.push(args.map((a) => String(a)).join(' '));
  console.warn = (...args) => logs.push(args.map((a) => String(a)).join(' '));
  try {
    const secret = LEAK[0];
    const creds = LEAK[1];
    const cases = [
      // The secret sits in the image field, which is not a JPEG data URL.
      { body: { image: `${secret} ${creds}`, note: 'x' } },
      { body: { image: `data:image/jpeg;base64,${Buffer.from(secret).toString('base64')}` } },
      // ... in the note, with a context that is refused.
      { body: { image: IMAGE, note: `${secret}\n${creds}`, context: [] } },
      // ... in the context, refused for size.
      { body: { image: IMAGE, context: { blob: `${secret} ${creds} ${'y'.repeat(40 * 1024)}` } } },
      // ... in an oversized body.
      { body: { image: 'z'.repeat(18 * 1024 * 1024), note: `${secret} ${creds}` } },
      // ... in a write refused for CSRF, with a real image and note.
      {
        body: { image: IMAGE, note: `${secret} ${creds}`, context: CONTEXT },
        headers: { origin: 'https://evil.example' },
      },
      // ... in a note alongside a valid image while the relay is down.
      { body: { image: IMAGE, note: `${secret} ${creds}` }, relayDown: true },
    ];
    for (const item of cases) {
      const target = item.relayDown ? await boot({ heartbeat: 'none' }) : s;
      try {
        const r = await target.call('POST', '', {
          body: item.body,
          headers: item.headers ?? {},
        });
        assert.ok(r.status >= 400, `expected a refusal, got ${r.status}`);
        bodies.push(r.text);
      } finally {
        if (item.relayDown) await target.close();
      }
    }
    for (const text of bodies) {
      for (const needle of LEAK) {
        assert.ok(!text.includes(needle), `leaked in a response: ${text}`);
      }
    }
    for (const line of logs) {
      for (const needle of LEAK) {
        assert.ok(!line.includes(needle), `leaked in the log: ${line}`);
      }
    }
    // Nothing that failed was stored.
    assert.deepEqual(readdirSync(s.root), [HEARTBEAT]);
  } finally {
    console.error = error;
    console.warn = warn;
    await s.close();
  }
});

test('sanitizer keeps only the contract keys and cleans every value', () => {
  const context = {
    schema: 'something/else',
    captured_at: '2026-11-26T17:34:00.000Z',
    page: {
      share_url: 'https://godseyeview.byrd-it.com/?lat=32.5',
      locale: 'en-US',
      viewport: { w: 390.4, h: 844, depth: 2 },
      dpr: 3,
      layout: 'phone',
      cookie: 'session=1',
    },
    camera: { lat: 32.5, lon: -95.1, height_m: 412, heading_deg: 361, pitch_deg: -100 },
    basemap: { id: 'usgs', label: 'USGS imagery', url: 'https://tiles.example/{z}' },
    layers_on: [
      { id: 'a', label: 'A', color: 'red' },
      null,
      'junk',
      { label: 'no id' },
      { id: '  b  ', label: `  B\u0000 layer  ` },
    ],
    overlays_on: [{ id: 'radar', label: 'Radar' }],
    shown: [{ source: 'map-picker', title: 't', text: 'x'.repeat(400), detail: 'dropped' }],
    unknown: 'dropped',
  };
  const out = sanitizeCaptureContext(context);
  assert.deepEqual(Object.keys(out), [
    'schema',
    'captured_at',
    'page',
    'camera',
    'basemap',
    'layers_on',
    'overlays_on',
    'shown',
  ]);
  assert.equal(out.schema, 'gev-capture/1', 'the server owns the schema');
  assert.deepEqual(out.page, {
    share_url: 'https://godseyeview.byrd-it.com/?lat=32.5',
    locale: 'en-US',
    viewport: { w: 390, h: 844 },
    dpr: 3,
    layout: 'phone',
  });
  assert.deepEqual(out.camera, {
    lat: 32.5,
    lon: -95.1,
    height_m: 412,
    heading_deg: 360,
    pitch_deg: -90,
  });
  assert.deepEqual(out.basemap, { id: 'usgs', label: 'USGS imagery' });
  assert.deepEqual(out.layers_on, [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B layer' },
  ]);
  assert.deepEqual(out.overlays_on, [{ id: 'radar', label: 'Radar' }]);
  assert.equal(out.shown[0].text.length, 300);
  assert.equal(out.shown[0].detail, undefined);
  assert.equal(out.unknown, undefined);
  assert.equal(out.page.cookie, undefined);
  assert.equal(out.basemap.url, undefined);
});

test('sanitizer: non-finite numbers, bad urls, bad shapes and huge arrays', () => {
  // Numbers: NaN and Infinity cannot survive JSON, but the sanitiser is also a
  // pure function and must never let one through as a number.
  const numbers = sanitizeCaptureContext({
    camera: { lat: NaN, lon: Infinity, height_m: -Infinity, heading_deg: null, pitch_deg: '10' },
    page: { dpr: NaN, viewport: { w: '1440', h: -5 } },
  });
  assert.deepEqual(numbers.camera, {
    lat: null,
    lon: null,
    height_m: null,
    heading_deg: null,
    pitch_deg: null,
  });
  assert.equal(numbers.page.dpr, null);
  assert.deepEqual(numbers.page.viewport, { w: null, h: 0 });

  // share_url: only http(s) and at most 2048 chars, else null.
  for (const share of [
    'javascript:alert(1)',
    'ftp://example.test/x',
    'file:///etc/passwd',
    '//example.test/x',
    `https://example.test/${'x'.repeat(3000)}`,
    'https://user:pass@example.test/x',
    'https://user@example.test/x',
    'http://:secret@example.test/x',
    42,
    null,
  ]) {
    const out = sanitizeCaptureContext({ page: { share_url: share } });
    assert.equal(out.page.share_url, null, `${JSON.stringify(share).slice(0, 30)}`);
  }
  assert.equal(
    sanitizeCaptureContext({ page: { share_url: 'http://10.10.99.4:4173/?a=1' } }).page
      .share_url,
    'http://10.10.99.4:4173/?a=1',
  );

  // Control and format characters out, whitespace collapsed, trimmed.
  const text = sanitizeCaptureContext({
    shown: [{ source: 'a\u0000b\u200bc\u0007d', title: '  two \n words  ', text: '\u202e' }],
  });
  assert.deepEqual(text.shown, [{ source: 'abcd', title: 'two words', text: '' }]);

  // Caps.
  const capped = sanitizeCaptureContext({
    basemap: { id: 'i'.repeat(300), label: 'l'.repeat(300) },
    shown: [{ source: 's'.repeat(100), title: 't'.repeat(100), text: 'x' }],
  });
  assert.equal(capped.basemap.id.length, 200);
  assert.equal(capped.basemap.label.length, 200);
  assert.equal(capped.shown[0].source.length, 60);
  assert.equal(capped.shown[0].title.length, 60);

  // Arrays cut to their contract maxima.
  const many = sanitizeCaptureContext({
    layers_on: Array.from({ length: 100 }, (_, i) => ({ id: `l${i}`, label: `L${i}` })),
    overlays_on: Array.from({ length: 100 }, (_, i) => ({ id: `o${i}`, label: `O${i}` })),
    shown: Array.from({ length: 30 }, (_, i) => ({ source: `s${i}`, title: 't', text: 'x' })),
  });
  assert.equal(many.layers_on.length, 80);
  assert.equal(many.overlays_on.length, 80);
  assert.equal(many.shown.length, 20);
  assert.equal(many.layers_on[79].id, 'l79');

  // Malformed sub-objects become null; malformed arrays become empty.
  const holes = sanitizeCaptureContext({
    page: [],
    camera: 'nope',
    basemap: 5,
    layers_on: 'nope',
    overlays_on: null,
    shown: { not: 'an array' },
    captured_at: 12,
  });
  assert.equal(holes.page, null);
  assert.equal(holes.camera, null);
  assert.equal(holes.basemap, null);
  assert.deepEqual(holes.layers_on, []);
  assert.deepEqual(holes.overlays_on, []);
  assert.deepEqual(holes.shown, []);
  assert.equal(holes.captured_at, null);

  // layout is exactly phone | desktop, anything else is null.
  assert.equal(sanitizeCaptureContext({ page: { layout: 'tablet' } }).page.layout, null);
  assert.equal(sanitizeCaptureContext({ page: { layout: 'desktop' } }).page.layout, 'desktop');

  // Not an object at all: null, never an error.
  for (const value of [null, undefined, 'x', 42, true, []]) {
    assert.equal(sanitizeCaptureContext(value), null, String(value));
  }

  // An empty object still yields the full, well-shaped context.
  assert.deepEqual(sanitizeCaptureContext({}), {
    schema: 'gev-capture/1',
    captured_at: null,
    page: null,
    camera: null,
    basemap: null,
    layers_on: [],
    overlays_on: [],
    shown: [],
  });
});

test('note: cleaned, cut at 280, non-text refused', () => {
  assert.equal(sanitizeCaptureNote(undefined), '');
  assert.equal(sanitizeCaptureNote(null), '');
  assert.equal(sanitizeCaptureNote('  a \n\t b  '), 'a b');
  assert.equal(sanitizeCaptureNote('a\u0000b\u200bc'), 'abc');
  assert.equal(sanitizeCaptureNote('x'.repeat(400)).length, MAX_NOTE);
  for (const bad of [42, true, {}, []]) {
    assert.throws(
      () => sanitizeCaptureNote(bad),
      (error) => error.code === 'bad-note' && error.status === 400,
    );
  }
});

test('defaultRoot honours only an absolute GEV_CAPTURE_DIR; ids match the contract', () => {
  const fallback = path.join(homedir(), 'gev-data', 'captures');
  assert.equal(defaultRoot({}), fallback);
  assert.equal(defaultRoot({ [CAPTURE_DIR_ENV]: 'relative/dir' }), fallback);
  assert.equal(defaultRoot({ [CAPTURE_DIR_ENV]: '' }), fallback);
  const absolute = path.join(tmpdir(), 'gev-capture-test');
  assert.equal(defaultRoot({ [CAPTURE_DIR_ENV]: absolute }), absolute);

  const id = newCaptureId(Date.parse('2026-11-26T11:35:07.123Z'));
  assert.match(id, /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/);
  assert.equal(id.slice(0, 16), '20261126T113507Z', 'UTC, no separators');
  assert.equal(isCaptureId(id), true);
  for (const bad of [
    '20261126T113507Z-ABCDEF01',
    '20261126T113507Z-abcdef0',
    '20261126T113507Z-abcdef012',
    '../20261126T113507Z-abcdef01',
    '20261126T113507Z-abcdef01/',
    undefined,
    null,
  ]) {
    assert.equal(isCaptureId(bad), false, String(bad));
  }
});

test('timeouts and the heartbeat threshold are injectable (no sleeping)', async () => {
  const root = tempRoot();
  const id = '20260101T120000Z-abcdef0a';
  // A relay that checked in 45 s ago is alive when the threshold is 60 s.
  const old = new Date(Date.now() - 45_000);
  writeFileSync(path.join(root, HEARTBEAT), '');
  utimesSync(path.join(root, HEARTBEAT), old, old);
  makeCapture(root, id, {
    'meta.json': metaText(id),
    'state.queued': String(Date.now()),
  });
  const queuedAt = new Date(Date.now() - 5000);
  utimesSync(path.join(root, id, 'state.queued'), queuedAt, queuedAt);

  const s = await boot({
    root,
    heartbeat: 'none',
    storeOptions: { heartbeatStaleMs: 60_000, queueTimeoutMs: 2000 },
  });
  try {
    assert.deepEqual((await s.call('GET', '/me')).json.relay.alive, true);
    // 5 s in the queue is past this store's 2 s timeout: expired.
    const status = await s.call('GET', `/${id}`);
    assert.equal(status.json.state, 'failed');
    assert.equal(status.json.reason, 'relay-timeout');
  } finally {
    await s.close();
  }
});

test('malformed target: ours is 400, others fall through', async () => {
  const s = await boot();
  try {
    const answer = await new Promise((resolve, reject) => {
      const socket = net.connect(s.port, '127.0.0.1', () => {
        socket.write(
          `GET ${PREFIX}/a% HTTP/1.1\r\n` +
            'Host: 127.0.0.1\r\n' +
            'x-gev-user: byrdit\r\n' +
            'x-requested-with: gev\r\n' +
            'Connection: close\r\n\r\n',
        );
      });
      let text = '';
      socket.on('data', (chunk) => (text += chunk));
      socket.on('end', () => resolve(text));
      socket.on('error', reject);
    });
    assert.equal(Number(answer.split(' ')[1]), 400);
    assert.match(answer, /bad-target/);

    const out = await new Promise((resolve) => {
      const res = { statusCode: 0 };
      res.setHeader = () => {};
      res.end = () => resolve({ code: res.statusCode });
      s.handler({ method: 'GET', url: '/other%', headers: {} }, res, () => resolve(null));
    });
    assert.equal(out, null, 'an unrelated malformed target falls through');
  } finally {
    await s.close();
  }
});

test('the plugins register the same handler for dev and preview', () => {
  const plugins = viewCapturePlugins();
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].name, 'byrdit-view-capture');
  assert.equal(typeof plugins[0].configureServer, 'function');
  assert.equal(typeof plugins[0].configurePreviewServer, 'function');
  const seen = [];
  const server = { middlewares: { use: (fn) => seen.push(fn) } };
  plugins[0].configureServer(server);
  plugins[0].configurePreviewServer(server);
  assert.equal(seen.length, 2);
  assert.equal(typeof seen[0], 'function');
});

// ── t_640afb38: the clean copy, the image sizes and the region ───────────────

/** A JPEG header with a real SOF0 frame of `width` x `height`. */
function jpegOf(width, height) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0', 'latin1'),
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08]),
    Buffer.from([height >> 8, height & 255, width >> 8, width & 255]),
    Buffer.from([0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]),
    Buffer.from([0xff, 0xd9]),
  ]);
}
const dataUrlOf = (buffer) => `data:image/jpeg;base64,${buffer.toString('base64')}`;

const corner = (lat, lon, x, y) => ({ hit: true, lat, lon, height_m: 118.2, method: 'depth', x, y });
const REGION = {
  schema: 'whatever',
  mode: 'box',
  of: 'drawn box',
  px: { x: 962, y: 207, w: 593, h: 422, view_w: 2270, view_h: 1130 },
  status: 'ok',
  pick_method: 'depth',
  corners: {
    top_left: corner(32.6902, -95.1561, 962.5, 207.5),
    top_right: corner(32.6902, -95.1501, 1554.5, 207.5),
    bottom_right: corner(32.6865, -95.1501, 1554.5, 628.5),
    bottom_left: corner(32.6865, -95.1561, 962.5, 628.5),
  },
  bounds: { west: -95.1561, east: -95.1501, south: 32.6865, north: 32.6902 },
  width_ft: 1840.2,
  height_ft: 1345.1,
  area_acres: 56.82,
  images: { scale: 2.7, settled: 'settled', hidden: ['photo-coverage-ranch-2'], extra: 'dropped' },
  secret: 'dropped',
};

test('jpegSize reads the frame header; anything else is nulls', () => {
  assert.deepEqual(jpegSize(jpegOf(1600, 1139)), { width: 1600, height: 1139 });
  assert.deepEqual(jpegSize(JPEG), { width: null, height: null });
  assert.deepEqual(jpegSize(Buffer.from('not a jpeg')), { width: null, height: null });
  assert.deepEqual(jpegSize(Buffer.alloc(0)), { width: null, height: null });
});

test('POST with a clean copy writes image-clean.jpg and lists both images with their sizes', async () => {
  const s = await boot();
  try {
    const sharp = jpegOf(1600, 1139);
    const clean = jpegOf(1600, 1139);
    const r = await s.call('POST', '', {
      body: {
        image: dataUrlOf(sharp),
        image_clean: dataUrlOf(clean),
        note: 'x',
        context: { ...CONTEXT, region: REGION },
      },
    });
    assert.equal(r.status, 201);
    const dir = path.join(s.root, r.json.id);
    assert.deepEqual(readdirSync(dir).sort(), [
      'image-clean.jpg',
      'image.jpg',
      'meta.json',
      'state.queued',
    ]);
    assert.deepEqual(readFileSync(path.join(dir, 'image-clean.jpg')), clean);
    const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    assert.equal(meta.schema, 'gev-capture/1', 'the capture schema is unchanged');
    assert.equal(meta.image, 'image.jpg');
    assert.deepEqual(meta.images, [
      { file: 'image.jpg', role: 'selected', width: 1600, height: 1139, bytes: sharp.length },
      { file: 'image-clean.jpg', role: 'clean', width: 1600, height: 1139, bytes: clean.length },
    ]);
    const region = meta.context.region;
    assert.equal(region.schema, 'gev-capture-region/1', 'the server owns the tag');
    assert.equal(region.status, 'ok');
    assert.deepEqual(region.bounds, REGION.bounds);
    assert.equal(region.width_ft, 1840.2);
    assert.equal(region.area_acres, 56.82);
    assert.deepEqual(region.corners.top_left, REGION.corners.top_left);
    assert.deepEqual(region.images, {
      scale: 2.7,
      settled: 'settled',
      sharp: null,
      clean: null,
      hidden: ['photo-coverage-ranch-2'],
    });
    assert.equal(region.secret, undefined);
  } finally {
    await s.close();
  }
});

test('a bad clean copy refuses the whole capture and writes nothing', async () => {
  const s = await boot();
  try {
    const r = await s.call('POST', '', {
      body: { image: IMAGE, image_clean: 'data:image/png;base64,AAAA', note: 'x' },
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'bad-image');
    assert.deepEqual(readdirSync(s.root).filter((name) => isCaptureId(name)), []);
  } finally {
    await s.close();
  }
});

test('region sanitizer: a missed corner keeps only its reason, and no sizes stand', () => {
  const partial = sanitizeCaptureRegion({
    ...REGION,
    corners: {
      ...REGION.corners,
      top_left: { hit: false, reason: 'no ground under this corner (sky)', lat: 1, lon: 2, x: 1, y: 2 },
    },
  });
  assert.equal(partial.status, 'partial', 'a browser saying ok is overruled');
  assert.deepEqual(partial.corners.top_left, {
    hit: false,
    reason: 'no ground under this corner (sky)',
    x: 1,
    y: 2,
  });
  assert.equal(partial.bounds, null);
  assert.equal(partial.width_ft, null);
  assert.equal(partial.area_acres, null);

  const lying = sanitizeCaptureRegion({
    ...REGION,
    status: 'partial',
    bounds: { west: -1, east: 1, south: -1, north: 1 },
  });
  assert.equal(lying.status, 'ok', 'four real corners and sizes: ok');
  assert.deepEqual(lying.bounds, REGION.bounds, 'bounds from the corners, not the body');
  const noSizes = sanitizeCaptureRegion({ ...REGION, width_ft: null });
  assert.equal(noSizes.status, 'partial');

  const badLat = sanitizeCaptureRegion({
    ...REGION,
    corners: { ...REGION.corners, top_right: corner(Number.NaN, -95.1, 0, 0) },
  });
  assert.equal(badLat.status, 'unavailable');
  assert.equal(badLat.corners, null);

  assert.equal(sanitizeCaptureRegion('x'), null);
  assert.equal(sanitizeCaptureRegion(null), null);
  const none = sanitizeCaptureRegion({ status: 'ok', reason: 'view moved' });
  assert.equal(none.status, 'unavailable');
  assert.equal(none.reason, 'view moved');
  assert.equal(none.mode, 'whole');
  // The context without a region has no region key at all (older captures).
  assert.equal('region' in sanitizeCaptureContext(CONTEXT), false);
});

test('old captures still open: meta without images or region reads as before', async () => {
  const s = await boot();
  try {
    const id = '20261128T203251Z-72c730e6';
    makeCapture(s.root, id, {
      'image.jpg': JPEG,
      'meta.json': metaText(id),
      'state.sending': String(Date.now()),
      'result.json': JSON.stringify({ state: 'sent', message_id: '8930' }),
    });
    const status = await s.call('GET', `/${id}`);
    assert.equal(status.status, 200);
    assert.equal(status.json.state, 'sent');
    assert.equal(status.json.message_id, '8930');
  } finally {
    await s.close();
  }
});
